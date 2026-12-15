import { test, expect, type Page } from '@playwright/test';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';
import { reviewSite } from '../deployment-review-helpers.js';
let root: string;
const sites: Awaited<ReturnType<typeof reviewSite>>[] = [];
test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'deployment-review-browser-'));
  await mkdir('artifacts/browser', { recursive: true });
});
test.afterAll(async () => {
  await Promise.all(sites.map((s) => s.close()));
  await rm(root, { recursive: true, force: true });
});
async function setup(page: Page, name: string) {
  const path = await repo(root, name);
  const site = await reviewSite(path, join(root, name + '-runtime'));
  sites.push(site);
  const project = await (
    await page.request.post('/api/projects', {
      data: { name, repositoryPath: path, reviewBatchSize: 0, deploymentMode: 'AUTO' },
    })
  ).json();
  const create = async (title: string) => {
    const t = await (
      await page.request.post(`/api/projects/${project.id}/tickets`, {
        data: { title, description: title, executionAuthorization: 'AUTHORIZED' },
      })
    ).json();
    await expect
      .poll(async () => (await (await page.request.get(`/api/tickets/${t.id}`)).json()).status)
      .toBe('REVIEW');
    return await (await page.request.get(`/api/tickets/${t.id}`)).json();
  };
  const first = await create('First review feature'),
    second = await create('Second review feature');
  await page.goto(`/projects/${project.id}/tickets`);
  const bar = page.getByRole('region', { name: '当前生效部署', exact: true });
  await expect(page.locator('.deployment-live-badge')).toBeVisible();
  await expect(bar).toHaveCount(0);
  return { site, project, first, second, create, bar };
}
test('marks the live Ticket in the list and switches shared preview without accepting either Ticket', async ({
  page,
}) => {
  const f = await setup(page, 'Switch retained review');
  const firstRow = page.locator('.ticket-row').filter({ hasText: 'First review feature' }),
    secondRow = page.locator('.ticket-row').filter({ hasText: 'Second review feature' });
  await expect(secondRow.locator('.deployment-live-badge')).toHaveText('当前生效');
  await expect(firstRow.locator('.deployment-live-badge')).toHaveCount(0);
  await page.goto(`/projects/${f.project.id}/tickets/${f.first.id}`);
  const firstPanel = page.getByRole('region', { name: '本地部署', exact: true });
  await firstPanel.getByRole('button', { name: '切换到此 Ticket', exact: true }).click();
  await expect(firstPanel.getByRole('link', { name: '打开验收页面', exact: true })).toBeVisible();
  await expect(f.bar).toHaveCount(0);
  await page.goto(`/projects/${f.project.id}/tickets`);
  expect(
    (await (await page.request.get(f.site.url + '/.workbench-deployment.json')).json()).ticketId,
  ).toBe(f.first.id);
  await expect(firstRow.locator('.deployment-live-badge')).toHaveText('当前生效');
  await expect(secondRow.locator('.deployment-live-badge')).toHaveCount(0);
  for (const ticket of [f.first, f.second])
    expect((await (await page.request.get(`/api/tickets/${ticket.id}`)).json()).status).toBe(
      'REVIEW',
    );
  await page.screenshot({ path: 'artifacts/browser/deployment-review-switch.png', fullPage: true });
  await page.goto(`/projects/${f.project.id}/tickets/${f.second.id}`);
  const sidebar = page.getByRole('complementary', { name: 'Ticket 信息' });
  for (const name of ['本地部署', '验收与 Git 提交', 'Ticket 依赖'])
    await expect(sidebar.getByRole('region', { name, exact: true })).toBeVisible();
  const accept = sidebar.getByRole('button', { name: '验收完成', exact: true });
  await expect(accept).toBeVisible();
  expect((await accept.boundingBox())!.height).toBeLessThanOrEqual(32);
  const panel = page.getByRole('region', { name: '本地部署', exact: true });
  await expect(panel.getByRole('button', { name: '切换到此 Ticket', exact: true })).toBeVisible();
  await panel.getByRole('button', { name: '切换到此 Ticket', exact: true }).click();
  await expect(panel.getByRole('link', { name: '打开验收页面', exact: true })).toBeVisible();
});
test('offers explicit fixed-source revalidation after older artifacts are cleaned and remains usable on mobile', async ({
  page,
}) => {
  const f = await setup(page, 'Rebuild reviewed source');
  await f.create('Third review feature');
  await page.request.post(`/api/projects/${f.project.id}/resource-cleanup`, { data: {} });
  await expect
    .poll(
      async () => {
        const review = await (
          await page.request.get(`/api/projects/${f.project.id}/deployment-review`)
        ).json();
        return review.candidates.find((t: { ticketId: string }) => t.ticketId === f.first.id)?.mode;
      },
      { timeout: 12000 },
    )
    .toBe('PREPARE');
  await page.goto(`/projects/${f.project.id}/tickets/${f.first.id}`);
  const panel = page.getByRole('region', { name: '本地部署', exact: true });
  await expect(panel).toContainText('从固定成果创建独立工作区');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'artifacts/browser/deployment-review-mobile.png', fullPage: true });
  await panel.getByLabel('回归范围', { exact: true }).selectOption('NONE');
  const switchResponse = page.waitForResponse(
    (r) =>
      r.url().endsWith(`/api/tickets/${f.first.id}/switch-deployment`) &&
      r.request().method() === 'POST',
  );
  await panel.getByRole('button', { name: '重新验证并部署此 Ticket', exact: true }).click();
  expect((await (await switchResponse).json()).action.testScope).toBe('NONE');
  await expect(panel.getByRole('link', { name: '打开验收页面', exact: true })).toBeVisible({
    timeout: 12000,
  });
  expect(
    (await (await page.request.get(f.site.url + '/.workbench-deployment.json')).json()).ticketId,
  ).toBe(f.first.id);
});
test('labels an older live result of the same Ticket and disables acceptance of its newer result', async ({
  page,
}) => {
  const f = await setup(page, 'Historical result disclosure');
  const old = (await (await page.request.get(`/api/projects/${f.project.id}`)).json())
    .currentDeploymentId;
  const preparation = await (
    await page.request.post(`/api/tickets/${f.second.id}/prepare-acceptance`, {
      data: { resultId: f.second.currentResultId, includeChanges: false },
    })
  ).json();
  await expect
    .poll(
      async () => (await (await page.request.get(`/api/actions/${preparation.id}`)).json()).status,
      { timeout: 12000 },
    )
    .toBe('COMPLETED');
  const restore = await (
    await page.request.post(`/api/deployments/${old}/activate`, { data: {} })
  ).json();
  await expect
    .poll(
      async () => (await (await page.request.get(`/api/actions/${restore.id}`)).json()).status,
      { timeout: 12000 },
    )
    .toBe('COMPLETED');
  await page.goto(`/projects/${f.project.id}/tickets/${f.second.id}`);
  const panel = page.getByRole('region', { name: '本地部署', exact: true });
  await expect(panel).toContainText('尚未部署最新待验收版本');
  await expect(panel.getByRole('link', { name: '查看当前历史版本', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '验收完成', exact: true })).toBeDisabled();
});
