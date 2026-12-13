import Database from 'better-sqlite3';
import { chromium, request } from '@playwright/test';
import { readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
const root = resolve('.'),
  output = resolve(root, 'artifacts/static-publication-live');
await mkdir(output, { recursive: true, mode: 0o700 });
const db = new Database(resolve(root, 'data/workbench.db'), { readonly: true });
const project = db
  .prepare('SELECT * FROM projects WHERE repository_path=?')
  .get('/home/ubuntu/pilot-sim');
const initial = db
  .prepare('SELECT * FROM deployments WHERE id=?')
  .get(project.current_deployment_id);
const ticketBefore = db.prepare('SELECT * FROM tickets WHERE id=?').get(initial.ticket_id);
const origin = 'https://workbench-local.awsdev.renorzr.top';
const token = (await readFile(resolve(root, 'data/access-token'), 'utf8')).trim();
const api = await request.newContext({ baseURL: origin });
const login = await api.post('/api/auth', { data: { token } });
if (!login.ok()) throw Error('Authentication failed');
const status = () =>
  execFileSync('git', ['-C', project.repository_path, 'status', '--porcelain'], {
    encoding: 'utf8',
  });
const sourceBefore = status();
if (sourceBefore !== '')
  throw Error('The source repository must be clean before the deployment proof');
const htmlBefore = await (
  await fetch(initial.url, { headers: { 'accept-encoding': 'identity' } })
).text();
let actionId;
if (process.argv.includes('--redeploy')) {
  const path = resolve(output, 'action.json');
  if (
    await readFile(path, 'utf8').then(
      () => true,
      () => false,
    )
  )
    throw Error(
      'A proof deployment has already been requested; run without --redeploy to verify its result',
    );
  const response = await api.post('/api/deployments/' + initial.id + '/activate', { data: {} });
  const action = await response.json();
  if (!response.ok()) throw Error(JSON.stringify(action));
  actionId = action.id;
  await writeFile(path, JSON.stringify({ actionId, sourceDeploymentId: initial.id }, null, 2));
  console.log(JSON.stringify({ proofDeploymentQueued: actionId, sourceDeploymentId: initial.id }));
  const deadline = Date.now() + 180000;
  let done = false;
  while (Date.now() < deadline) {
    const snapshot = await (await api.get('/api/projects/' + project.id + '/snapshot')).json();
    const a = snapshot.actions.find((a) => a.id === actionId);
    if (a?.status === 'COMPLETED') {
      done = true;
      break;
    }
    if (['FAILED', 'BLOCKED'].includes(a?.status)) {
      const d = db
        .prepare(
          'SELECT error FROM deployments WHERE job_id IN (SELECT id FROM queue_jobs WHERE target_id=?) ORDER BY created_at DESC LIMIT 1',
        )
        .get(actionId);
      throw Error('Proof deployment failed: ' + JSON.stringify(d));
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!done) throw Error('Proof deployment did not finish within verification deadline');
  const queued = await api.post('/api/projects/' + project.id + '/resource-cleanup', { data: {} });
  if (queued.status() !== 202) throw Error('Cleanup check could not be queued');
  const stop = Date.now() + 30000;
  while (Date.now() < stop) {
    const d = await (await api.get('/api/projects/' + project.id + '/resource-cleanup')).json();
    if (!d.queued && !d.running) break;
    await new Promise((r) => setTimeout(r, 500));
  }
}
const p = db.prepare('SELECT * FROM projects WHERE id=?').get(project.id);
const d = db.prepare('SELECT * FROM deployments WHERE id=?').get(p.current_deployment_id);
const manifest = JSON.parse(await readFile(resolve(d.artifact_path, 'manifest.json'), 'utf8'));
const config = JSON.parse(d.config);
const markerResponse = await fetch(
  new URL(config.versionPath ?? '/.workbench-deployment.json', d.url),
  { headers: { 'accept-encoding': 'identity', 'cache-control': 'no-cache' } },
);
const marker = await markerResponse.json();
if (
  marker.deploymentId !== d.id ||
  marker.sourceHash !== d.source_hash ||
  marker.configHash !== d.config_hash
)
  throw Error('Public deployment marker mismatch');
const serving = await realpath(resolve(root, 'published', project.id, 'current'));
if (serving !== resolve(d.artifact_path, '.publication/public'))
  throw Error('The site does not use the managed current publication');
const htmlAfter = await (await fetch(d.url, { headers: { 'accept-encoding': 'identity' } })).text();
if (htmlBefore !== htmlAfter)
  throw Error('The proof should preserve the exact published application HTML');
const inventory = JSON.parse(await readFile(resolve(d.artifact_path, 'files.json'), 'utf8'));
let cursor = 0;
await Promise.all(
  Array.from({ length: 4 }, async () => {
    while (cursor < inventory.length) {
      const item = inventory[cursor++];
      const response = await fetch(
        new URL(item.path === 'index.html' ? './' : item.path, d.url + '/'),
        { headers: { 'accept-encoding': 'identity' }, signal: AbortSignal.timeout(30000) },
      );
      if (!response.ok) throw Error('Resource HTTP ' + response.status + ': ' + item.path);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (
        bytes.length !== item.bytes ||
        createHash('sha256').update(bytes).digest('hex') !== item.sha256
      )
        throw Error('Resource hash mismatch: ' + item.path);
    }
  }),
);
const rangeChecks = [];
for (const extension of ['.js', '.glb', '.mp3']) {
  const item = inventory.find((i) => i.path.endsWith(extension) && i.bytes >= 32);
  if (!item) continue;
  const response = await fetch(new URL(item.path, d.url + '/'), {
    headers: { range: 'bytes=0-31', 'accept-encoding': 'identity' },
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const expected = (await readFile(resolve(d.artifact_path, 'site', item.path))).subarray(0, 32);
  if (
    response.status !== 206 ||
    response.headers.get('content-range') !== `bytes 0-31/${item.bytes}` ||
    !bytes.equals(expected)
  )
    throw Error('Range verification failed: ' + item.path);
  rangeChecks.push({
    path: item.path,
    status: response.status,
    type: response.headers.get('content-type'),
  });
}
const baseline = resolve(root, 'artifacts/change-backups/deployment-pathmap-20261212');
for (const file of ['deploy.json', 'local-static-deploy.mjs'])
  if (
    !(await readFile(resolve(project.repository_path, '.workbench', file))).equals(
      await readFile(resolve(baseline, file)),
    )
  )
    throw Error('Project recipe changed: ' + file);
const sourceAfter = status();
if (sourceAfter !== sourceBefore) throw Error('Deployment dirtied the source repository');
const ticketAfter = db.prepare('SELECT * FROM tickets WHERE id=?').get(initial.ticket_id);
if (ticketAfter.current_result_id !== ticketBefore.current_result_id)
  throw Error('Proof changed the Ticket fixed result');
const errors = [];
const browser = await chromium.launch({
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
  ],
});
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(d.url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('root')?.childElementCount > 0, {
    timeout: 30000,
  });
  await page.screenshot({ path: resolve(output, 'cloud-live.png'), fullPage: true });
  if (errors.length) throw Error(JSON.stringify(errors));
} finally {
  await browser.close();
}
const result = {
  verifiedAt: new Date().toISOString(),
  url: d.url,
  actionId,
  deploymentId: d.id,
  restoredFromId: d.restored_from_id,
  servingPath: serving,
  verifiedResourceHashes: inventory.length,
  rangeChecks,
  projectRecipeUnchanged: true,
  sourceRepositoryClean: sourceAfter === '',
  fixedResultPreserved: true,
  consoleErrors: errors,
  integrity: db.pragma('integrity_check'),
  foreignKeys: db.pragma('foreign_key_check'),
};
await writeFile(resolve(output, 'verification.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
db.close();
await api.dispose();
