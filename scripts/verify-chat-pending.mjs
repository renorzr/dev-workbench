import { chromium } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import Database from 'better-sqlite3';
const origin = 'https://workbench-local.awsdev.renorzr.top';
const token = (await readFile('data/access-token', 'utf8')).trim();
const db = new Database('data/workbench.db', { readonly: true });
const target = db
  .prepare('SELECT project_id FROM conversations ORDER BY updated_at DESC LIMIT 1')
  .get();
db.close();
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  const failures = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const auth = await page.request.post(origin + '/api/auth', { data: { token } });
  if (!auth.ok()) throw new Error('Authentication failed');
  const projectsResponse = await page.request.get(origin + '/api/projects');
  const projects = await projectsResponse.json();
  const payloads = [];
  for (const project of projects) {
    const started = performance.now();
    const snapshotResponse = await page.request.get(
      origin + `/api/projects/${project.id}/snapshot`,
    );
    const body = await snapshotResponse.body();
    const snapshot = JSON.parse(body.toString());
    payloads.push({
      project: project.name,
      status: snapshotResponse.status(),
      decodedBytes: body.length,
      ms: Math.round(performance.now() - started),
    });
    if (
      snapshot.runs.some(
        (run) =>
          run.report?.git ||
          run.resumeContext?.snapshot ||
          run.resumeContext?.startSnapshot ||
          run.resumeContext?.confirmedSnapshot,
      )
    )
      throw new Error('Uncompacted periodic snapshot');
  }
  await page.goto(`${origin}/projects/${target.project_id}`);
  await page.getByLabel('发送给 Assistant').waitFor();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  const pending = new Map();
  const counts = { messages: 0, projects: 0, snapshot: 0 };
  const maxima = { messages: 0, projects: 0, snapshot: 0 };
  const kind = (url) =>
    url.endsWith('/messages')
      ? 'messages'
      : url.endsWith('/api/projects')
        ? 'projects'
        : url.endsWith('/snapshot')
          ? 'snapshot'
          : null;
  cdp.on('Network.requestWillBeSent', (event) => {
    const key = kind(event.request.url);
    if (!key || event.request.method !== 'GET') return;
    pending.set(event.requestId, key);
    counts[key]++;
    for (const name of Object.keys(maxima))
      maxima[name] = Math.max(
        maxima[name],
        [...pending.values()].filter((value) => value === name).length,
      );
  });
  for (const event of ['Network.loadingFinished', 'Network.loadingFailed'])
    cdp.on(event, (event) => pending.delete(event.requestId));
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 5000,
    downloadThroughput: 128 * 1024,
    uploadThroughput: 32 * 1024,
  });
  await new Promise((resolve) => setTimeout(resolve, 12000));
  const result = {
    at: new Date().toISOString(),
    phase: 'after',
    latencyMs: 5000,
    durationMs: 12000,
    requests: counts,
    maxPendingPerEndpoint: maxima,
    pendingAtEnd: [...pending.values()],
    consoleErrors: failures,
    payloads,
  };
  await writeFile('artifacts/chat-pending-network-after.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  if (Object.values(maxima).some((count) => count > 1) || failures.length)
    throw new Error('Pending request regression');
} finally {
  await browser.close();
}
