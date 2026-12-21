import { test, expect } from '@playwright/test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';
let root: string;
test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'queue-controls-browser-'));
  await mkdir('artifacts/browser', { recursive: true });
});
test.afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
test('shows state-specific queue times, previews Diff without a checkbox, and cancels failed jobs into history', async ({
  page,
}) => {
  const repositoryPath = await repo(root);
  const project = await (
    await page.request.post('/api/projects', {
      data: { name: 'Queue controls', repositoryPath, deploymentMode: 'NONE' },
    })
  ).json();
  const created: string[] = [];
  const create = async (description: string) => {
    const action = await (
      await page.request.post(`/api/projects/${project.id}/actions`, {
        data: {
          description,
          type: 'COMMAND',
          executionMode: 'ISOLATED_WRITE',
          testScope: 'MINIMAL',
        },
      })
    ).json();
    created.push(action.id);
    return action;
  };
  const status = async (id: string) =>
    (await (await page.request.get(`/api/actions/${id}`)).json()).status;
  const job = async (id: string) =>
    (await (await page.request.get(`/api/projects/${project.id}/queue`)).json()).find(
      (j: { targetId: string }) => j.targetId === id,
    );
  try {
    const done = await create('Queue completed');
    await expect.poll(() => status(done.id)).toBe('COMPLETED');
    const failed = await create('FAIL_TEST Queue failed');
    await expect.poll(() => status(failed.id)).toBe('FAILED');
    const paused = await create('WAIT_ONCE Queue paused');
    await expect.poll(() => status(paused.id)).toBe('RUNNING');
    const pausedJob = await job(paused.id);
    await page.request.post(`/api/projects/${project.id}/jobs/${pausedJob.id}/pause`, { data: {} });
    await expect.poll(() => status(paused.id)).toBe('PAUSED');
    const source = await (await page.request.get(`/api/actions/${paused.id}/diff`)).json();
    await writeFile(join(source.workspace.path, 'queue-paused-edit.txt'), 'preserve paused edit');
    const running = await create('WAIT_ONCE Queue running');
    await expect.poll(() => status(running.id)).toBe('RUNNING');
    const pending = await create('Queue pending');
    await expect.poll(() => status(pending.id)).toBe('PENDING');
    const records = await (await page.request.get(`/api/projects/${project.id}/queue`)).json();
    const pausedRecord = records.find((j: { id: string }) => j.id === pausedJob.id);
    const blockedAt = 1700000000000;
    // Render both sides of the heavy-resource queue alongside the blocked task.
    await page.route(`**/api/projects/${project.id}/snapshot`, async (route) => {
      const response = await route.fetch(),
        snapshot = await response.json();
      snapshot.jobs.find((j: { targetId: string }) => j.targetId === running.id).container = {
        name: 'wb-test',
        state: '等待重型资源',
        reason: '全量构建',
        waitingSince: Date.now() - 965000,
        queuePosition: 1,
        priorityWait: true,
        cpu: 1.5,
        cpuPercent: 12,
        currentMiB: 230,
        peakMiB: 450,
        memoryMiB: 2048,
        oomKills: 1,
      };
      snapshot.jobs.push({
        ...pausedRecord,
        id: 'owner-row',
        targetId: 'owner-target',
        status: 'RUNNING',
        container: {
          name: 'wb-owner',
          state: '重型',
          reason: '浏览器实飞',
          grantedAt: Date.now() - 970000,
          sliceEndsAt: Date.now() - 370000,
          waitingCount: 1,
          cpu: 3,
          cpuPercent: 260,
          peakMiB: 2480,
          memoryMiB: 7168,
        },
      });
      snapshot.actions.push({
        ...paused,
        id: 'owner-target',
        description: 'Queue owner',
        status: 'RUNNING',
      });
      snapshot.jobs.push({
        ...pausedRecord,
        id: 'blocked-history-row',
        targetId: 'blocked-target',
        status: 'BLOCKED',
        statusChangedAt: blockedAt,
      });
      snapshot.actions.push({
        ...paused,
        id: 'blocked-target',
        description: 'Queue blocked',
        status: 'BLOCKED',
      });
      await route.fulfill({ response, json: snapshot });
    });
    await page.goto(`/projects/${project.id}/queue`);
    const card = (title: string) =>
      page
        .locator('.queue-card')
        .filter({ has: page.locator('.queue-title strong', { hasText: title }) });
    await expect(card('Queue running')).toContainText('等待重型资源 · 已等待');
    await expect(card('Queue running')).toContainText('排队第 1 位');
    await expect(card('Queue running')).toContainText('优先分配');
    await expect(card('Queue owner')).toContainText('已占用 16 分');
    await expect(card('Queue owner')).toContainText('1 个任务等待');
    await expect(card('Queue owner')).toContainText('本轮已到期，等待安全让渡');
    await expect(card('Queue running')).toContainText('全量构建');
    await expect(card('Queue running')).toContainText('普通配额仍可用');
    await expect(card('Queue running')).toContainText('内存 230 MiB / 2 GiB');
    const check = async (title: string, label: string, value: number) => {
      await expect(card(title).locator('.queue-job-time')).toContainText(label);
      await expect(card(title).locator('.queue-job-time time')).toHaveAttribute(
        'datetime',
        new Date(value).toISOString(),
      );
    };
    await check(
      'Queue running',
      '开始执行时间',
      records.find((j: { targetId: string }) => j.targetId === running.id).startedAt,
    );
    await check(
      'Queue pending',
      '入队时间',
      records.find((j: { targetId: string }) => j.targetId === pending.id).queuedAt,
    );
    await check('Queue paused', '暂停时间', pausedRecord.statusChangedAt);
    await check('Queue blocked', '受阻时间', blockedAt);
    await check(
      'Queue completed',
      '完成时间',
      records.find((j: { targetId: string }) => j.targetId === done.id).finishedAt,
    );
    await check(
      'Queue failed',
      '失败时间',
      records.find((j: { targetId: string }) => j.targetId === failed.id).statusChangedAt,
    );
    await card('Queue paused').getByRole('button', { name: '查看 Diff', exact: true }).click();
    const modal = page.getByRole('dialog', { name: '工作区 Diff' });
    await expect(modal).toContainText('queue-paused-edit.txt');
    await expect(modal.getByRole('checkbox')).toHaveCount(0);
    expect(await status(paused.id)).toBe('PAUSED');
    await modal.getByRole('button', { name: '关闭', exact: true }).click();
    await card('Queue failed').getByRole('button', { name: '取消任务', exact: true }).click();
    await expect.poll(() => status(failed.id)).toBe('CANCELLED');
    const history = page
      .locator('.queue-group')
      .filter({ has: page.getByRole('heading', { name: '执行历史' }) });
    await expect(history).toContainText('Queue failed');
    await expect(card('Queue failed').locator('.queue-job-time')).toContainText('完成时间');
    expect(await status(running.id)).toBe('RUNNING');
    await page.screenshot({ path: 'artifacts/browser/queue-controls-desktop.png', fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({ path: 'artifacts/browser/queue-controls-mobile.png', fullPage: true });
  } finally {
    for (const id of created.reverse())
      await page.request.post(`/api/actions/${id}/cancel`, { data: {} });
  }
});

test('cancelling the question closes its stopped Action and removes the answer form', async ({
  page,
}) => {
  const project = await (
    await page.request.post('/api/projects', {
      data: {
        name: 'Question cancellation',
        repositoryPath: await repo(root, 'interaction-cancel'),
        deploymentMode: 'NONE',
      },
    })
  ).json();
  const action = await (
    await page.request.post(`/api/projects/${project.id}/actions`, {
      data: {
        description: 'BROWSER_ENDED_ANSWER',
        type: 'COMMAND',
        executionMode: 'ISOLATED_WRITE',
        testScope: 'MINIMAL',
      },
    })
  ).json();
  const snapshot = async () =>
    (await page.request.get(`/api/projects/${project.id}/snapshot`)).json();
  await expect
    .poll(
      async () =>
        (await snapshot()).runs.find((r: { role: string }) => r.role === 'DEVELOPER')?.status,
    )
    .toBe('BLOCKED');
  const question = (await snapshot()).tickets.find(
    (ticket: { sourceActionId: string }) => ticket.sourceActionId === action.id,
  );
  await page.goto(`/projects/${project.id}/tickets/${question.id}`);
  await expect(page.getByLabel('Ticket 答复')).toBeVisible();
  await page.getByRole('button', { name: '取消提问及关联任务' }).click();
  await expect(page.getByLabel('Ticket 答复')).toHaveCount(0);
  const after = await snapshot();
  expect(after.actions[0].status).toBe('CANCELLED');
  expect(after.jobs[0]).toMatchObject({ status: 'CANCELLED', activeKey: null });
  expect(after.tickets[0].status).toBe('CANCELLED');
});
