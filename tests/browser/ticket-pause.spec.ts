import { test, expect, type Page } from '@playwright/test';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';
let root: string;
test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'ticket-pause-browser-'));
  await mkdir('artifacts/browser', { recursive: true });
});
test.afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
async function setup(page: Page, name: string) {
  const path = await repo(root, name);
  const project = await (
    await page.request.post('/api/projects', {
      data: { name, repositoryPath: path, deploymentMode: 'NONE' },
    })
  ).json();
  const create = async (title: string) =>
    await (
      await page.request.post(`/api/projects/${project.id}/tickets`, {
        data: { title, description: title, executionAuthorization: 'AUTHORIZED' },
      })
    ).json();
  const ticket = await create('WAIT_ONCE original developer');
  await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
  const header = page.locator('.ticket-development-actions');
  await expect(header.getByRole('button', { name: '暂停开发', exact: true })).toBeVisible();
  return { project, ticket, create, header };
}
async function pause(page: Page, header: ReturnType<Page['locator']>) {
  await header.getByRole('button', { name: '暂停开发', exact: true }).click();
  await expect(header.getByRole('button', { name: '继续开发', exact: true })).toBeVisible();
  await expect(page.locator('.issue-meta').getByText('已暂停', { exact: true })).toBeVisible();
}
test('pauses from the Ticket header, preserves state across reload, and continues the original Job', async ({
  page,
}) => {
  const f = await setup(page, 'Pause and continue');
  await pause(page, f.header);
  const before = await (await page.request.get(`/api/projects/${f.project.id}/snapshot`)).json();
  const original = before.jobs.find((j: { targetId: string }) => j.targetId === f.ticket.id);
  const workspace = before.workspaces.find((w: { ticketId: string }) => w.ticketId === f.ticket.id);
  expect(
    (await (await page.request.get(`/api/tickets/${f.ticket.id}`)).json()).executionAuthorization,
  ).toBe('AUTHORIZED');
  await page.reload();
  await expect(f.header.getByRole('button', { name: '继续开发', exact: true })).toBeVisible();
  await page.screenshot({ path: 'artifacts/browser/ticket-paused.png', fullPage: true });
  await f.header.getByRole('button', { name: '查看 Diff', exact: true }).click();
  const diffDialog = page.getByRole('dialog', { name: '工作区 Diff' });
  await expect(diffDialog).toBeVisible();
  expect((await (await page.request.get(`/api/tickets/${f.ticket.id}`)).json()).status).toBe(
    'PAUSED',
  );
  await diffDialog.getByRole('button', { name: '关闭' }).click();
  await f.header.getByRole('button', { name: '继续开发', exact: true }).click();
  await expect(page.locator('.issue-meta').getByText('待验收', { exact: true })).toBeVisible();
  const after = await (await page.request.get(`/api/projects/${f.project.id}/snapshot`)).json();
  expect(after.jobs.filter((j: { targetId: string }) => j.targetId === f.ticket.id)).toHaveLength(
    1,
  );
  expect(after.jobs.find((j: { targetId: string }) => j.targetId === f.ticket.id).id).toBe(
    original.id,
  );
  expect(after.workspaces.find((w: { ticketId: string }) => w.ticketId === f.ticket.id).id).toBe(
    workspace.id,
  );
});
test('requires Diff review only after source changes and supports the confirmation on mobile', async ({
  page,
}) => {
  const f = await setup(page, 'Changed paused source');
  await pause(page, f.header);
  const source = await (await page.request.get(`/api/tickets/${f.ticket.id}/diff`)).json();
  await writeFile(
    join(source.workspace.path, 'later-user-change.txt'),
    'preserve this paused edit',
  );
  await f.header.getByRole('button', { name: '继续开发', exact: true }).click();
  const modal = page.getByRole('dialog', { name: '核对后继续开发' });
  await expect(modal).toContainText('later-user-change.txt');
  await expect(modal.getByRole('button', { name: '确认并继续开发' })).toBeEnabled();
  await expect(modal.getByRole('checkbox')).toHaveCount(0);
  expect((await (await page.request.get(`/api/tickets/${f.ticket.id}`)).json()).status).toBe(
    'PAUSED',
  );
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({
    path: 'artifacts/browser/ticket-pause-review-mobile.png',
    fullPage: true,
  });
  await modal.getByRole('button', { name: '确认并继续开发' }).click();
  await expect(page.locator('.issue-meta').getByText('待验收', { exact: true })).toBeVisible();
});
test('pauses queued development and requeues it without interrupting the current developer', async ({
  page,
}) => {
  const f = await setup(page, 'Queued pause');
  const next = await f.create('queued second feature');
  await page.goto(`/projects/${f.project.id}/tickets/${next.id}`);
  await expect(page.locator('.issue-meta').getByText('已排队', { exact: true })).toBeVisible();
  await pause(page, f.header);
  await f.header.getByRole('button', { name: '继续开发', exact: true }).click();
  await expect(page.locator('.issue-meta').getByText('已排队', { exact: true })).toBeVisible();
  expect((await (await page.request.get(`/api/tickets/${f.ticket.id}`)).json()).status).toBe(
    'IN_PROGRESS',
  );
  await page.request.post(`/api/tickets/${f.ticket.id}/cancel`, { data: {} });
});

test('continues finalization from the saved report without running the developer again', async ({
  page,
}) => {
  const path = await repo(root, 'finish');
  const project = await (
    await page.request.post('/api/projects', {
      data: { name: '收尾', repositoryPath: path, deploymentMode: 'NONE' },
    })
  ).json();
  const ticket = await (
    await page.request.post(`/api/projects/${project.id}/tickets`, {
      data: {
        title: 'BROWSER_FINALIZE',
        description: '检查收尾',
        executionAuthorization: 'AUTHORIZED',
      },
    })
  ).json();
  await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
  const button = page
    .locator('.ticket-development-actions')
    .getByRole('button', { name: '继续收尾' });
  await expect(button).toBeVisible({ timeout: 12000 });
  await page.getByRole('button', { name: '执行与测试', exact: true }).click();
  await expect(page.getByText(/工作区锁仍保留/)).toBeVisible();
  await expect(page.getByText('未能获取终端清单')).toBeVisible();
  await button.click();
  await expect(page.locator('.issue-meta').getByText('待验收', { exact: true })).toBeVisible({
    timeout: 10000,
  });
  await expect(page.getByText(/复用已保存报告/)).toBeVisible();
});
