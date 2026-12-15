import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';
import { reviewSite } from '../deployment-review-helpers.js';
test('auto-integrates two pending results, locks a subset and accepts only that deployment', async ({
  page,
}) => {
  test.setTimeout(60000);
  const root = await mkdtemp(join(tmpdir(), 'batch-review-'));
  const repositoryPath = await repo(root);
  const site = await reviewSite(repositoryPath, root);
  try {
    const project = await (
      await page.request.post('/api/projects', { data: { name: 'Batch preview', repositoryPath } })
    ).json();
    expect(project.reviewBatchSize).toBe(3);
    const url = '/api/projects/' + project.id;
    const create = async (title: string) =>
      (
        await page.request.post(url + '/tickets', {
          data: { title, description: title, executionAuthorization: 'AUTHORIZED' },
        })
      ).json();
    const first = await create('Alpha'),
      second = await create('Bravo');
    const review = async () => (await page.request.get(url + '/deployment-review')).json();
    await expect
      .poll(async () => Object.keys((await review()).batch?.inputs ?? {}).length, {
        timeout: 20000,
      })
      .toBe(2);
    await page.goto('/projects/' + project.id + '/tickets');
    await expect(page.locator('.ticket-row .deployment-live-badge')).toHaveCount(2);
    await page.getByRole('button', { name: /集成验收 · 2/ }).click();
    const panel = page.getByRole('dialog', { name: '集成验收' });
    await panel.getByRole('checkbox', { name: 'Bravo' }).uncheck();
    await expect(panel.getByRole('button', { name: '全部验收通过' })).toBeDisabled();
    await panel.getByLabel('回归范围', { exact: true }).selectOption('NONE');
    await panel.getByRole('button', { name: '集成并部署所选项' }).click();
    await expect(panel.getByText('验收已锁定')).toBeVisible({ timeout: 15000 });
    await expect(panel.getByRole('button', { name: '全部验收通过' })).toBeEnabled();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await panel.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
    await panel.getByRole('button', { name: '全部验收通过' }).click();
    await panel.getByRole('button', { name: '确认合入' }).click();
    await expect(panel).toHaveCount(0);
    expect((await (await page.request.get('/api/tickets/' + first.id)).json()).status).toBe('DONE');
    expect((await (await page.request.get('/api/tickets/' + second.id)).json()).status).toBe(
      'REVIEW',
    );
  } finally {
    await site.close();
    await rm(root, { recursive: true, force: true });
  }
});
