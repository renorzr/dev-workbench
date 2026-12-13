import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';

test('attaches material to a new Ticket, its discussion, and Assistant messages', async ({
  page,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'attachments-browser-'));
  const image = {
    name: 'reference.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jflsAAAAASUVORK5CYII=',
      'base64',
    ),
  };
  try {
    const response = await page.request.post('/api/projects', {
      data: { name: '素材测试', repositoryPath: await repo(root), deploymentMode: 'NONE' },
    });
    expect(response.ok()).toBe(true);
    const { id } = await response.json();
    const project = '/projects/' + id;
    await page.goto(project + '/tickets');
    await page.getByLabel('新建 Ticket', { exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('需求标题').fill('使用参考图');
    await dialog.getByLabel('选择附件文件').setInputFiles(image);
    await expect(dialog.getByLabel('需求与验收标准')).toHaveValue(/!\[reference.png\]\(/);
    await dialog.getByRole('button', { name: '创建 Ticket', exact: true }).click();
    const renderedImage = page.getByRole('img', { name: 'reference.png', exact: true }).first();
    await expect(renderedImage).toBeVisible();
    await expect
      .poll(async () => renderedImage.evaluate((img) => (img as HTMLImageElement).naturalWidth))
      .toBe(1);

    const reply = page.locator('.issue-composer');
    await reply.getByLabel('选择附件文件').setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('review evidence'),
    });
    await expect(reply.getByLabel('Ticket 修改意见')).toHaveValue(/\[notes.txt\]\(/);
    await reply.getByRole('button', { name: '发表评论' }).click();
    const link = page.getByRole('link', { name: 'notes.txt', exact: true });
    await expect(link).toBeVisible();
    expect(
      (await page.request.get((await link.getAttribute('href'))!)).headers()['content-disposition'],
    ).toContain('attachment');

    await page.goto(project + '/assistant');
    await page.getByLabel('选择附件文件').setInputFiles(image);
    await expect(page.getByLabel('发送给 Assistant')).toHaveValue(/!\[reference.png\]\(/);
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.getByRole('img', { name: 'reference.png', exact: true })).toBeVisible();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
