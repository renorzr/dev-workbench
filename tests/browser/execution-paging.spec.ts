import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';

for (const kind of ['tickets', 'actions']) {
  test(
    kind + ' Developer loads only recent activities until explicitly paged',
    async ({ page }) => {
      const root = await mkdtemp(join(tmpdir(), 'execution-paging-'));
      try {
        const { id } = await (
          await page.request.post('/api/projects', {
            data: { name: kind, repositoryPath: await repo(root), deploymentMode: 'NONE' },
          })
        ).json();
        const path = '/projects/' + id + '/' + kind;
        const ticket = kind === 'tickets';
        const res = await page.request.post('/api' + path, {
          data: {
            description: 'BROWSER_PAGED_LOG',
            ...(ticket
              ? { title: '分页测试', executionAuthorization: 'AUTHORIZED' }
              : { executionMode: 'ISOLATED_WRITE' }),
          },
        });
        expect(res.ok()).toBe(true);
        const task = await res.json();
        await expect
          .poll(
            async () =>
              (await (await page.request.get('/api/' + kind + '/' + task.id)).json()).status,
            { timeout: 15000 },
          )
          .toBe(ticket ? 'REVIEW' : 'COMPLETED');
        const queries: string[] = [];
        const history: string[] = [];
        page.on('request', (request) => {
          const url = new URL(request.url());
          if (/\/tickets\/[^/]+\/(runs|timeline)$/.test(url.pathname))
            history.push(url.pathname.split('/').at(-1)!);
          if (url.pathname.endsWith('/logs')) queries.push(url.search);
        });
        await page.goto(path + '/' + task.id);
        if (ticket) {
          await expect(page.locator('.issue-comment').first()).toBeVisible();
          expect(history).toEqual([]);
          await page.getByRole('button', { name: '执行与测试', exact: true }).click();
        }
        const run = page.locator('.run-card').filter({ hasText: 'DEVELOPER' });
        const messages = run.locator('article.execution-message');
        const older = run.getByRole('button', { name: '加载更早的执行过程' });
        await expect(messages).toHaveCount(7);
        await expect(messages.first()).toContainText('步骤 13');
        await expect(run.getByRole('button', { name: '已执行1条命令' })).toBeVisible();
        expect(queries).toEqual([expect.stringContaining('before=latest')]);
        await older.click();
        await expect(messages).toHaveCount(15);
        await expect(messages.first()).toContainText('步骤 5');
        await older.click();
        await expect(messages).toHaveCount(19);
        await expect(older).toHaveCount(0);
        await expect(messages.last()).toContainText('步骤 19');
        expect(queries).toHaveLength(3);
        if (ticket) {
          expect(history).not.toContain('timeline');
          await page.getByRole('button', { name: '时间线', exact: true }).click();
          await expect(page.locator('.execution-timeline')).toBeVisible();
          expect(history).toContain('timeline');
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}
