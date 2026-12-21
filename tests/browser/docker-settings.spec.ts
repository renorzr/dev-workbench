import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { repo } from '../helpers.js';
test('saves isolated developer settings across unrelated project edits', async ({ page }) => {
  const root = await mkdtemp(join(tmpdir(), 'wb-settings-'));
  try {
    const repositoryPath = await repo(root);
    const project = await (
      await page.request.post('/api/projects', {
        data: { name: 'Docker settings', repositoryPath },
      })
    ).json();
    expect(project.developerMode).toBe('NATIVE');
    await page.goto('/projects/' + project.id + '/settings');
    await page.getByLabel('运行方式').selectOption('DOCKER');
    await page.getByLabel('并行 Ticket 上限').selectOption('2');
    await page.getByLabel('开发镜像').fill('Dockerfile');
    const saved = page.waitForResponse((r) => r.request().method() === 'PATCH');
    await page.getByRole('button', { name: '保存开发环境' }).click();
    expect((await saved).ok()).toBeTruthy();
    const patched = await page.request.patch('/api/projects/' + project.id, {
      data: { name: 'Updated' },
    });
    expect(await patched.json()).toMatchObject({
      developerMode: 'DOCKER',
      developerImage: 'Dockerfile',
      parallelTickets: 2,
    });
    await page.reload();
    await expect(page.getByLabel('并行 Ticket 上限')).toHaveValue('2');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
