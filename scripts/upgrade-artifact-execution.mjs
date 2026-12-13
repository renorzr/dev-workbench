// One-time migration of the two local recipes audited for source-independent
// publish/verify/rollback. Does not rebuild, publish, stop sites or alter frozen scripts.
import Database from 'better-sqlite3';
import { readFile, writeFile, readdir, mkdir, cp, chmod } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const apply = process.argv.includes('--apply');
if (apply) {
  try {
    execFileSync('systemctl', ['--user', 'is-active', '--quiet', 'dev-workbench.service']);
    throw Error('Stop the idle Workbench service before migration');
  } catch (error) {
    if (error.status !== 3) throw error;
  }
}
const db = new Database(join(root, 'data/workbench.db'), { readonly: !apply });
const backup = join(root, 'artifacts/change-backups/silent-cleanup-20261210');
await mkdir(backup, { recursive: true, mode: 0o700 });
await chmod(backup, 0o700);
if (apply) {
  await db.backup(join(backup, 'production-final-before.db'));
  await chmod(join(backup, 'production-final-before.db'), 0o600);
  // The schema migration runs through the normal application migrator below.
  db.close();
  const { openDatabase } = await import('../packages/database/src/index.ts');
  const store = openDatabase(join(root, 'data/workbench.db'));
  store.close();
}
const sql = apply ? new Database(join(root, 'data/workbench.db')) : db;
const records = sql.prepare('SELECT * FROM deployments').all();
const projects = sql.prepare('SELECT * FROM projects').all();
const report = [];
for (const project of projects) {
  const composer = project.repository_path === '/home/ubuntu/composer';
  const pilot = project.repository_path === '/home/ubuntu/pilot-sim';
  if (!composer && !pilot) continue;
  const policy = composer
    ? {
        directoryRoots: ['/home/ubuntu/composer/.local/workbench-deploy/releases'],
        directoryVersionPath: 'dist/.workbench-deployment.json',
        dockerRepositories: ['qingpu-download-worker'],
      }
    : undefined;
  const configPath = join(project.repository_path, project.deployment_config_path);
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  if (apply)
    await cp(join(project.repository_path, '.workbench'), join(backup, project.id + '-config'), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  config.artifactExecution = true;
  if (composer) {
    config.artifactManifestPaths = ['release/dist/.workbench-deployment.json'];
    config.publishedResources = policy;
    const scriptPath = join(project.repository_path, '.workbench/local-deploy.mjs');
    let script = await readFile(scriptPath, 'utf8');
    const anchor =
      'await copyRelease(artifact,release,manifest);nextWorker=await releaseWorkerImage(release);';
    if (!script.includes(anchor)) throw Error('Composer recipe changed; re-audit before upgrade');
    script = script.replace(
      anchor,
      anchor +
        "\n await fs.writeFile(path.join(artifact,'published-resources.json'),JSON.stringify({directories:[{path:release,versionPath:'dist/.workbench-deployment.json'}],images:nextWorker?[nextWorker]:[]}));",
    );
    if (apply) await writeFile(scriptPath, script);
  }
  if (apply) await writeFile(configPath, JSON.stringify(config, null, 2) + '\n');
  for (const d of records.filter((d) => d.project_id === project.id)) {
    if (!d.config) continue;
    const file = join(
      d.artifact_path,
      'scripts',
      composer ? 'local-deploy.mjs' : 'local-static-deploy.mjs',
    );
    const bytes = await readFile(file).catch(() => null);
    if (!bytes) continue;
    const sha = createHash('sha256').update(bytes).digest('hex');
    const certified = composer ? sha.startsWith('9346fa787f12') : sha.startsWith('0ed0be382508');
    const contract = {
      artifactExecution: certified,
      ...(certified && composer
        ? { artifactManifestPaths: ['release/dist/.workbench-deployment.json'] }
        : {}),
      ...(policy ? { publishedResources: policy } : {}),
    };
    const resources = { directories: [], images: [] };
    if (composer) {
      const releases = policy.directoryRoots[0];
      for (const name of await readdir(releases)) {
        const path = join(releases, name);
        const marker = await readFile(join(path, policy.directoryVersionPath), 'utf8').then(
          JSON.parse,
          () => null,
        );
        if (marker?.deploymentId === d.id)
          resources.directories.push({ path, versionPath: policy.directoryVersionPath });
      }
      const image = await readFile(
        join(d.artifact_path, 'release/.download-worker-image'),
        'utf8',
      ).catch(() => null);
      if (image) {
        if (!/^qingpu-download-worker:[a-f0-9]{24}$/.test(image.trim()))
          throw Error('Unknown image');
        resources.images.push(image.trim());
      }
    }
    const entry = {
      id: d.id,
      recipeSHA256: sha,
      previousContract: d.execution_contract ?? null,
      contract,
      resources,
    };
    report.push(entry);
    if (apply) {
      await writeFile(
        join(d.artifact_path, 'published-resources.json'),
        JSON.stringify(resources, null, 2),
      );
      sql
        .prepare('UPDATE deployments SET execution_contract=? WHERE id=?')
        .run(JSON.stringify(contract), d.id);
    }
  }
}
if (apply)
  await writeFile(join(backup, 'capability-upgrade.json'), JSON.stringify(report, null, 2));
console.log(
  JSON.stringify({
    apply,
    records: report.length,
    certified: report.filter((x) => x.contract.artifactExecution).length,
    registeredCopies: report.reduce((n, x) => n + x.resources.directories.length, 0),
  }),
);
sql.close();
