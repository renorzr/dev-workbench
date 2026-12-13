import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';

test('withdraws feedback from the Ticket discussion and restores the review controls', async ({
  page,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'wb-revision-browser-'));
  try {
    const project = await (
      await page.request.post('/api/projects', {
        data: { name: 'Revision', repositoryPath: await repo(root), deploymentMode: 'NONE' },
      })
    ).json();
    const ticket = await (
      await page.request.post('/api/projects/' + project.id + '/tickets', {
        data: {
          title: 'Review this feature',
          description: 'Test withdrawal',
          executionAuthorization: 'AUTHORIZED',
        },
      })
    ).json();
    const api = '/api/tickets/' + ticket.id;
    await expect
      .poll(async () => (await (await page.request.get(api)).json()).status)
      .toBe('REVIEW');
    await page.request.patch(api, { data: { executionAuthorization: 'REQUIRES_APPROVAL' } });
    await page.goto('/projects/' + project.id + '/tickets/' + ticket.id);
    await page.getByLabel('Ticket 修改意见').fill('撤销本轮返修测试');
    await page.getByRole('button', { name: '提交修改意见', exact: true }).click();
    await expect
      .poll(async () => (await (await page.request.get(api)).json()).status)
      .toBe('AWAITING_APPROVAL');
    await page.getByRole('button', { name: '撤销修改意见', exact: true }).click();
    const modal = page.getByRole('dialog', { name: '撤销修改意见' });
    await modal.getByRole('button', { name: '确认撤销' }).click();
    await expect(page.getByText('修改意见 · 已撤销', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '验收完成', exact: true })).toBeEnabled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
