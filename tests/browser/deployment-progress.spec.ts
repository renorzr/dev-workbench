import { test, expect } from '@playwright/test';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { repo } from '../helpers.js';
import { git } from '../../apps/server/src/infrastructure/git.js';

test('shows live file counts and timing without claiming verification on a disposable site', async ({
  page,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'preview-progress-'));
  const gate = join(root, 'gate');
  try {
    const repositoryPath = await repo(root);
    await mkdir(join(repositoryPath, '.workbench'));
    await writeFile(gate, 'wait');
    await writeFile(
      join(repositoryPath, '.workbench/deploy.json'),
      JSON.stringify({
        version: 1,
        url: 'http://127.0.0.1:1/',
        build: 'true',
        deploy: `echo 'WORKBENCH_PROGRESS {"completed":12,"total":50,"label":"发布文件"}'; while test -e "${gate}"; do sleep .1; done`,
        verify: false,
        rollback: false,
        timeoutSeconds: 20,
      }),
    );
    await git(repositoryPath, ['add', '.workbench']);
    await git(repositoryPath, ['commit', '-m', 'test deployment']);
    const project = await (
      await page.request.post('/api/projects', {
        data: { name: 'Preview progress', repositoryPath, deploymentMode: 'AUTO' },
      })
    ).json();
    const ticket = await (
      await page.request.post('/api/projects/' + project.id + '/tickets', {
        data: {
          title: 'Deploy preview',
          description: 'preview',
          executionAuthorization: 'AUTHORIZED',
        },
      })
    ).json();
    await page.goto('/projects/' + project.id + '/tickets/' + ticket.id);
    const panel = page.getByRole('region', { name: '本地部署' });
    await expect(panel.getByRole('progressbar', { name: '发布文件' })).toHaveAttribute(
      'value',
      '12',
      { timeout: 12000 },
    );
    await expect(panel).toContainText('12 / 50 文件');
    await rm(gate);
    await expect(panel.getByRole('link', { name: '打开验收页面' })).toBeVisible({ timeout: 10000 });
    await panel.locator('summary').filter({ hasText: '部署记录' }).click();
    await expect(panel).toContainText('部署耗时');
    await expect(panel).toContainText('未启用站点验证');
    await expect(panel).not.toContainText('验证通过');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
