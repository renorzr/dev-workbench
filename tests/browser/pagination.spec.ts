import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';

test('pages filtered tickets, actions, queue groups and earlier agent runs', async ({ page }) => {
  const root = await mkdtemp(join(tmpdir(), 'wb-pages-'));
  try {
    const project = await (
      await page.request.post('/api/projects', {
        data: { name: 'Pagination', repositoryPath: await repo(root), deploymentMode: 'NONE' },
      })
    ).json();
    const base = '/projects/' + project.id;
    const snapshot = await (await page.request.get('/api' + base + '/snapshot')).json();
    const entries = Array.from({ length: 43 }, (_, i) => ({
      projectId: project.id,
      id: String(i + 1).padStart(8, '0'),
      title: 'Example ' + (i + 1),
      description: 'Task ' + (i + 1),
      createdAt: 1000000 + i,
      updatedAt: 1000000 + i,
      status: i === 42 ? 'DONE' : 'IN_PROGRESS',
    }));
    const run = (i: number) => ({
      id: String(i).padStart(8, '0'),
      projectId: project.id,
      role: 'MONITOR',
      startedAt: 1000000 - i,
      createdAt: 1000000 - i,
      status: 'COMPLETED',
    });
    await page.route('**/api' + base + '/snapshot', (route) =>
      route.fulfill({
        json: {
          ...snapshot,
          tickets: entries,
          actions: entries.map((e) => ({ ...e, status: 'COMPLETED' })),
          jobs: entries.map((e, i) => ({
            ...e,
            jobType: 'ACTION',
            targetId: e.id,
            status: i < 23 ? 'PENDING' : 'COMPLETED',
          })),
          runCount: 101,
          runs: Array.from({ length: 100 }, (_, i) => run(i)),
        },
      }),
    );
    const pager = (name: string) => page.getByRole('navigation', { name: name + '分页' });
    await page.goto(base + '/tickets');
    const tickets = page.locator('.ticket-row');
    await expect(tickets).toHaveCount(20);
    await pager('Ticket').getByLabel('下一页').click();
    await expect(tickets.first()).toContainText('Example 21');
    await tickets.first().locator('.ticket-open-hit-area').click();
    await page.locator('.back-button').click();
    await expect(tickets.first()).toContainText('Example 21');
    await page.getByLabel('搜索 Ticket').fill('Example 43');
    await expect(tickets).toHaveCount(1);
    await page.getByLabel('搜索 Ticket').clear();
    await expect(tickets.first()).toContainText('Example 1');
    await pager('Ticket').getByLabel('Ticket每页条数').selectOption('10');
    await page.setViewportSize({ width: 375, height: 820 });
    await pager('Ticket').getByLabel('第 5 页').click();
    await expect(tickets).toHaveCount(3);
    await expect(pager('Ticket').getByLabel('下一页')).toBeDisabled();
    expect(await pager('Ticket').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.locator('.filter-tabs').getByText('已完成').click();
    await expect(tickets).toHaveCount(1);
    await page.goto(base + '/actions');
    await pager('Action').getByLabel('下一页').click();
    await expect(page.locator('.action-row').first()).toContainText('Task 21');
    await page.goto(base + '/queue');
    await pager('等待队列').getByLabel('下一页').click();
    await expect(pager('执行历史').getByLabel('上一页')).toBeDisabled();
    await expect(page.locator('.queue-group').last().locator('.queue-card').first()).toContainText(
      'Task 43',
    );
    await page.route('**/api' + base + '/runs?offset=100&size=10', (route) =>
      route.fulfill({ json: [run(100)] }),
    );
    await page.goto(base + '/agents');
    await pager('Agent Runs').getByLabel('第 11 页').click();
    await expect(page.locator('.run-card')).toHaveCount(1);
    await expect(page.locator('.run-heading')).toContainText('00000100');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
