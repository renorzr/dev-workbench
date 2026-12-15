import { test, expect } from '@playwright/test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';
test('approve and revise a Ticket with independent regression choices', async ({ page }) => {
  const root = await mkdtemp(join(tmpdir(), 'ticket-scope-'));
  try {
    const project = await (
      await page.request.post('/api/projects', {
        data: { name: 'Scope', repositoryPath: await repo(root, 'scope'), deploymentMode: 'NONE' },
      })
    ).json();
    const ticket = await (
      await page.request.post('/api/projects/' + project.id + '/tickets', {
        data: { title: 'Scope ticket', description: 'Verify scope' },
      })
    ).json();
    await page.goto('/projects/' + project.id + '/tickets/' + ticket.id);
    const approval = page.locator('.issue-sidebar').getByLabel('回归范围', { exact: true });
    await expect(approval).toHaveValue('TARGETED');
    const control = page.locator('.issue-sidebar .regression-scope-control');
    expect((await control.boundingBox())!.height).toBeLessThanOrEqual(32);
    await expect(control.locator('[role=tooltip]')).toBeHidden();
    await control.getByRole('button', { name: '回归范围说明' }).hover();
    await expect(control.getByRole('tooltip')).toContainText('受影响模块');
    await approval.selectOption('NONE');
    await page.getByRole('button', { name: '批准并执行' }).click();
    await expect(page.locator('.issue-sidebar')).toContainText('回归范围 · 不回归');
    await expect(approval).toHaveCount(0);
    await expect(page.locator('.issue-composer select')).toHaveCount(0);
    await page.getByLabel('Ticket 修改意见').fill('update title only');
    const revision = page.locator('.issue-composer').getByLabel('回归范围', { exact: true });
    await expect(revision).toHaveValue('TARGETED');
    await revision.selectOption('MINIMAL');
    await page.getByRole('button', { name: '提交修改意见', exact: true }).click();
    await expect(page.locator('.issue-sidebar')).toContainText('回归范围 · 最小回归');
    await expect(page.locator('.issue-meta')).toContainText('待验收');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('authorize before and during analysis without bypassing dependencies', async ({ page }) => {
  const root = await mkdtemp(join(tmpdir(), 'early-authorization-'));
  try {
    const project = await (
      await page.request.post('/api/projects', {
        data: {
          name: 'Early authorization',
          repositoryPath: await repo(root),
          deploymentMode: 'NONE',
        },
      })
    ).json();
    const create = async (title: string, dependsOn: string[] = []) =>
      (
        await page.request.post(`/api/projects/${project.id}/tickets`, {
          data: { title, description: 'BROWSER_HOLD_ANALYSIS', dependsOn, testScope: 'MINIMAL' },
        })
      ).json();
    const gate = join(root, 'hold-analysis');
    await writeFile(gate, '');
    const upstream = await create('First');
    const downstream = await create('Second', [upstream.id]);
    const authorize = page.getByRole('button', { name: '提前授权开发', exact: true });
    for (const [ticket, status] of [
      [downstream, '已创建'],
      [upstream, '分析中'],
    ] as const) {
      await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
      await expect(page.locator('.issue-meta')).toContainText(status);
      await authorize.click();
      await expect(page.locator('.issue-auth')).toHaveText('Ticket 已授权');
      await expect(authorize).toHaveCount(0);
      await expect(page.locator('.issue-meta')).toContainText(status);
      await expect(page.locator('.issue-sidebar')).toContainText('回归范围 · 最小回归');
    }
    await rm(gate);
    for (const ticket of [upstream, downstream]) {
      await expect
        .poll(
          async () => (await (await page.request.get(`/api/tickets/${ticket.id}`)).json()).status,
          { timeout: 12000 },
        )
        .toBe('REVIEW');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
