import { test, expect, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';
import { reviewSite } from '../deployment-review-helpers.js';
let root: string;
const sites: Awaited<ReturnType<typeof reviewSite>>[] = [];
test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'deployment-phase-browser-'));
});
test.afterAll(async () => {
  await Promise.all(sites.map((s) => s.close()));
  await rm(root, { recursive: true, force: true });
});
async function queued(page: Page, name: string, history: boolean) {
  const path = await repo(root, name),
    site = await reviewSite(path, join(root, name + '-runtime'));
  sites.push(site);
  const project = await (
    await page.request.post('/api/projects', {
      data: { name, repositoryPath: path, deploymentMode: history ? 'AUTO' : 'NONE' },
    })
  ).json();
  const ticket = await (
    await page.request.post(`/api/projects/${project.id}/tickets`, {
      data: {
        title: 'Source feature',
        description: 'source feature',
        executionAuthorization: 'AUTHORIZED',
      },
    })
  ).json();
  await expect
    .poll(async () => (await (await page.request.get(`/api/tickets/${ticket.id}`)).json()).status)
    .toBe('REVIEW');
  const current = await (await page.request.get(`/api/tickets/${ticket.id}`)).json();
  const busy = await (
    await page.request.post(`/api/projects/${project.id}/tickets`, {
      data: { title: 'Other writer', description: 'WAIT', executionAuthorization: 'AUTHORIZED' },
    })
  ).json();
  await expect
    .poll(async () => (await (await page.request.get(`/api/tickets/${busy.id}`)).json()).status)
    .toBe('IN_PROGRESS');
  if (!history)
    await page.request.patch(`/api/projects/${project.id}`, { data: { deploymentMode: 'AUTO' } });
  const action = await (
    await page.request.post(`/api/tickets/${ticket.id}/prepare-acceptance`, {
      data: { resultId: current.currentResultId, includeChanges: false, testScope: 'NONE' },
    })
  ).json();
  await expect
    .poll(async () => (await (await page.request.get(`/api/actions/${action.id}`)).json()).status)
    .toBe('PENDING');
  return {
    project,
    ticket,
    current,
    action,
    async cleanup() {
      await page.request.post(`/api/actions/${action.id}/cancel`, { data: {} });
      await page.request.post(`/api/tickets/${busy.id}/cancel`, { data: {} });
    },
  };
}
test('renders queued work before deployment-history loading completes, then renders the loaded version', async ({
  page,
}) => {
  const f = await queued(page, 'Delayed deployment history', true);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.route(`**/api/tickets/${f.ticket.id}/deployments`, async (route) => {
      await gate;
      await route.continue();
    });
    await page.goto(`/projects/${f.project.id}/tickets/${f.ticket.id}`);
    const panel = page.getByRole('region', { name: '本地部署', exact: true });
    await expect(panel).toContainText('同步或部署任务已排队');
    expect(errors).toEqual([]);
    release();
    await expect(panel.getByRole('link', { name: '打开验收页面', exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    release();
    await f.cleanup();
  }
});
test('renders a pending synchronization when there have never been any deployment records', async ({
  page,
}) => {
  const f = await queued(page, 'No deployment records', false);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    expect(
      await (await page.request.get(`/api/tickets/${f.ticket.id}/deployments`)).json(),
    ).toEqual([]);
    await page.goto(`/projects/${f.project.id}/tickets/${f.ticket.id}`);
    await expect(page.getByRole('region', { name: '本地部署', exact: true })).toContainText(
      '同步或部署任务已排队',
    );
    expect(errors).toEqual([]);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  } finally {
    await f.cleanup();
  }
});
