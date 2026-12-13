import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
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
    await approval.selectOption('NONE');
    await page.getByRole('button', { name: '批准并执行' }).click();
    await expect(page.locator('.issue-sidebar')).toContainText('回归范围 · 不回归');
    const revision = page.locator('.issue-composer').getByLabel('回归范围', { exact: true });
    await expect(revision).toHaveValue('TARGETED');
    await revision.selectOption('MINIMAL');
    await page.getByLabel('Ticket 修改意见').fill('update title only');
    await page.getByRole('button', { name: '提交修改意见', exact: true }).click();
    await expect(page.locator('.issue-sidebar')).toContainText('回归范围 · 最小回归');
    await expect(page.locator('.issue-meta')).toContainText('待验收');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
