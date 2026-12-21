// Enroll an existing local static site without changing the project's recipe.
// Stop an idle Workbench first; the independent static host remains online.
import { parseArgs, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { readFile, writeFile, mkdir, rm, readlink, symlink, chmod } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { openDatabase, projects, deployments } from '@workbench/database';
import { requireValue } from '@workbench/core';
import { StaticPublications } from '../apps/server/src/modules/static-publications.js';
const run = promisify(execFile);
const { values } = parseArgs({
  options: {
    project: { type: 'string' },
    target: { type: 'string', default: 'public' },
    service: { type: 'string' },
    port: { type: 'string' },
    'full-inventory-config-hash': { type: 'string' },
  },
});
const port = Number(values.port);
if (
  !values.project ||
  !values.service ||
  !/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*\.service$/.test(values.service) ||
  !Number.isInteger(port) ||
  port < 1 ||
  port > 65535
)
  throw Error(
    'Usage: enroll-static-publication --project <id> --target <relative-directory> --service <user-static.service> --port <port> [--full-inventory-config-hash <sha256>]',
  );
const active = await run('systemctl', [
  '--user',
  'is-active',
  '--quiet',
  'dev-workbench.service',
]).then(
  () => true,
  (error) => {
    if (error.code === 3) return false;
    throw error;
  },
);
if (active)
  throw Error('Stop the idle Workbench service before enrolling; do not interrupt an active task');
const root = resolve('.');
const store = openDatabase(resolve(root, 'data/workbench.db'));
const db = store.db;
const busy = store.sqlite
  .prepare(
    "SELECT (SELECT count(*) FROM agent_runs WHERE status IN ('STARTING','RUNNING','WAITING_USER','INTERRUPTING','DEPLOYING'))+(SELECT count(*) FROM project_write_claims)+(SELECT count(*) FROM resource_cleanup_claims)+(SELECT count(*) FROM ticket_acceptances WHERE status IN ('PENDING','REGISTERING'))+(SELECT count(*) FROM ticket_integrations WHERE status IN ('PENDING','RUNNING')) n",
  )
  .get() as { n: number };
if (busy.n) {
  store.close();
  throw Error('Project work is active or awaiting recovery; preserve it before enrolling');
}
const project = requireValue(
  db.select().from(projects).where(eq(projects.id, values.project)).get(),
);
const current = requireValue(
  db
    .select()
    .from(deployments)
    .where(eq(deployments.id, requireValue(project.currentDeploymentId)))
    .get(),
);
if (!current.url) throw Error('The current deployment has no verification URL');
const versionPath =
  typeof current.config?.versionPath === 'string'
    ? current.config.versionPath
    : '/.workbench-deployment.json';
const check = async (base: string, managed = false) => {
  const response = await fetch(new URL(versionPath, base), {
    signal: AbortSignal.timeout(15000),
    headers: { 'cache-control': 'no-cache', 'accept-encoding': 'identity' },
  });
  if (!response.ok) throw Error(`Version marker HTTP ${response.status}`);
  if (managed && response.headers.get('accept-ranges') !== 'bytes')
    throw Error('The managed static host is not ready');
  const marker = (await response.json()) as Record<string, unknown>;
  if (
    marker.deploymentId !== current.id ||
    marker.sourceHash !== current.sourceHash ||
    marker.configHash !== current.configHash
  )
    throw Error('The host does not serve the registered current version');
};
await check(current.url);
await check(`http://127.0.0.1:${port}`);
const unit = await run('systemctl', ['--user', 'cat', values.service]);
if (!/ExecStart=.*(?:http\.server|static-host\.js)/.test(unit.stdout))
  throw Error('Only an existing dedicated static host can be enrolled by this command');
const backup = resolve(root, 'artifacts/change-backups', `static-host-${project.id}-${Date.now()}`);
await mkdir(backup, { recursive: true, mode: 0o700 });
await store.sqlite.backup(join(backup, 'database-before.db'));
await chmod(join(backup, 'database-before.db'), 0o600);
await writeFile(join(backup, 'unit-before.txt'), unit.stdout, { mode: 0o600 });
const hostsFile = resolve(root, 'data/static-publications.json');
const absent = (error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return null;
  throw error;
};
const previousHosts = await readFile(hostsFile, 'utf8').catch(absent);
const contractRows = db
  .select()
  .from(deployments)
  .where(eq(deployments.projectId, project.id))
  .all();
const publications = new StaticPublications(db, root);
const pointer = publications.pointer(project.id);
const previousPointer = await readlink(pointer).catch(absent);
const configPath = resolve(project.repositoryPath, project.deploymentConfigPath);
const configBefore = await readFile(configPath);
const rawConfig = JSON.parse(configBefore.toString());
const scriptsBefore = new Map<string, Buffer>();
for (const script of rawConfig.scripts ?? [])
  scriptsBefore.set(
    resolve(dirname(configPath), script),
    await readFile(resolve(dirname(configPath), script)),
  );
const override = resolve(
  process.env.HOME ?? '',
  '.config/systemd/user',
  values.service + '.d',
  '80-workbench-publication.conf',
);
const previousOverride = await readFile(override, 'utf8').catch(absent);
const quote = (s: string) =>
  '"' + s.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%') + '"';
let touched = false;
try {
  const registration = await publications.register(
    project.id,
    values.target!,
    values['full-inventory-config-hash'],
  );
  await mkdir(dirname(override), { recursive: true });
  await writeFile(
    override,
    `[Service]\nWorkingDirectory=${root.replaceAll('%', '%%')}\nExecStart=\nExecStart=${[process.execPath, resolve(root, 'dist/server/static-host.js'), registration.servingPath, String(port), '127.0.0.1'].map(quote).join(' ')}\n`,
  );
  touched = true;
  await run('systemctl', ['--user', 'daemon-reload']);
  await run('systemctl', ['--user', 'restart', values.service]);
  let healthy = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      await check(current.url!, true);
      healthy = true;
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  if (!healthy) throw Error('Enrolled host failed real HTTPS verification');
  await run('systemctl', ['--user', 'is-active', '--quiet', values.service]);
  const identity = await run('systemctl', [
    '--user',
    'show',
    '--value',
    '-p',
    'MainPID',
    values.service,
  ]);
  const command = (await readFile(`/proc/${Number(identity.stdout.trim())}/cmdline`, 'utf8')).split(
    '\0',
  );
  if (
    !command.includes(resolve(root, 'dist/server/static-host.js')) ||
    !command.includes(registration.servingPath)
  )
    throw Error('The dedicated service is not running the managed publication host');
  if (!(await readFile(configPath)).equals(configBefore))
    throw Error('Project deployment configuration changed during enrollment');
  for (const [path, bytes] of scriptsBefore)
    if (!(await readFile(path)).equals(bytes))
      throw Error('Project deployment script changed during enrollment');
  const result = {
    ...registration,
    service: values.service,
    port,
    override,
    backup,
    configSHA256: createHash('sha256').update(configBefore).digest('hex'),
    scriptsUnchanged: true,
  };
  await writeFile(join(backup, 'enrollment.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} catch (error) {
  if (previousOverride === null) await rm(override, { force: true });
  else await writeFile(override, previousOverride);
  if (touched) {
    await run('systemctl', ['--user', 'daemon-reload']);
    await run('systemctl', ['--user', 'restart', values.service]);
  }
  for (const row of contractRows)
    db.update(deployments)
      .set({ executionContract: row.executionContract })
      .where(eq(deployments.id, row.id))
      .run();
  if (previousHosts === null) await rm(hostsFile, { force: true });
  else await writeFile(hostsFile, previousHosts, { mode: 0o600 });
  await rm(pointer, { force: true });
  if (previousPointer !== null) await symlink(previousPointer, pointer);
  throw error;
} finally {
  store.close();
}
