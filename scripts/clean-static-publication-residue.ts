// One-time, hash-verified removal of legacy publication copies from a source
// checkout after its static host has been enrolled. Never runs git clean.
import Database from 'better-sqlite3';
import { parseArgs, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { readFile, writeFile, mkdir, copyFile, lstat, realpath, rm, rmdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { processReference } from '../apps/server/src/infrastructure/resource-safety.js';
const run = promisify(execFile);
const { values } = parseArgs({
  options: { project: { type: 'string' }, apply: { type: 'boolean', default: false } },
});
if (!values.project)
  throw Error('Usage: clean-static-publication-residue --project <id> [--apply]');
const root = resolve('.');
const db = new Database(resolve(root, 'data/workbench.db'), { readonly: true });
const project = db.prepare('SELECT * FROM projects WHERE id=?').get(values.project) as {
  id: string;
  repository_path: string;
  current_deployment_id: string;
};
if (!project) throw Error('Unknown project');
const hosts = JSON.parse(await readFile(resolve(root, 'data/static-publications.json'), 'utf8'));
const host = hosts.projects[project.id];
if (!host || host.repositoryPath !== project.repository_path)
  throw Error('Project host is not enrolled');
const source = resolve(project.repository_path, host.targetRelativePath);
if (!source.startsWith(project.repository_path + '/') || (await realpath(source)) !== source)
  throw Error('Unsafe original publication directory');
type Record = {
  id: string;
  artifact_path: string;
  previous_deployment_id: string | null;
  url: string;
  config: string;
};
const current = db
  .prepare('SELECT * FROM deployments WHERE id=?')
  .get(project.current_deployment_id) as Record;
const records = [current];
if (current.previous_deployment_id) {
  const previous = db
    .prepare('SELECT * FROM deployments WHERE id=?')
    .get(current.previous_deployment_id) as Record | undefined;
  if (previous) records.push(previous);
}
if (
  (await realpath(resolve(root, 'published', project.id, 'current'))) !==
  resolve(current.artifact_path, '.publication/public')
)
  throw Error('The static host pointer does not serve the current managed publication');
const config = JSON.parse(current.config);
const response = await fetch(
  new URL(config.versionPath ?? '/.workbench-deployment.json', current.url),
  { signal: AbortSignal.timeout(15000), headers: { 'cache-control': 'no-cache' } },
);
if (
  !response.ok ||
  ((await response.json()) as { deploymentId: string }).deploymentId !== current.id
)
  throw Error('Real site version verification failed');
const git = async (args: string[]) =>
  (await run('git', ['-C', project.repository_path, ...args], { maxBuffer: 8 * 1024 * 1024 }))
    .stdout;
const tracked = new Set(
  (await git(['ls-files', '-z', '--', host.targetRelativePath])).split('\0').filter(Boolean),
);
const known = new Map<string, Set<string>>();
for (const d of records) {
  const inventory = JSON.parse(await readFile(resolve(d.artifact_path, 'files.json'), 'utf8')) as {
    path: string;
    sha256: string;
  }[];
  for (const item of inventory) {
    const set = known.get(item.path) ?? new Set<string>();
    set.add(item.sha256);
    known.set(item.path, set);
  }
  const marker = config.versionPath?.replace(/^\//, '') ?? '.workbench-deployment.json';
  const bytes = await readFile(resolve(d.artifact_path, 'manifest.json'));
  const set = known.get(marker) ?? new Set<string>();
  set.add(createHash('sha256').update(bytes).digest('hex'));
  known.set(marker, set);
}
const reference = await processReference([source]);
if (reference) throw Error(reference);
const candidates: { path: string; relative: string; sha256: string }[] = [];
for (const [relative, hashes] of known) {
  const path = resolve(source, relative);
  if (!path.startsWith(source + '/')) throw Error('Unsafe inventory path');
  const repoRelative = host.targetRelativePath + '/' + relative;
  if (tracked.has(repoRelative)) continue;
  const metadata = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (!metadata?.isFile() || (await realpath(path)) !== path) continue;
  const hash = createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
  if (hashes.has(hash)) candidates.push({ path, relative, sha256: hash });
}
let backup: string | undefined;
if (values.apply && candidates.length) {
  const busy = db
    .prepare(
      "SELECT count(*) n FROM agent_runs WHERE project_id=? AND status IN ('STARTING','RUNNING','WAITING_USER','INTERRUPTING','DEPLOYING')",
    )
    .get(project.id) as { n: number };
  if (busy.n) throw Error('Project work is active; preserve all source files');
  backup = resolve(root, 'artifacts/change-backups', `static-residue-${project.id}-${Date.now()}`);
  await mkdir(backup, { recursive: true, mode: 0o700 });
  for (const item of candidates) {
    const target = resolve(backup, 'public', item.relative);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(item.path, target);
    if (
      createHash('sha256')
        .update(await readFile(target))
        .digest('hex') !== item.sha256
    )
      throw Error('Backup hash mismatch');
  }
  await writeFile(
    resolve(backup, 'manifest.json'),
    JSON.stringify(
      { projectId: project.id, source, currentDeploymentId: current.id, files: candidates },
      null,
      2,
    ),
  );
  if (await processReference([source]))
    throw Error('A process now references the original publication');
  for (const item of candidates) {
    if (
      await git([
        'ls-files',
        '--error-unmatch',
        '--',
        host.targetRelativePath + '/' + item.relative,
      ]).then(
        () => true,
        (error) => {
          if (error.code === 1) return false;
          throw error;
        },
      )
    )
      throw Error('A publication file was newly added to Git; preserve it');
    if (
      createHash('sha256')
        .update(await readFile(item.path))
        .digest('hex') !== item.sha256
    )
      throw Error('A source file changed during migration; preserve it');
  }
  for (const item of candidates) await rm(item.path);
  for (const item of candidates) {
    let parent = dirname(item.path);
    while (parent.startsWith(source + '/')) {
      try {
        await rmdir(parent);
      } catch {
        break;
      }
      parent = dirname(parent);
    }
  }
}
db.close();
console.log(
  JSON.stringify({ applied: values.apply, candidateCount: candidates.length, backup, source }),
);
