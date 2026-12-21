import { test, expect, type Page } from '@playwright/test';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';
import { git } from '../../apps/server/src/infrastructure/git.js';
let root: string;
test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'action-validation-browser-'));
  await mkdir('artifacts/browser', { recursive: true });
});
test.afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
async function setup(page: Page, name: string) {
  const path = await repo(root, name);
  const response = await page.request.post('/api/projects', {
    data: { name, repositoryPath: path, deploymentMode: 'NONE' },
  });
  expect(response.ok()).toBe(true);
  const project = await response.json();
  await page.goto(`/projects/${project.id}/actions`);
  await page.getByRole('button', { name: '创建 Action', exact: true }).click();
  const form = page.getByRole('dialog', { name: '创建维护 Action' });
  await form.getByLabel('操作内容').fill('Only inspect and verify the requested configuration');
  return { path, project, form };
}
async function submit(page: Page, form: ReturnType<Page['getByRole']>) {
  await form.getByRole('button', { name: '授权并执行', exact: true }).click();
  await page.waitForURL(/\/actions\/[\w-]+$/);
  await expect(page.locator('.detail-heading').getByText('已完成', { exact: true })).toBeVisible();
  return new URL(page.url()).pathname.split('/').at(-1)!;
}

test('defaults to affected-module coverage, persists it and reports omitted checks explicitly', async ({
  page,
}) => {
  const f = await setup(page, 'Default targeted coverage');
  await expect(f.form.getByLabel('验证范围')).toHaveValue('TARGETED');
  await f.form
    .getByLabel('操作内容')
    .fill('BROWSER_VERIFICATION_COST Verify the requested configuration');
  const actionId = await submit(page, f.form);
  const saved = await (await page.request.get(`/api/actions/${actionId}`)).json();
  expect(saved.testScope).toBe('TARGETED');
  const coverage = page.getByRole('region', { name: '测试覆盖报告' });
  await expect(coverage).toContainText('所选：按影响范围');
  await expect(coverage).toContainText('报告范围：按影响范围');
  await expect(coverage).toContainText('预计合计 762 秒');
  await expect(coverage).toContainText('完整项目回归');
  await expect(coverage).toContainText('未纳入本轮范围');
  await page.reload();
  await expect(coverage).toContainText('超过首轮 10 分钟目标');
  await expect(coverage).toContainText('所选：按影响范围');
  await page.screenshot({
    path: 'artifacts/browser/action-validation-targeted.png',
    fullPage: true,
  });
});

test('chooses minimal checks and creates a separate full supplement bound to the previewed version', async ({
  page,
}) => {
  const f = await setup(page, 'Minimal then full validation');
  await f.form.getByLabel('验证范围').selectOption('MINIMAL');
  const sourceId = await submit(page, f.form);
  await expect(page.getByRole('region', { name: '测试覆盖报告' })).toContainText('所选：最小验证');
  await page.getByRole('button', { name: '补跑全量回归', exact: true }).click();
  const preview = page.getByRole('dialog', { name: '补跑全量回归' });
  await expect(preview).toContainText('当前源码快照与原 Action 报告一致');
  await expect(preview).toContainText('不重复原操作');
  const response = page.waitForResponse(
    (r) =>
      r.url().endsWith(`/api/actions/${sourceId}/full-validation`) &&
      r.request().method() === 'POST',
  );
  await preview.getByRole('button', { name: '授权并补跑全量', exact: true }).click();
  const created = await (await response).json();
  expect(created.testScope).toBe('FULL');
  expect(created.validationOnly).toBe(true);
  expect(created.validationSourceActionId).toBe(sourceId);
  await page.waitForURL(`**/actions/${created.id}`);
  await expect(page.locator('.detail-heading').getByText('已完成', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '测试覆盖报告' })).toContainText('所选：全量回归');
  await expect(page.getByRole('region', { name: '测试覆盖报告' })).toContainText(
    '源码快照与原 Action 报告一致',
  );
  await expect(page.getByRole('button', { name: '补跑全量回归', exact: true })).toHaveCount(0);
  expect((await (await page.request.get(`/api/actions/${sourceId}`)).json()).testScope).toBe(
    'MINIMAL',
  );
  await page.screenshot({ path: 'artifacts/browser/action-validation-full.png', fullPage: true });
});

test('read-only investigation disables regression scope and leaves the source untouched', async ({
  page,
}) => {
  const f = await setup(page, 'Read only coverage');
  await f.form.getByLabel('验证范围').selectOption('FULL');
  await f.form.getByLabel('执行模式').selectOption('READ_ONLY');
  await expect(f.form.getByLabel('验证范围')).toBeDisabled();
  await expect(f.form.getByLabel('验证范围')).toHaveValue('MINIMAL');
  await expect(f.form).toContainText('只读调查只核实目标信息');
  const actionId = await submit(page, f.form);
  const saved = await (await page.request.get(`/api/actions/${actionId}`)).json();
  expect(saved.testScope).toBe('MINIMAL');
  expect(saved.executionMode).toBe('READ_ONLY');
  expect(await git(f.path, ['status', '--porcelain'])).toBe('');
  await expect(page.getByRole('button', { name: '补跑全量回归', exact: true })).toHaveCount(0);
});

test('rejects a stale full-validation preview, refreshes changed-version disclosure and stays usable on mobile', async ({
  page,
}) => {
  const f = await setup(page, 'Changed version coverage');
  const sourceId = await submit(page, f.form);
  await page.getByRole('button', { name: '补跑全量回归', exact: true }).click();
  const preview = page.getByRole('dialog', { name: '补跑全量回归' });
  await expect(preview).toContainText('源码快照与原 Action 报告一致');
  const before = (await (await page.request.get(`/api/projects/${f.project.id}/actions`)).json())
    .length;
  await writeFile(join(f.path, 'README.md'), 'new user version');
  await preview.getByRole('button', { name: '授权并补跑全量', exact: true }).click();
  await expect(
    preview.getByText('工作区已变化，请重新预览当前版本再补测', { exact: true }),
  ).toBeVisible();
  expect(
    (await (await page.request.get(`/api/projects/${f.project.id}/actions`)).json()).length,
  ).toBe(before);
  await preview.getByRole('button', { name: '刷新版本预览', exact: true }).click();
  await expect(preview).toContainText('当前源码已不同于原报告');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({
    path: 'artifacts/browser/action-validation-mobile-preview.png',
    fullPage: true,
  });
  const response = page.waitForResponse(
    (r) =>
      r.url().endsWith(`/api/actions/${sourceId}/full-validation`) &&
      r.request().method() === 'POST',
  );
  await preview.getByRole('button', { name: '授权并补跑全量', exact: true }).click();
  const created = await (await response).json();
  expect(created.validationSnapshot.sourceChanged).toBe(true);
  await page.waitForURL(`**/actions/${created.id}`);
  await expect(page.locator('.detail-heading').getByText('已完成', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '测试覆盖报告' })).toContainText(
    '源码已不同于原 Action 报告',
  );
  expect(await readFile(join(f.path, 'README.md'), 'utf8')).toBe('new user version');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({
    path: 'artifacts/browser/action-validation-mobile-result.png',
    fullPage: true,
  });
});

test('copies the Action number from detail, list and queue without navigating', async ({
  page,
}) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const f = await setup(page, 'Copy Action number');
  const id = await submit(page, f.form);
  const number = 'A-' + id.slice(0, 8).toUpperCase();
  const copy = async () => {
    const url = page.url();
    await page.evaluate(() => navigator.clipboard.writeText(''));
    const button = page.getByRole('button', { name: '复制 ' + number, exact: true });
    await button.click();
    await expect(button).toHaveAttribute('data-state', 'copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(number);
    expect(page.url()).toBe(url);
  };
  await copy();
  await page.locator('.back-button').click();
  await expect(page.locator('.action-row')).toBeVisible();
  await copy();
  await page.locator('.action-row .ticket-open-hit-area').click();
  await page.waitForURL(`**/actions/${id}`);
  await page.goto(`/projects/${f.project.id}/queue`);
  await copy();
});
