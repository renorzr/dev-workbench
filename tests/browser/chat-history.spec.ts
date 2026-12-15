import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';

test('opens at latest messages, keeps position while prepending and resets on switching conversations', async ({
  page,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'chat-history-'));
  try {
    const project = await (
      await page.request.post('/api/projects', {
        data: { name: 'History', repositoryPath: await repo(root) },
      })
    ).json();
    const base = '/api/projects/' + project.id;
    const conversation = (await (await page.request.get(base + '/conversations')).json())[0];
    const rows = Array.from({ length: 67 }, (_, i) => ({
      id: 'm' + i,
      conversationId: conversation.id,
      role: 'user',
      content: 'Chat entry ' + i,
      status: 'COMPLETED',
      createdAt: 100 + i,
    }));
    await page.route(`**/api/conversations/${conversation.id}/messages?*`, async (route) => {
      const q = new URL(route.request().url()).searchParams;
      expect(q.get('limit')).toBe('30');
      const end = q.has('before') ? rows.findIndex((m) => m.id === q.get('before')) : rows.length;
      await route.fulfill({
        json: { messages: rows.slice(Math.max(0, end - 30), end), hasMore: end > 30 },
      });
    });
    await page.goto(`/projects/${project.id}`);
    const list = page.locator('.chat-scroll');
    const items = list.locator('.message');
    await expect(items).toHaveCount(30);
    await expect(items.last()).toBeInViewport();
    await expect(items.first()).toContainText('Chat entry 37');
    const top = await list.evaluate((el) => el.getBoundingClientRect().top);
    await list.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(items).toHaveCount(60);
    const anchor = items.nth(30);
    await expect(anchor).toBeInViewport();
    expect((await anchor.boundingBox())!.y - top).toBeLessThan(80);
    await list.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(items).toHaveCount(67);
    await expect(items.first()).toContainText('Chat entry 0');
    await expect(page.getByRole('button', { name: '加载更早的消息' })).toHaveCount(0);
    await page.getByRole('button', { name: '新建对话' }).click();
    await expect(items).toHaveCount(0);
    await page.getByLabel('选择对话').selectOption(conversation.id);
    await expect(items).toHaveCount(30);
    await expect(items.last()).toBeInViewport();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
