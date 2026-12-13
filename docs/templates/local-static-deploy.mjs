// Copy into the project's deployment configuration directory and list in `scripts`.
// Enable artifactExecution: true. collect runs in WORKBENCH_SOURCE_DIR;
// publish/verify/rollback run in WORKBENCH_ARTIFACT_DIR without source access.
// Execute this file through frozen WORKBENCH_DEPLOY_SCRIPTS_DIR.
// This template publishes only a static build; the shared site is never reclaimed.
import {
  mkdir,
  readFile,
  writeFile,
  copyFile,
  rename,
  readdir,
  stat,
  rm,
  cp,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, join, dirname } from 'node:path';
const artifact = process.env.WORKBENCH_ARTIFACT_DIR;
if (!artifact || !process.env.WORKBENCH_DEPLOYMENT_MANIFEST)
  throw Error('Workbench deployment environment is missing');
const site = join(artifact, 'site');
const [phase, argument] = process.argv.slice(2);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function files(root, prefix = '') {
  const result = [];
  for (const item of await readdir(root, { withFileTypes: true })) {
    const name = join(prefix, item.name);
    if (item.isDirectory()) result.push(...(await files(join(root, item.name), name)));
    else if (item.isFile()) result.push(name);
    else throw Error('Unsupported build entry: ' + name);
  }
  return result.sort();
}
async function atomicCopy(source, target) {
  await mkdir(dirname(target), { recursive: true });
  const next = target + '.' + process.env.WORKBENCH_DEPLOYMENT_ID + '.next';
  await copyFile(source, next);
  await rename(next, target);
}
if (phase === 'collect') {
  const source = resolve(process.env.WORKBENCH_SOURCE_DIR, argument);
  await stat(join(source, 'index.html'));
  await mkdir(site, { recursive: true });
  await cp(source, site, { recursive: true, dereference: true });
  const inventory = [];
  for (const path of await files(site)) {
    const data = await readFile(join(site, path));
    inventory.push({ path, bytes: data.length, sha256: digest(data) });
  }
  await writeFile(join(artifact, 'files.json'), JSON.stringify(inventory));
  console.log('Collected static build:', inventory.length, 'files');
} else if (phase === 'publish') {
  const target = resolve(argument);
  const inventory = JSON.parse(await readFile(join(artifact, 'files.json'), 'utf8'));
  const backup = join(artifact, 'before');
  const changes = [];
  await mkdir(backup, { recursive: true });
  for (const item of [
    ...inventory.filter((x) => x.path !== 'index.html'),
    { path: 'index.html' },
    { path: '.workbench-deployment.json' },
  ]) {
    const source =
      item.path === '.workbench-deployment.json'
        ? process.env.WORKBENCH_DEPLOYMENT_MANIFEST
        : join(site, item.path);
    const destination = join(target, item.path);
    const previous = await readFile(destination).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const next = await readFile(source);
    if (previous && digest(previous) === digest(next)) continue;
    if (previous) {
      await mkdir(dirname(join(backup, item.path)), { recursive: true });
      await writeFile(join(backup, item.path), previous);
    }
    changes.push({ path: item.path, existed: previous !== null });
    // Journal first so a failed publish can restore every overwritten file.
    await writeFile(join(artifact, 'changes.json'), JSON.stringify(changes));
    await atomicCopy(source, destination);
  }
  console.log('Published static files and entry:', target);
} else if (phase === 'verify') {
  const origin = process.env.WORKBENCH_DEPLOY_URL;
  const inventory = JSON.parse(await readFile(join(artifact, 'files.json'), 'utf8'));
  let cursor = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (cursor < inventory.length) {
        const item = inventory[cursor++];
        const url = new URL(
          item.path === 'index.html'
            ? './'
            : item.path.split('/').map(encodeURIComponent).join('/'),
          origin.endsWith('/') ? origin : origin + '/',
        );
        const response = await fetch(url, {
          cache: 'no-store',
          signal: AbortSignal.timeout(180000),
        });
        if (!response.ok) throw Error(`HTTP ${response.status}: ${item.path}`);
        const data = Buffer.from(await response.arrayBuffer());
        if (digest(data) !== item.sha256)
          throw Error('Public resource hash mismatch: ' + item.path);
      }
    }),
  );
  console.log('Verified actual HTTPS entry and', inventory.length, 'resource hashes');
} else if (phase === 'rollback') {
  const target = resolve(argument);
  const changes = JSON.parse(
    await readFile(join(artifact, 'changes.json'), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return '[]';
      throw error;
    }),
  );
  // Preserve new resources for already-open sessions; restore old mutable files,
  // entry and version marker last. Only the current attempt's marker is removed.
  for (const item of changes) {
    if (item.existed)
      await atomicCopy(join(artifact, 'before', item.path), join(target, item.path));
    else if (item.path === '.workbench-deployment.json') {
      const current = JSON.parse(await readFile(join(target, item.path), 'utf8').catch(() => '{}'));
      if (current.deploymentId === process.env.WORKBENCH_DEPLOYMENT_ID)
        await rm(join(target, item.path));
    }
  }
  console.log('Restored previous static entry and resources');
} else
  throw Error(
    'Usage: local-static-deploy.mjs collect <build-dir> | publish <serve-dir> | verify | rollback <serve-dir>',
  );
