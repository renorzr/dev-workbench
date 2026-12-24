import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';

test('a Ticket number deep in chat history does not extend the page below the footer', async ({
  page,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'chat-layout-'));
  try {
    const project = await (
      await page.request.post('/api/projects', {
        data: { name: '长对话', repositoryPath: await repo(root), deploymentMode: 'NONE' },
      })
    ).json();
    await page.goto('/projects/' + project.id + '/assistant');
    await page.getByLabel('发送给 Assistant').fill('请整理 Ticket 草稿。\n\n'.repeat(80));
    await page.getByRole('button', { name: '发送消息' }).click();
    const draft = page.locator('.ticket-draft-card');
    await draft.getByRole('button', { name: '创建 Ticket', exact: true }).click();
    await expect(draft.locator('.ticket-number-copy')).toBeVisible();
    for (const viewport of [
      { width: 1440, height: 1000 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      const layout = await page.locator('.chat-scroll').evaluate((chat) => {
        const footer = document.querySelector('.app-footer')!;
        return {
          overflow: chat.scrollHeight - chat.clientHeight,
          gap:
            document.documentElement.scrollHeight -
            (footer.getBoundingClientRect().bottom + window.scrollY),
        };
      });
      expect(layout.overflow).toBeGreaterThan(viewport.height);
      expect(layout.gap).toBeLessThanOrEqual(1);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
