import { chromium } from '@playwright/test';
import Database from 'better-sqlite3';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
const origin = 'https://workbench-local.awsdev.renorzr.top';
const token = (await readFile('data/access-token', 'utf8')).trim();
const db = new Database('data/workbench.db', { readonly: true });
const project = db
  .prepare("SELECT * FROM projects WHERE repository_path='/home/ubuntu/composer'")
  .get();
const ticket = db.prepare("SELECT id FROM tickets WHERE id LIKE '76572afd-%'").get();
const integrity = db.pragma('integrity_check');
const foreignKeys = db.pragma('foreign_key_check');
if (integrity[0].integrity_check !== 'ok' || foreignKeys.length)
  throw Error('Database integrity failed');
if (db.pragma('table_info(projects)').some((c) => c.name === 'artifact_retention_days'))
  throw Error('Obsolete retention field');
const beforeCurrent = project.current_deployment_id;
db.close();
await mkdir('artifacts/silent-cleanup-live', { recursive: true });
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const auth = await page.request.post(origin + '/api/auth', { data: { token } });
  if (!auth.ok()) throw Error('Authentication failed');
  await page.goto(`${origin}/projects/${project.id}/settings`);
  await page.getByRole('heading', { name: '项目设置', exact: true }).waitFor();
  if (
    (await page.getByRole('region', { name: '项目资源回收' }).count()) ||
    (await page.getByRole('button', { name: /清理|回收/ }).count())
  )
    throw Error('Cleanup controls are visible');
  await page.screenshot({ path: 'artifacts/silent-cleanup-live/settings.png', fullPage: true });
  await page.goto(`${origin}/projects/${project.id}/tickets/${ticket.id}`);
  await page.locator('.detail-heading').waitFor();
  if (
    (await page.getByRole('region', { name: 'Ticket 资源回收' }).count()) ||
    (await page.getByRole('button', { name: /清理|回收/ }).count())
  )
    throw Error('Ticket cleanup controls are visible');
  await page.screenshot({ path: 'artifacts/silent-cleanup-live/ticket.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  if (overflow) throw Error('Mobile overflow');
  const response = await page.request.get(`${origin}/api/projects/${project.id}/resource-cleanup`);
  const detail = await response.json();
  if (
    !response.ok() ||
    detail.artifactRetention !== 'CURRENT_AND_PREVIOUS' ||
    !detail.autoCleanupEnabled ||
    'artifactRetentionDays' in detail
  )
    throw Error('Cleanup policy mismatch');
  const diff = await (await page.request.get(`${origin}/api/tickets/${ticket.id}/diff`)).json();
  const sources = detail.workspaces.filter((w) => w.ticketId === ticket.id);
  if (
    !sources.length ||
    sources.some((w) => w.resourceStatus !== 'CLEANED') ||
    diff.source !== 'FIXED_RESULT'
  )
    throw Error('Source workspace or immutable Diff verification failed');
  await page.getByRole('region', { name: '本地部署' }).locator('summary').click();
  if ((await page.getByRole('button', { name: '部署此历史产物', exact: true }).count()) !== 1)
    throw Error('Previous artifact should remain restorable without source');
  const site = await page.request.get('https://composer.awsdev.renorzr.top/');
  const health = await (
    await page.request.get('https://composer.awsdev.renorzr.top/api/health')
  ).json();
  const marker = await (
    await page.request.get('https://composer.awsdev.renorzr.top/.workbench-deployment.json')
  ).json();
  if (!site.ok() || !health.ok || marker.deploymentId !== beforeCurrent)
    throw Error('Existing site changed or unavailable');
  if (errors.length) throw Error(JSON.stringify(errors));
  const result = {
    verifiedAt: new Date().toISOString(),
    origin,
    policy: detail.artifactRetention,
    integrity,
    foreignKeys,
    source: detail.workspaces
      .filter((w) => w.ticketId === ticket.id)
      .map((w) => ({ id: w.id, status: w.resourceStatus, reason: w.cleanupReason })),
    artifactCounts: detail.deployments.reduce(
      (r, d) => ((r[d.artifactStatus] = (r[d.artifactStatus] ?? 0) + 1), r),
      {},
    ),
    currentDeploymentId: marker.deploymentId,
    siteStatus: site.status(),
    diffSource: diff.source,
    mobileOverflow: overflow,
    consoleErrors: errors,
  };
  await writeFile(
    'artifacts/silent-cleanup-live/verification.json',
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
