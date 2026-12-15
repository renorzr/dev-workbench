import { test, expect, type Page } from '@playwright/test';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';
import { git } from '../../apps/server/src/infrastructure/git.js';
let root: string;
test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'sync-scope-browser-'));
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
  const ticket = await (
    await page.request.post(`/api/projects/${project.id}/tickets`, {
      data: {
        title: 'Fixed feature',
        description: 'fixed feature',
        executionAuthorization: 'AUTHORIZED',
      },
    })
  ).json();
  await expect
    .poll(async () => (await (await page.request.get(`/api/tickets/${ticket.id}`)).json()).status)
    .toBe('REVIEW');
  const current = await (await page.request.get(`/api/tickets/${ticket.id}`)).json();
  await writeFile(join(path, 'main-added.txt'), 'new main');
  await git(path, ['add', 'main-added.txt']);
  await git(path, ['commit', '-m', 'Advance main']);
  await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
  const panel = page.getByRole('region', { name: '验收与 Git 提交', exact: true });
  await expect(
    panel.getByRole('button', { name: '同步主分支并重新验证', exact: true }),
  ).toBeVisible();
  return { project, ticket: current, panel };
}
const labels = { NONE: '不回归', MINIMAL: '最小回归', TARGETED: '影响范围回归', FULL: '全量回归' };
for (const scope of ['NONE', 'MINIMAL', 'TARGETED', 'FULL'] as const) {
  test(`synchronizes using ${scope} and reports the selected regression range`, async ({
    page,
  }) => {
    const f = await setup(page, 'Scope ' + scope);
    const select = f.panel.getByLabel('回归范围', { exact: true });
    await expect(select).toHaveValue('TARGETED');
    expect(await select.locator('option').allTextContents()).toEqual([
      '不回归',
      '最小回归',
      '影响范围回归',
      '全量回归',
    ]);
    await select.selectOption(scope);
    if (scope === 'NONE') {
      await page.setViewportSize({ width: 390, height: 844 });
      const control = f.panel.locator('.regression-scope-control');
      expect((await control.boundingBox())!.height).toBeLessThanOrEqual(32);
      await control.getByRole('button', { name: '回归范围说明' }).click();
      await expect(control.getByRole('tooltip')).toContainText('不运行回归测试');
      await page.keyboard.press('Escape');
      await expect(control.getByRole('tooltip')).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await page.screenshot({
        path: 'artifacts/browser/sync-no-regression-mobile.png',
        fullPage: true,
      });
    }
    const response = page.waitForResponse(
      (r) =>
        r.url().endsWith(`/api/tickets/${f.ticket.id}/prepare-acceptance`) &&
        r.request().method() === 'POST',
    );
    await f.panel.getByRole('button', { name: '同步主分支并重新验证', exact: true }).click();
    const result = await response;
    expect(result.status()).toBe(202);
    const a = await result.json();
    expect(a.testScope).toBe(scope);
    expect(result.request().postDataJSON().testScope).toBe(scope);
    await page.goto(`/projects/${f.project.id}/actions/${a.id}`);
    await expect(
      page.locator('.detail-heading').getByText('已完成', { exact: true }),
    ).toBeVisible();
    await expect(page.locator('.action-meta')).toContainText(`回归范围：${labels[scope]}`);
    await expect(page.getByRole('region', { name: '测试覆盖报告' })).toContainText(
      `所选：${labels[scope]}`,
    );
    if (scope === 'NONE') {
      const runs = await (await page.request.get(`/api/tickets/${f.ticket.id}/runs`)).json();
      const actionRun = runs.find(
        (r: { resumeContext?: { testPolicy?: { scope: string; integration: boolean } } }) =>
          r.resumeContext?.testPolicy?.scope === 'NONE' && r.resumeContext?.testPolicy?.integration,
      );
      expect(actionRun.report.tests).toEqual([]);
      await expect(page.locator('.full-panel')).toContainText('未运行回归');
      await page.screenshot({
        path: 'artifacts/browser/sync-no-regression-report.png',
        fullPage: true,
      });
    }
  });
}
test('keeps the chosen range visible and locked after queued synchronization is reloaded', async ({
  page,
}) => {
  const f = await setup(page, 'Queued scope lock');
  const busy = await (
    await page.request.post(`/api/projects/${f.project.id}/tickets`, {
      data: { title: 'Other writer', description: 'WAIT', executionAuthorization: 'AUTHORIZED' },
    })
  ).json();
  await expect
    .poll(async () => (await (await page.request.get(`/api/tickets/${busy.id}`)).json()).status)
    .toBe('IN_PROGRESS');
  await f.panel.getByLabel('回归范围', { exact: true }).selectOption('FULL');
  const response = page.waitForResponse(
    (r) =>
      r.url().endsWith(`/api/tickets/${f.ticket.id}/prepare-acceptance`) &&
      r.request().method() === 'POST',
  );
  await f.panel.getByRole('button', { name: '同步主分支并重新验证', exact: true }).click();
  const action = await (await response).json();
  const changed = await page.request.post(`/api/tickets/${f.ticket.id}/prepare-acceptance`, {
    data: { resultId: f.ticket.currentResultId, includeChanges: false, testScope: 'NONE' },
  });
  expect(changed.status()).toBe(409);
  expect((await changed.json()).error.message).toContain('回归范围已锁定');
  await page.reload();
  await expect(f.panel.getByRole('status').filter({ hasText: '回归范围：全量回归' })).toBeVisible();
  await expect(f.panel.getByLabel('回归范围', { exact: true })).toHaveCount(0);
  expect((await (await page.request.get(`/api/actions/${action.id}`)).json()).testScope).toBe(
    'FULL',
  );
  await page.request.post(`/api/tickets/${busy.id}/cancel`, { data: {} });
});
