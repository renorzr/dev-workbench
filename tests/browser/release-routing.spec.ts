import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { repo } from '../helpers.js';
test('a release repair in review links to the repository and explains remote verification', async ({
  page,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'wb-release-'));
  try {
    const repositoryPath = await repo(root);
    const project = await (
      await page.request.post('/api/projects', {
        data: { name: 'Release', repositoryPath, deploymentMode: 'NONE' },
      })
    ).json();
    const ticket = await (
      await page.request.post('/api/projects/' + project.id + '/tickets', {
        data: {
          title: '修复 GitHub Actions 部署',
          description: '修复 OSS 发布脚本',
          executionAuthorization: 'AUTHORIZED',
        },
      })
    ).json();
    await page.goto('/projects/' + project.id + '/tickets/' + ticket.id);
    await expect(page.getByText('远端发布验证', { exact: true })).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('link', { name: '代码页' })).toHaveAttribute(
      'href',
      '/projects/' + project.id + '/code',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
