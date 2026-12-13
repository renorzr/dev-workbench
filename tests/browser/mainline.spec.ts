import { test, expect, type Page } from '@playwright/test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';
import { git, gitSnapshot } from '../../apps/server/src/infrastructure/git.js';

let root: string;
test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'mainline-browser-'));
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
  const create = async (title: string) => {
    const ticket = await (
      await page.request.post(`/api/projects/${project.id}/tickets`, {
        data: { title, description: title, executionAuthorization: 'AUTHORIZED' },
      })
    ).json();
    await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
    await expect(page.getByRole('button', { name: '验收完成', exact: true })).toBeEnabled({
      timeout: 15000,
    });
    return (await page.request.get(`/api/tickets/${ticket.id}`)).json();
  };
  const ticket = await create('Mainline feature');
  return {
    path,
    project,
    ticket,
    create,
    panel: page.getByRole('region', { name: '验收与 Git 提交' }),
  };
}

test('acceptance merges main, preserves later edits, and can backfill a historical missing merge', async ({
  page,
}) => {
  const f = await setup(page, 'Automatic main merge');
  const before = await git(f.path, ['rev-parse', 'main']);
  const details = await (await page.request.get(`/api/tickets/${f.ticket.id}/diff`)).json();
  await writeFile(join(details.workspace.path, 'later.txt'), 'not in accepted result');
  await expect(f.panel.getByText('工作区有未纳入当前成果的新修改。', { exact: false })).toBeVisible(
    { timeout: 10000 },
  );
  await f.panel.getByRole('button', { name: '验收完成', exact: true }).click();
  await expect(page.locator('.detail-heading').getByText('已完成', { exact: true })).toBeVisible();
  await expect(f.panel).toContainText('默认分支已包含此提交');
  const accepted = await (await page.request.get(`/api/tickets/${f.ticket.id}/acceptance`)).json();
  expect(await git(f.path, ['rev-parse', 'main'])).toBe(accepted.commit);
  await expect(git(f.path, ['show', 'main:later.txt'])).rejects.toBeTruthy();
  await git(f.path, ['reset', '--hard', before]);
  await expect(f.panel.getByRole('button', { name: '补合主分支', exact: true })).toBeEnabled({
    timeout: 10000,
  });
  await f.panel.getByRole('button', { name: '补合主分支', exact: true }).click();
  await expect(f.panel).toContainText('默认分支已包含此提交', { timeout: 10000 });
  const backfilled = await (
    await page.request.get(`/api/tickets/${f.ticket.id}/acceptance`)
  ).json();
  expect(backfilled.acceptance.finishedAt).toBe(accepted.acceptance.finishedAt);
  expect(backfilled.mainline.integration.purpose).toBe('BACKFILL');
});

test('shows new modification diff, validates in isolation, and accepts the new fixed result', async ({
  page,
}) => {
  const f = await setup(page, 'New modifications');
  const source = await (await page.request.get(`/api/tickets/${f.ticket.id}/diff`)).json();
  await writeFile(
    join(source.workspace.path, 'new-feature.txt'),
    'new feature from acceptance review\n',
  );
  const before = await gitSnapshot(source.workspace.path);
  await expect(f.panel.getByRole('button', { name: '查看新增修改', exact: true })).toBeVisible({
    timeout: 10000,
  });
  await f.panel.getByRole('button', { name: '查看新增修改', exact: true }).click();
  await expect(f.panel.locator('.mainline-diff')).toContainText(
    '+new feature from acceptance review',
  );
  await f.panel.getByRole('button', { name: '纳入新修改并重新验证', exact: true }).click();
  await expect
    .poll(
      async () =>
        (await (await page.request.get(`/api/tickets/${f.ticket.id}`)).json()).currentResultId,
    )
    .not.toBe(f.ticket.currentResultId);
  await expect(f.panel.getByRole('button', { name: '验收完成', exact: true })).toBeEnabled({
    timeout: 10000,
  });
  await f.panel.getByRole('button', { name: '验收完成', exact: true }).click();
  await expect(page.locator('.detail-heading').getByText('已完成', { exact: true })).toBeVisible();
  expect(await git(f.path, ['show', 'main:new-feature.txt'])).toBe(
    'new feature from acceptance review',
  );
  expect(await gitSnapshot(source.workspace.path)).toEqual(before);
});

test('syncs a divergent main before acceptance and keeps uncommitted main work visible on mobile', async ({
  page,
}) => {
  const f = await setup(page, 'Divergent main');
  await writeFile(join(f.path, 'other-feature.txt'), 'another accepted feature\n');
  await git(f.path, ['add', 'other-feature.txt']);
  await git(f.path, ['commit', '-m', 'Main advanced']);
  await expect(
    f.panel.getByRole('button', { name: '同步主分支并重新验证', exact: true }),
  ).toBeVisible({ timeout: 10000 });
  await expect(f.panel.getByRole('button', { name: '验收完成', exact: true })).toBeDisabled();
  await f.panel.getByRole('button', { name: '同步主分支并重新验证', exact: true }).click();
  await expect
    .poll(
      async () =>
        (await (await page.request.get(`/api/tickets/${f.ticket.id}`)).json()).currentResultId,
    )
    .not.toBe(f.ticket.currentResultId);
  await expect(f.panel.getByRole('button', { name: '验收完成', exact: true })).toBeEnabled({
    timeout: 10000,
  });
  await f.panel.getByRole('button', { name: '验收完成', exact: true }).click();
  await expect(f.panel).toContainText('默认分支已包含此提交');
  expect(await git(f.path, ['show', 'main:other-feature.txt'])).toBe('another accepted feature');
  await writeFile(join(f.path, 'uncommitted.txt'), 'main local changes\n');
  await expect(
    f.panel.getByRole('button', { name: '查看主分支未提交修改', exact: true }),
  ).toBeVisible({ timeout: 10000 });
  await f.panel.getByRole('button', { name: '查看主分支未提交修改', exact: true }).click();
  await expect(f.panel.locator('.mainline-diff')).toContainText('+main local changes');
  const contrast = await f.panel.locator('.mainline-diff').evaluate(element => {
    const css = getComputedStyle(element);
    const luminance = (color: string) => {
      const rgb = color.match(/[\d.]+/g)!.slice(0, 3).map(Number).map(channel => {
        const value = channel / 255; return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
      });
      return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
    };
    const foreground = luminance(css.color), background = luminance(css.backgroundColor);
    return (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05);
  });
  expect(contrast).toBeGreaterThanOrEqual(4.5);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({
    path: 'artifacts/browser/mainline-acceptance-mobile.png',
    fullPage: true,
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({
    path: 'artifacts/browser/mainline-acceptance-desktop.png',
    fullPage: true,
  });
});

test('project settings batch backfills selected historical results and preserves every result commit', async ({
  page,
}) => {
  const f = await setup(page, 'Batch historical merges'),
    base = await git(f.path, ['rev-parse', 'main']);
  await f.panel.getByRole('button', { name: '验收完成', exact: true }).click();
  await expect(page.locator('.detail-heading').getByText('已完成', { exact: true })).toBeVisible();
  const first = await (await page.request.get(`/api/tickets/${f.ticket.id}/acceptance`)).json();
  const second = await f.create('Second historical result');
  await f.panel.getByRole('button', { name: '验收完成', exact: true }).click();
  await expect(page.locator('.detail-heading').getByText('已完成', { exact: true })).toBeVisible();
  const last = await (await page.request.get(`/api/tickets/${second.id}/acceptance`)).json();
  await git(f.path, ['reset', '--hard', base]);
  await page.getByRole('button', { name: '项目设置', exact: true }).click();
  const panel = page.getByRole('region', { name: '主分支成果整合' });
  await expect(panel.locator('.mainline-history li')).toHaveCount(2, { timeout: 10000 });
  await panel.getByRole('checkbox').nth(0).check();
  await panel.getByRole('checkbox').nth(1).check();
  await panel.getByRole('button', { name: '补合所选成果', exact: true }).click();
  await expect(panel).toContainText('所有可确认的已验收成果均已合入默认分支', { timeout: 15000 });
  await git(f.path, ['merge-base', '--is-ancestor', first.commit, 'main']);
  await git(f.path, ['merge-base', '--is-ancestor', last.commit, 'main']);
});
