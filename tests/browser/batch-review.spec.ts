import { git } from '../../apps/server/src/infrastructure/git.js';
import { test, expect } from '@playwright/test';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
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

test('follows the batch from Agent completion through a quiet build, file publication and release', async ({
  page,
}) => {
  test.setTimeout(75000);
  const root = await mkdtemp(join(tmpdir(), 'batch-stage-'));
  const repositoryPath = await repo(root);
  const site = await reviewSite(repositoryPath, root);
  const configPath = join(repositoryPath, '.workbench/deploy.json');
  const gate = join(root, 'gate'),
    publishGate = join(root, 'publish');
  try {
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    await writeFile(gate, '');
    await writeFile(publishGate, '');
    await writeFile(
      join(repositoryPath, 'check-stage.mjs'),
      `import{existsSync}from'node:fs';console.log('ops/check-traffic.mjs: 2.31s');while(existsSync(${JSON.stringify(gate)}))await new Promise(r=>setTimeout(r,100));`,
    );
    config.build = 'node check-stage.mjs && ' + config.build;
    config.deploy =
      `echo 'WORKBENCH_PROGRESS {"completed":7,"total":12,"label":"发布文件"}'; while test -e "${publishGate}"; do sleep .1; done; ` +
      config.deploy;
    config.timeoutSeconds = 55;
    await writeFile(configPath, JSON.stringify(config));
    await git(repositoryPath, ['add', '.workbench/deploy.json', 'check-stage.mjs']);
    await git(repositoryPath, ['commit', '-m', 'Gate build and publish for progress test']);
    const project = await (
      await page.request.post('/api/projects', { data: { name: 'Batch activity', repositoryPath } })
    ).json();
    const base = '/projects/' + project.id;
    for (const title of ['Alpha', 'Bravo'])
      await page.request.post('/api' + base + '/tickets', {
        data: { title, description: title, executionAuthorization: 'AUTHORIZED' },
      });
    const job = async () =>
      (await (await page.request.get('/api' + base + '/queue')).json()).find(
        (j: { jobType: string }) => j.jobType === 'ACTION',
      );
    await expect
      .poll(async () => (await job())?.deployment?.steps, { timeout: 20000 })
      .toContain('check-stage.mjs');
    const actionId = (await job()).targetId;
    await page.goto(base + '/actions/' + actionId);
    const progress = page.getByRole('region', { name: '任务进度' });
    await expect(progress).toContainText('后台构建中');
    await expect(progress).toContainText('Agent 集成验证已通过');
    await expect(progress).toContainText('check-stage.mjs');
    await expect(progress).toContainText('ops/check-traffic.mjs: 2.31s');
    await expect(page.getByText('持续更新', { exact: true })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await progress.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await rm(gate);
    await expect(progress).toContainText('后台发布中', { timeout: 10000 });
    await expect(progress).toContainText('7 / 12 文件');
    await expect(progress).not.toContainText('check-stage.mjs');
    await page.goto(base + '/queue');
    await expect(progress).toContainText('7 / 12 文件');
    await page.goto(base + '/actions/' + actionId);
    await rm(publishGate);
    await expect(progress).toContainText('已发布到验收环境', { timeout: 14000 });
    await expect(page.getByText('持续更新', { exact: true })).toHaveCount(0);
  } finally {
    await site.close();
    await rm(root, { recursive: true, force: true });
  }
});
