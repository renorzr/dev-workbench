import { test, expect, type Locator } from '@playwright/test';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { repo } from '../helpers.js';
import { git } from '../../apps/server/src/infrastructure/git.js';

let root: string, repositoryPath: string, ticketUrl: string;
test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'workbench-browser-'));
  repositoryPath = await repo(root);
  await mkdir(resolve('artifacts/browser'), { recursive: true });
});
test.afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
test('browser registers project, approves a Ticket, inspects Diff, accepts result and opens runtime settings', async ({
  page,
}) => {
  const failures: string[] = [];
  page.on('pageerror', (e) => failures.push(e.message));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '每个想法，都有下一步。' })).toBeVisible();
  await page.getByRole('button', { name: '注册项目', exact: true }).first().click();
  await page.getByLabel('项目名称').fill('Browser Test');
  await page.getByLabel('仓库绝对路径').fill(repositoryPath);
  await page.getByLabel('部署要求').selectOption('NONE');
  await page.getByRole('button', { name: '注册项目', exact: true }).last().click();
  await expect(page.getByRole('heading', { name: 'Browser Test' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '今天，我们一起做点什么？' })).toBeVisible();
  await expect(page.getByRole('group', { name: '项目任务统计' })).toContainText('正在执行');
  await expect(page.locator('.project-heading')).not.toContainText('Runtime');
  await expect(
    page.getByRole('button', { name: /启动 Runtime|停止 Runtime|重启 Runtime/ }),
  ).toHaveCount(0);
  await page.screenshot({ path: 'artifacts/browser/workspace.png', fullPage: true });
  await page.getByRole('button', { name: '新建 Ticket', exact: true }).click();
  await page.getByLabel('需求标题').fill('Browser feature');
  await page.getByLabel('需求与验收标准').fill('Implement a result file.');
  await page.getByRole('button', { name: '创建 Ticket', exact: true }).click();
  await expect(page.getByRole('button', { name: '批准并执行' })).toBeVisible({ timeout: 10000 });
  ticketUrl = page.url();
  await expect(page.locator('.issue-comment-monitor')).toContainText('方案回复 · v1');
  await page.getByLabel('Ticket 修改意见').fill('请补充空输入校验，并说明兼容性。');
  await page.getByRole('button', { name: '提交修改意见', exact: true }).click();
  await expect(page.locator('.issue-comment-monitor').last()).toContainText('方案回复 · v2');
  await page.getByLabel('Ticket 修改意见').fill('验收时还需检查键盘操作。');
  await page.getByRole('button', { name: '预览', exact: true }).click();
  await expect(page.locator('.issue-comment-preview')).toContainText('验收时还需检查键盘操作。');
  await page.getByRole('button', { name: '发表评论', exact: true }).click();
  await expect(page.locator('.issue-comment-user').last()).toContainText(
    '验收时还需检查键盘操作。',
  );
  await page.reload();
  await expect(page.locator('.issue-comment-user')).toHaveCount(3);
  await expect(page.locator('.issue-comment-user').nth(1)).toContainText(
    '请补充空输入校验，并说明兼容性。',
  );
  await expect(page.locator('.issue-comment-monitor')).toHaveCount(2);
  const ticketId = new URL(page.url()).pathname.split('/').at(-1)!;
  const ticket = await (await page.request.get(`/api/tickets/${ticketId}`)).json();
  expect(ticket.executionAuthorization).toBe('REQUIRES_APPROVAL');
  expect(ticket.status).toBe('AWAITING_APPROVAL');
  await page.getByRole('button', { name: '批准并执行' }).click();
  await expect(page.getByRole('button', { name: '验收完成' })).toBeVisible({ timeout: 10000 });
  await expect(page.locator('.issue-comment-developer')).toContainText('已执行：测试通过');
  await expect(page.locator('.issue-comment-developer')).toContainText('PASSED');
  await page.screenshot({ path: 'artifacts/browser/ticket-discussion.png', fullPage: true });
  await page.getByRole('button', { name: 'Git Diff', exact: true }).click();
  await expect(page.locator('.diff-code')).toContainText('+implemented');
  await page.screenshot({ path: 'artifacts/browser/ticket-diff.png', fullPage: true });
  await page.getByRole('button', { name: '执行与测试' }).click();
  await expect(page.getByText('已执行：测试通过')).toBeVisible();
  const history = await (await page.request.get(`/api/tickets/${ticketId}/runs`)).json();
  const chronological = [...history].sort(
    (a, b) => a.startedAt - b.startedAt || a.createdAt - b.createdAt,
  );
  await expect(page.locator('.run-heading code')).toHaveText(
    chronological.map((run) => run.id.slice(0, 8).toUpperCase()),
  );
  const developer = page.locator('.run-card').filter({ hasText: 'DEVELOPER' });
  const commandSummary = developer.getByRole('button', { name: '已执行1条命令', exact: true });
  await expect(commandSummary).toHaveAttribute('aria-expanded', 'false');
  await expect(developer.locator('.execution-command')).toHaveCount(0);
  await commandSummary.click();
  await expect(commandSummary).toHaveAttribute('aria-expanded', 'true');
  await expect(developer.locator('.execution-output')).toBeVisible();
  await expect(developer.getByRole('button', { name: '展开输出', exact: true })).toHaveCount(0);
  expect(
    await developer.evaluate((card) =>
      Boolean(
        card
          .querySelector('.execution-details')!
          .compareDocumentPosition(card.querySelector('.test-results')!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ),
  ).toBe(true);
  await expect(developer.locator('.execution-output')).toContainText('test output');
  await page.getByRole('button', { name: '验收完成' }).click();
  await expect(page.locator('.detail-heading').getByText('已完成')).toBeVisible();
  const acceptance = page.getByRole('region', { name: '验收与 Git 提交' });
  await expect(acceptance).toContainText('验收分支');
  await expect(acceptance).toContainText('默认分支已包含此提交');
  await page.getByRole('button', { name: '项目设置', exact: true }).click();
  await expect(page.getByLabel('执行环境')).toBeVisible();
  expect(failures).toEqual([]);
});
test('project heading stacks plain counts and shows only whole attention cards that fit one row', async ({
  page,
}) => {
  const projectId = new URL(ticketUrl).pathname.split('/')[2]!;
  const ticketId = new URL(ticketUrl).pathname.split('/').at(-1)!;
  await page.route(`**/api/projects/${projectId}/snapshot`, async (route) => {
    const response = await route.fetch();
    const value = await response.json();
    const template = value.tickets.find((ticket: { id: string }) => ticket.id === ticketId);
    value.tickets = Array.from({ length: 12 }, (_, index) => ({
      ...template,
      id: index ? `${index.toString().padStart(8, '0')}-header-ticket` : ticketId,
      title: `待处理 ${index + 1}：检查部署配置与测试环境，较长标题应保持在卡片内`,
      status: ['AWAITING_APPROVAL', 'BLOCKED', 'REVIEW'][index % 3],
    }));
    value.jobs = Array.from({ length: 5 }, (_, index) => ({
      ...value.jobs[0],
      id: `header-job-${index}`,
      targetId: value.tickets[index].id,
      status: index < 2 ? 'RUNNING' : 'PENDING',
    }));
    await route.fulfill({ response, json: value });
  });
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`/projects/${projectId}/assistant`);
  const counts = page.getByRole('group', { name: '项目任务统计' });
  await expect(counts.locator('strong')).toHaveText(['2', '3', '12']);
  const cards = page.locator('.project-attention-ticket');
  await expect(cards.first()).toBeVisible();
  const wideCount = await cards.count();
  expect(wideCount).toBeLessThan(12);
  await expect(page.locator('.stat-strip')).toHaveCount(0);
  const inspect = () =>
    page.locator('.project-heading').evaluate((header) => {
      const title = header.querySelector('.project-title')!.getBoundingClientRect();
      const stats = header.querySelector('.project-counts')!;
      const statsRect = stats.getBoundingClientRect();
      const rows = [...stats.children].map((row) => row.getBoundingClientRect());
      const rail = header.querySelector('.project-attention-tickets')!.getBoundingClientRect();
      const buttons = [...header.querySelectorAll('.project-attention-ticket')].map((card) =>
        card.getBoundingClientRect(),
      );
      const style = getComputedStyle(stats);
      return {
        countsNextToTitle: statsRect.left >= title.right - 1,
        countsVertical: rows.every((row, i) => !i || row.top >= rows[i - 1]!.bottom - 1),
        countsPlain:
          style.backgroundColor === 'rgba(0, 0, 0, 0)' && parseFloat(style.borderTopWidth) === 0,
        wholeCards: buttons.every(
          (card) => card.left >= rail.left - 1 && card.right <= rail.right + 1,
        ),
        oneRow: buttons.every((card) => Math.abs(card.top - buttons[0]!.top) < 1),
        noPageOverflow: document.documentElement.scrollWidth <= innerWidth,
      };
    });
  for (const width of [1600, 1280, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(inspect).toEqual({
      countsNextToTitle: true,
      countsVertical: true,
      countsPlain: true,
      wholeCards: true,
      oneRow: true,
      noPageOverflow: true,
    });
    await expect(counts.locator('strong')).toHaveText(['2', '3', '12']);
  }
  await expect(cards).toHaveCount(0);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await expect(cards).toHaveCount(wideCount);
  await cards.first().click();
  await expect(page).toHaveURL(ticketUrl);
  await counts.getByRole('button', { name: '待处理 12', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/tickets$`));
});

test('mobile layout keeps navigation and chat usable without horizontal overflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: /Browser Test/ }).click();
  await expect(page.getByLabel('发送给 Assistant')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: 'artifacts/browser/mobile.png', fullPage: true });
  await page.goto(ticketUrl);
  await expect(page.locator('.issue-comment-monitor')).toHaveCount(2);
  await expect(page.locator('.issue-comment-user').nth(1)).toContainText('请补充空输入校验');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.getByLabel('Ticket 修改意见').fill('手机上也可填写意见');
  await page.screenshot({ path: 'artifacts/browser/ticket-discussion-mobile.png', fullPage: true });
});

async function checkDraftScope(card: Locator) {
  const select = card.getByLabel('回归范围', { exact: true });
  await expect(select).toHaveValue('TARGETED');
  for (const [value, label] of [
    ['NONE', '不回归'],
    ['MINIMAL', '最小回归'],
    ['FULL', '全量回归'],
    ['TARGETED', '影响范围回归'],
  ] as const) {
    await select.selectOption(value);
    await expect(select.locator('option:checked')).toHaveText(label);
    const space = await select.evaluate((el) => {
      const style = getComputedStyle(el);
      return (
        el.clientHeight -
        parseFloat(style.paddingTop) -
        parseFloat(style.paddingBottom) -
        parseFloat(style.fontSize)
      );
    });
    expect(space, 'Selected text must fit inside the closed dropdown').toBeGreaterThanOrEqual(0);
  }
}

for (const authorized of [false, true])
  test(`chat Ticket draft requires a click (${authorized ? 'create and authorize' : 'create only'})`, async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /Browser Test/ }).click();
    const projectId = new URL(page.url()).pathname.split('/')[2]!;
    const before = await (await page.request.get(`/api/projects/${projectId}/tickets`)).json();
    await page
      .getByLabel('发送给 Assistant')
      .fill(`请整理一个 Ticket 草稿，供${authorized ? '授权创建' : '普通创建'}验证。`);
    await page.getByRole('button', { name: '发送消息' }).click();
    const card = page.locator('.ticket-draft-card').last();
    await checkDraftScope(card);
    await expect(card.getByRole('button', { name: '创建 Ticket', exact: true })).toBeEnabled();
    await expect(
      card.getByRole('button', { name: '创建 Ticket 并授权开发', exact: true }),
    ).toBeEnabled();
    expect(
      (await (await page.request.get(`/api/projects/${projectId}/tickets`)).json()).length,
    ).toBe(before.length);
    await page.screenshot({
      path: `artifacts/browser/ticket-draft-${authorized ? 'authorized' : 'default'}.png`,
      fullPage: true,
    });
    await card
      .getByRole('button', {
        name: authorized ? '创建 Ticket 并授权开发' : '创建 Ticket',
        exact: true,
      })
      .click();
    await expect(card.getByRole('button', { name: '查看 Ticket' })).toBeVisible();
    await expect(card.getByRole('button', { name: '创建 Ticket', exact: true })).toHaveCount(0);
    await page.reload();
    const saved = page.locator('.ticket-draft-card').last();
    await expect(saved.getByRole('button', { name: '查看 Ticket' })).toBeVisible();
    const chatUrl = page.url();
    let copiedFromChat = '';
    if (!authorized) {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await saved.getByRole('button', { name: /^复制 T-[0-9A-F]{8}$/ }).click();
      await expect(saved.getByRole('status')).toHaveText(/^已复制 T-[0-9A-F]{8}$/);
      copiedFromChat = await page.evaluate(() => navigator.clipboard.readText());
      await expect(page).toHaveURL(chatUrl);
    }
    await saved.getByRole('button', { name: '查看 Ticket' }).click();
    if (authorized)
      await expect(page.getByRole('button', { name: '验收完成' })).toBeVisible({ timeout: 10000 });
    else {
      await expect(page.getByRole('button', { name: '批准并执行' })).toBeVisible({
        timeout: 10000,
      });
      const detailUrl = page.url();
      const ticketId = new URL(detailUrl).pathname.split('/').at(-1)!;
      const number = `T-${ticketId.slice(0, 8).toUpperCase()}`;
      expect(copiedFromChat).toBe(number);
      await page.evaluate(() => navigator.clipboard.writeText(''));
      await page
        .locator('.issue-number')
        .getByRole('button', { name: `复制 ${number}` })
        .click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(number);

      await page.goto(`/projects/${projectId}/tickets`);
      const listUrl = page.url();
      const row = page.locator('.ticket-row').filter({ hasText: number });
      await page.evaluate(() => navigator.clipboard.writeText(''));
      await row.getByRole('button', { name: `复制 ${number}` }).click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(number);
      await expect(page).toHaveURL(listUrl);
      await row.getByRole('button', { name: new RegExp(`^打开 ${number} `) }).click();
      await expect(page).toHaveURL(detailUrl);
    }
  });

test('execution logs update in place, recover from a failed fetch and retain history independently of the project snapshot', async ({
  page,
}) => {
  test.setTimeout(45000);
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  await page.goto(ticketUrl);
  await page.route('**/api/projects/*/snapshot', async (route) => {
    const response = await route.fetch();
    const value = await response.json();
    await route.fulfill({ response, json: { ...value, runs: [], events: [] } });
  });
  await page.getByRole('button', { name: '执行与测试', exact: true }).click();
  await expect(page.locator('.run-card').filter({ hasText: 'DEVELOPER' })).toBeVisible();
  await page.getByRole('button', { name: '时间线', exact: true }).click();
  await expect(page.locator('.execution-timeline')).toContainText('创建 Ticket');
  await expect(page.locator('.execution-timeline')).toContainText('用户已验收完成');
  await page.screenshot({ path: 'artifacts/browser/ticket-complete-timeline.png', fullPage: true });
  await page.getByRole('button', { name: '新建 Ticket', exact: true }).click();
  await page.getByLabel('需求标题').fill('Live execution logs');
  await page.getByLabel('需求与验收标准').fill('BROWSER_STREAM_LOG');
  await page.getByRole('button', { name: '创建 Ticket', exact: true }).click();
  await page.getByRole('button', { name: '批准并执行', exact: true }).click();
  await page.getByRole('button', { name: '执行与测试', exact: true }).click();
  const developer = page.locator('.run-card').filter({ hasText: 'DEVELOPER' });
  const command = developer
    .locator('.execution-activity')
    .filter({ hasText: 'node --test browser-stream.test.js' });
  await expect(command).toContainText('starting browser stream');
  await expect(developer.locator('.execution-activity.execution-message')).toHaveCount(2);
  await expect(developer.locator('.execution-activity.execution-message').first()).toContainText(
    'Preparation complete.',
  );
  await expect(developer.locator('.execution-activity.execution-message').last()).toContainText(
    'Continue with live verification.',
  );
  await expect(developer.locator(':scope > .markdown')).toHaveCount(0);
  await expect(developer.locator('.run-report-status')).toContainText('等待最终报告');
  const cards = developer.locator('.execution-command-card');
  const historyCard = cards.first();
  await expect(cards).toHaveCount(2);
  const historySummary = historyCard.getByRole('button', { name: '已执行2条命令', exact: true });
  await expect(historySummary).toHaveAttribute('aria-expanded', 'false');
  await expect(historyCard.locator('.execution-activity')).toHaveCount(0);
  await historySummary.click();
  await expect(historyCard.locator('.execution-activity')).toHaveCount(2);
  await expect(historyCard).toContainText('prepare first');
  await historySummary.click();
  await expect(historyCard.locator('.execution-activity')).toHaveCount(0);
  const liveCard = cards.last();
  const liveRegion = liveCard.getByRole('region', { name: '正在执行的命令与输出' });
  await expect(
    liveCard.getByRole('button', { name: '已执行1条命令', exact: true }),
  ).toHaveAttribute('aria-expanded', 'false');
  await expect(command.locator('.execution-output')).toBeVisible();
  await expect(developer.getByRole('button', { name: /^(展开|收起)(命令|输出)$/ })).toHaveCount(0);
  const scrollState = () =>
    liveRegion.evaluate((element) => ({
      height: element.getBoundingClientRect().height,
      overflow: getComputedStyle(element).overflowY,
      scrollable: element.scrollHeight > element.clientHeight,
      atBottom: Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop) <= 2,
      noHorizontalOverflow: element.scrollWidth <= element.clientWidth,
    }));
  await expect.poll(scrollState).toMatchObject({
    height: 240,
    overflow: 'auto',
    scrollable: true,
    atBottom: true,
    noHorizontalOverflow: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(scrollState)
    .toMatchObject({ height: 240, atBottom: true, noHorizontalOverflow: true });
  expect(
    await command.locator('.execution-command').evaluate((element) => ({
      whiteSpace: getComputedStyle(element).whiteSpace,
      wrap: getComputedStyle(element).overflowWrap,
    })),
  ).toEqual({ whiteSpace: 'pre-wrap', wrap: 'anywhere' });
  await liveRegion.evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect(command).toContainText('live output without reopening');
  await expect.poll(scrollState).toMatchObject({ height: 240, atBottom: true });
  await liveCard.screenshot({ path: 'artifacts/browser/command-card-live-mobile.png' });
  // Opening command history does not hide or duplicate the running command.
  await liveCard.getByRole('button', { name: '已执行1条命令', exact: true }).click();
  await expect(liveRegion.locator('code.execution-command')).toHaveCount(1);
  const fileChanges = developer.locator('.execution-files');
  await expect(fileChanges).toContainText('src/browser-stream.ts');
  await expect(fileChanges.locator('.execution-diff-addition')).toHaveText([
    '+new value\n',
    'new file content',
  ]);
  await expect(fileChanges.locator('.execution-diff-deletion')).toHaveText([
    '-old value\n',
    'deleted file content',
  ]);
  const colors = await fileChanges.evaluate((element) => ({
    addition: getComputedStyle(element.querySelector('.execution-diff-addition')!).color,
    deletion: getComputedStyle(element.querySelector('.execution-diff-deletion')!).color,
    normal: getComputedStyle(element.querySelector('.execution-output')!).color,
  }));
  expect(colors.addition).not.toBe(colors.deletion);
  expect(colors.addition).not.toBe(colors.normal);
  expect(colors.deletion).not.toBe(colors.normal);
  let failOnce = true;
  await page.route('**/api/runs/*/logs?*', async (route) => {
    if (failOnce) {
      failOnce = false;
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'controlled disconnect' } }),
      });
    } else await route.continue();
  });
  await expect(developer.getByRole('alert')).toContainText('controlled disconnect');
  await expect(command).toContainText('starting browser stream');
  await expect(command).toContainText('finished stream', { timeout: 10000 });
  await expect(command).toContainText('退出码 0');
  await expect(developer.locator('.run-summary')).toHaveText('已执行：测试通过');
  await expect(developer.locator('.run-summary')).not.toContainText('Preparation complete.');
  await expect(developer.locator('.run-report-status')).toHaveCount(0);
  await expect(liveCard.getByRole('region', { name: '正在执行的命令与输出' })).toHaveCount(0);
  await expect(liveCard.locator('.execution-command-history')).toBeVisible();
  await expect(
    developer.locator('.execution-command-card').last().locator('.execution-activity'),
  ).toHaveCount(2);
  await expect(developer.getByRole('alert')).toHaveCount(0);
  await liveCard.getByRole('button', { name: '已执行2条命令', exact: true }).click();
  await expect(liveCard.locator('.execution-activity')).toHaveCount(0);
  await liveCard.getByRole('button', { name: '已执行2条命令', exact: true }).click();
  const output = await command.locator('.execution-output').textContent();
  expect(output?.match(/starting browser stream/g)).toHaveLength(1);
  const details = developer.locator('.execution-details');
  await details.locator(':scope > summary').click();
  await details.locator(':scope > summary').click();
  await expect(
    liveCard.getByRole('button', { name: '已执行2条命令', exact: true }),
  ).toHaveAttribute('aria-expanded', 'false');
  await liveCard.getByRole('button', { name: '已执行2条命令', exact: true }).click();
  await expect(command).toContainText('finished stream');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: 'artifacts/browser/ticket-execution-logs.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({
    path: 'artifacts/browser/ticket-execution-logs-mobile.png',
    fullPage: true,
  });
  expect(failures).toEqual([]);
});

for (const ended of [false, true])
  test(`user answers resume ${ended ? 'ended' : 'live'} Turns and persist across discussion, execution and timeline`, async ({
    page,
  }) => {
    const project = await (
      await page.request.post('/api/projects', {
        data: {
          name: `Answers ${ended ? 'ended' : 'live'}`,
          repositoryPath: await repo(root, `answers-${ended}`),
          deploymentMode: 'NONE',
        },
      })
    ).json();
    const ticket = await (
      await page.request.post(`/api/projects/${project.id}/tickets`, {
        data: {
          title: 'Answer then resume',
          description: ended ? 'BROWSER_ENDED_ANSWER' : 'BROWSER_LIVE_ANSWER',
          executionAuthorization: 'AUTHORIZED',
        },
      })
    ).json();
    await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
    await expect(page.getByLabel('Ticket 答复')).toBeVisible();
    const waiting = await (await page.request.get(`/api/tickets/${ticket.id}`)).json();
    const question = waiting.pendingQuestion;
    if (ended)
      await expect
        .poll(async () => {
          const history = await (await page.request.get(`/api/tickets/${ticket.id}/runs`)).json();
          return history.find((r: { id: string }) => r.id === question.runId)?.status;
        })
        .toBe('BLOCKED');
    const answer = '使用 Codex 原生搜索服务';
    await page.getByLabel('Ticket 答复').fill(answer);
    await page.getByRole('button', { name: '提交答复', exact: true }).click();
    await expect(page.getByLabel('Ticket 答复')).toHaveCount(0);
    const comment = page.locator('.issue-comment-user').filter({ hasText: answer });
    await expect(comment).toHaveCount(1);
    await expect(comment).toContainText('用户答复');
    await expect(page.getByRole('button', { name: '验收完成', exact: true })).toBeVisible({
      timeout: 10000,
    });
    const history = await (await page.request.get(`/api/tickets/${ticket.id}/runs`)).json();
    const developers = history.filter((r: { role: string }) => r.role === 'DEVELOPER');
    expect(developers).toHaveLength(ended ? 2 : 1);
    expect(new Set(developers.map((r: { threadId: string }) => r.threadId)).size).toBe(1);
    const duplicate = await (
      await page.request.post(`/api/tickets/${ticket.id}/respond`, {
        data: { questionId: question.id, answer: 'duplicate answer' },
      })
    ).json();
    expect(duplicate.alreadyAnswered).toBe(true);
    await page.getByRole('button', { name: '执行与测试', exact: true }).click();
    const original = page.locator('.run-card').filter({
      has: page
        .locator('.run-heading code')
        .filter({ hasText: question.runId.slice(0, 8).toUpperCase() }),
    });
    const activity = original.locator('.execution-details');
    if (!(await activity.getAttribute('open').then((value) => value !== null)))
      await activity.locator(':scope > summary').click();
    await expect(original.locator('.execution-answer')).toContainText(answer);
    await expect(original.locator('.execution-answer')).toContainText('使用哪个搜索服务？');
    await page.getByRole('button', { name: '时间线', exact: true }).click();
    await expect(page.locator('.timeline-answer')).toHaveCount(1);
    await expect(page.locator('.timeline-answer')).toContainText(answer);
    await page.reload();
    await expect(page.locator('.issue-comment-user').filter({ hasText: answer })).toHaveCount(1);
  });

test('an early blocked report continues diagnosis and displays the retained attempts, evidence and timeline', async ({
  page,
}) => {
  await page.goto(ticketUrl);
  await page.getByRole('button', { name: '新建 Ticket', exact: true }).click();
  await page.getByLabel('需求标题').fill('继续诊断加载超时');
  await page.getByLabel('需求与验收标准').fill('REPORT_BLOCKED_ONCE');
  await page.getByRole('button', { name: '创建 Ticket', exact: true }).click();
  await page.getByRole('button', { name: '批准并执行', exact: true }).click();
  await expect(page.getByRole('button', { name: '验收完成', exact: true })).toBeVisible({
    timeout: 10000,
  });
  await expect(page.locator('.issue-comment-developer')).toHaveCount(2);
  await expect(
    page.locator('.issue-comment-developer').filter({ hasText: '已转入诊断' }),
  ).toContainText('没有待用户答复的问题');
  await page.getByRole('button', { name: '执行与测试', exact: true }).click();
  await expect(page.locator('.run-card').filter({ hasText: 'DEVELOPER' })).toHaveCount(2);
  const complete = page
    .locator('.run-card')
    .filter({ hasText: 'DEVELOPER' })
    .filter({ hasText: '已根据上一轮超时记录' });
  await complete.locator('.run-diagnostics > summary').click();
  await expect(complete.locator('.run-diagnostics')).toContainText('复测通过');
  await page.screenshot({ path: 'artifacts/browser/diagnostic-continuation.png', fullPage: true });
  await page.getByRole('button', { name: '时间线', exact: true }).click();
  await expect(page.locator('.execution-timeline')).toContainText('继续诊断技术故障');
  const id = new URL(page.url()).pathname.split('/').at(-1)!;
  const runs = await (await page.request.get(`/api/tickets/${id}/runs`)).json();
  const developer = runs.filter((r: { role: string }) => r.role === 'DEVELOPER');
  expect(new Set(developer.map((r: { jobId: string }) => r.jobId)).size).toBe(1);
  expect(new Set(developer.map((r: { threadId: string }) => r.threadId)).size).toBe(1);
});

for (const [timezoneId, expectedDateTime, expectedClock] of [
  ['Asia/Shanghai', '2027/01/01 07:45:30', '07:45:30'],
  ['America/Los_Angeles', '2026/12/31 15:45:30', '15:45:30'],
  ['Asia/Kathmandu', '2027/01/01 05:30:30', '05:30:30'],
])
  test(`dates and execution times use the browser timezone (${timezoneId})`, async ({
    browser,
  }) => {
    const context = await browser.newContext({ timezoneId });
    try {
      const page = await context.newPage();
      const timestamp = Date.parse('2026-12-31T23:45:30Z');
      const id = new URL(ticketUrl).pathname.split('/').at(-1)!;
      await page.route('**/api/**', async (route) => {
        const response = await route.fetch();
        const value = await response.json();
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith('/snapshot'))
          value.tickets = value.tickets.map((ticket: { id: string; createdAt: number }) =>
            ticket.id === id ? { ...ticket, createdAt: timestamp } : ticket,
          );
        else if (path === `/api/tickets/${id}/discussion` || path === `/api/tickets/${id}/timeline`)
          for (const entry of value) entry.createdAt = timestamp;
        else if (path === `/api/tickets/${id}/runs`)
          for (const run of value) {
            run.startedAt = timestamp;
            run.finishedAt = timestamp + 5000;
          }
        else if (/\/api\/runs\/[^/]+\/logs$/.test(path))
          for (const event of value.events) event.createdAt = timestamp;
        await route.fulfill({ response, json: value });
      });
      await page.goto(ticketUrl);
      const browserZone = await page.evaluate(
        () => Intl.DateTimeFormat().resolvedOptions().timeZone,
      );
      await expect(page.locator('.browser-time-zone')).toContainText(browserZone);
      const commentTime = page.locator('.issue-comment-user').first().locator('time');
      await expect(commentTime).toHaveText(expectedDateTime!);
      await expect(commentTime).toHaveAttribute('datetime', '2026-12-31T23:45:30.000Z');
      await page.getByRole('button', { name: '执行与测试', exact: true }).click();
      await expect(page.locator('.run-metadata').first()).toContainText(expectedDateTime!);
      await expect(page.locator('.execution-activity header time').first()).toHaveText(
        expectedClock!,
      );
      await page.getByRole('button', { name: '时间线', exact: true }).click();
      await expect(page.locator('.execution-timeline small').first()).toHaveText(expectedDateTime!);
    } finally {
      await context.close();
    }
  });

test('a slow chat shows elapsed waiting, can be stopped and accepts a follow-up', async ({
  page,
}) => {
  const repositoryPath = await repo(root, 'chat-stop');
  const created = await page.request.post('/api/projects', {
    data: { name: 'Chat stop test', repositoryPath },
  });
  const project = await created.json();
  await page.clock.install();
  await page.goto(`/projects/${project.id}`);
  await page.getByLabel('发送给 Assistant').fill('WAIT_ONCE');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByText(/等待模型回复/)).toBeVisible();
  await page.clock.fastForward(61000);
  await expect(
    page.getByText('尚未收到模型回复，等待时间较长。可以继续等待，或停止回复后重新发送。'),
  ).toBeVisible();
  await page.getByRole('button', { name: '停止回复', exact: true }).click();
  await expect(page.getByText(/回复已停止，可以继续发送消息/)).toBeVisible();
  await page.getByLabel('发送给 Assistant').fill('hello after stop');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeVisible();
});

test('sending clears the draft immediately and model waiting is independent of a stalled project refresh', async ({
  page,
}) => {
  const dir = await repo(root, 'chat-receipt');
  const project = await (
    await page.request.post('/api/projects', {
      data: { name: 'Chat receipt', repositoryPath: dir, deploymentMode: 'NONE' },
    })
  ).json();
  await page.goto(`/projects/${project.id}`);
  const input = page.getByLabel('发送给 Assistant');
  await expect(input).toBeVisible();
  let releasePost!: () => void;
  let releaseProjects!: () => void;
  const postGate = new Promise<void>((resolve) => {
    releasePost = resolve;
  });
  const projectsGate = new Promise<void>((resolve) => {
    releaseProjects = resolve;
  });
  await page.route('**/api/conversations/*/messages', async (route) => {
    if (route.request().method() === 'POST') await postGate;
    await route.continue();
  });
  await page.route('**/api/projects', async (route) => {
    await projectsGate;
    await route.continue();
  });
  try {
    await input.fill('WAIT_ONCE');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(input).toHaveValue('');
    await expect(page.locator('.message.user')).toContainText('WAIT_ONCE');
    await expect(page.getByText('正在发送…', { exact: true })).toBeVisible();
    await input.fill('next draft kept while waiting');
    releasePost();
    await expect(page.getByText(/等待模型回复/)).toBeVisible();
    await expect(page.getByRole('button', { name: '停止回复', exact: true })).toBeEnabled();
    await expect(input).toHaveValue('next draft kept while waiting');
    await expect(page.getByText('正在发送…', { exact: true })).toHaveCount(0);
  } finally {
    releasePost();
    releaseProjects();
  }
  await page.getByRole('button', { name: '停止回复', exact: true }).click();
  await expect(page.getByText(/回复已停止，可以继续发送消息/)).toBeVisible();
});

test('a failed send keeps the original message and retry preserves a newer draft without duplicating it', async ({
  page,
}) => {
  const dir = await repo(root, 'chat-send-retry');
  const project = await (
    await page.request.post('/api/projects', {
      data: { name: 'Chat retry', repositoryPath: dir, deploymentMode: 'NONE' },
    })
  ).json();
  await page.goto(`/projects/${project.id}`);
  const input = page.getByLabel('发送给 Assistant');
  await expect(input).toBeVisible();
  const ids: string[] = [];
  let fail = true;
  await page.route('**/api/conversations/*/messages', async (route) => {
    if (route.request().method() === 'POST') {
      ids.push(route.request().postDataJSON().clientMessageId);
      if (fail) {
        fail = false;
        await route.abort('failed');
        return;
      }
    }
    await route.continue();
  });
  await input.fill('original message to retry');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(input).toHaveValue('');
  await expect(page.getByRole('button', { name: '重试发送', exact: true })).toBeVisible();
  await expect(page.locator('.message.user')).toContainText('original message to retry');
  await input.fill('new unsent draft');
  await page.getByRole('button', { name: '重试发送', exact: true }).click();
  await expect(page.getByRole('button', { name: '重试发送', exact: true })).toHaveCount(0);
  await expect(input).toHaveValue('new unsent draft');
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]);
  const conversationId = await page.getByLabel('选择对话').inputValue();
  const messages = await (
    await page.request.get(`/api/conversations/${conversationId}/messages`)
  ).json();
  expect(messages.filter((message: { role: string }) => message.role === 'user')).toHaveLength(1);
  await expect(page.locator('.message.user')).toHaveCount(1);
});

test('slow messages/projects/snapshot polling stays single-flight and cancels the old conversation on navigation', async ({
  page,
}) => {
  const dir = await repo(root, 'chat-slow-poll');
  const project = await (
    await page.request.post('/api/projects', {
      data: { name: 'Chat slow polling', repositoryPath: dir, deploymentMode: 'NONE' },
    })
  ).json();
  await page.clock.install();
  const pending = { messages: 0, projects: 0, snapshot: 0 };
  let ready = false;
  let phase: 'snapshot' | 'projects' = 'snapshot';
  const releases: Record<string, () => void> = {};
  const gates = Object.fromEntries(
    Object.keys(pending).map((kind) => [
      kind,
      new Promise<void>((resolve) => {
        releases[kind] = resolve;
      }),
    ]),
  );
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const kind = path.endsWith('/messages')
      ? 'messages'
      : path.endsWith('/snapshot')
        ? 'snapshot'
        : path === '/api/projects'
          ? 'projects'
          : null;
    if (
      route.request().method() === 'GET' &&
      kind &&
      (kind === 'messages' || (ready && kind === phase))
    ) {
      pending[kind]++;
      await gates[kind];
    }
    await route.continue().catch(() => {});
  });
  try {
    await page.goto(`/projects/${project.id}`);
    await expect(page.getByLabel('发送给 Assistant')).toBeVisible();
    await expect.poll(() => pending.messages).toBe(1);
    ready = true;
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.clock.fastForward(1100);
    await expect.poll(() => pending.snapshot).toBe(1);
    for (let n = 0; n < 5; n++)
      await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.clock.fastForward(5000);
    expect(pending.messages).toBe(1);
    expect(pending.snapshot).toBe(1);
    phase = 'projects';
    const snapshotReturned = page.waitForResponse((response) =>
      response.url().endsWith('/snapshot'),
    );
    releases.snapshot();
    await snapshotReturned;
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await expect.poll(() => pending.projects).toBe(1);
    for (let n = 0; n < 5; n++)
      await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.clock.fastForward(5000);
    expect(pending.projects).toBe(1);
    expect(pending.messages).toBe(1);
    const cancelled = page.waitForEvent('requestfailed', {
      predicate: (request) => new URL(request.url()).pathname.endsWith('/messages'),
    });
    await page.evaluate((projectId) => {
      history.pushState({}, '', `/projects/${projectId}/tickets`);
      dispatchEvent(new PopStateEvent('popstate'));
    }, project.id);
    await expect(page.getByRole('heading', { name: '研发 Tickets' })).toBeVisible();
    await cancelled;
  } finally {
    for (const release of Object.values(releases)) release();
  }
  await page.clock.resume();
});

test('a Ticket becomes reviewable after real local deployment and can redeploy existing output', async ({
  page,
}) => {
  const repositoryPath = await repo(root, 'deployment-browser');
  const site = join(root, 'deployment-site');
  await mkdir(site);
  const server = createServer(async (request, response) => {
    try {
      response.end(await readFile(join(site, request.url === '/' ? 'index.html' : request.url!)));
    } catch {
      response.statusCode = 404;
      response.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await mkdir(join(repositoryPath, '.workbench'));
    const script = `import{copyFile,writeFile,readFile}from'node:fs/promises';
const a=process.env.WORKBENCH_ARTIFACT_DIR;
if(process.argv[2]==='build'){await new Promise(r=>setTimeout(r,3000));await writeFile(a+'/index.html',await readFile('result.txt'));console.log('BROWSER_DEPLOY_BUILD');}
if(process.argv[2]==='publish'){await copyFile(a+'/index.html',${JSON.stringify(join(site, 'index.html'))});await copyFile(process.env.WORKBENCH_DEPLOYMENT_MANIFEST,${JSON.stringify(join(site, '.workbench-deployment.json'))});}
`;
    await writeFile(join(repositoryPath, '.workbench/site.mjs'), script);
    await writeFile(
      join(repositoryPath, '.workbench/deploy.json'),
      JSON.stringify({
        version: 1,
        url,
        scripts: ['site.mjs'],
        build: 'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/site.mjs" build',
        deploy: 'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/site.mjs" publish',
        verify: 'node -e "console.log(\'application verified\')"',
      }),
    );
    await git(repositoryPath, ['add', '.workbench']);
    await git(repositoryPath, ['commit', '-m', 'Version browser deployment recipe']);
    const project = await (
      await page.request.post('/api/projects', {
        data: { name: 'Deployment browser', repositoryPath },
      })
    ).json();
    const ticket = await (
      await page.request.post(`/api/projects/${project.id}/tickets`, {
        data: {
          title: 'Deploy browser feature',
          description: 'Implement and deploy',
          executionAuthorization: 'AUTHORIZED',
        },
      })
    ).json();
    await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
    const deploymentPanel = page.getByRole('region', { name: '本地部署' });
    await expect(
      deploymentPanel.getByRole('status').getByText('构建中', { exact: true }),
    ).toBeVisible();
    const premature = await page.request.patch(`/api/tickets/${ticket.id}`, {
      data: { status: 'DONE' },
    });
    expect(premature.status()).not.toBe(200);
    await expect(page.getByRole('link', { name: '打开验收页面' })).toHaveAttribute(
      'href',
      new RegExp(url + '/\\?workbenchDeployment='),
      {
        timeout: 15000,
      },
    );
    await expect(page.getByRole('button', { name: '验收完成', exact: true })).toBeEnabled();
    const before = await (await page.request.get(`/api/tickets/${ticket.id}/deployments`)).json();
    expect(before[0].status).toBe('READY');
    // The current version has no switch button; Assistant/API can still redeploy its source.
    const redeploy = await page.request.post(`/api/tickets/${ticket.id}/deploy`, { data: {} });
    expect(redeploy.ok()).toBe(true);
    await expect
      .poll(
        async () =>
          (await (await page.request.get(`/api/tickets/${ticket.id}/deployments`)).json()).filter(
            (d: { status: string }) => d.status === 'READY',
          ).length,
      )
      .toBe(2);
    await page.getByRole('button', { name: '执行与测试', exact: true }).click();
    await expect(page.locator('.run-card').filter({ hasText: '程序执行本地部署' })).toHaveCount(1);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('GFM renders in chat, Ticket discussion and execution replies without mobile overflow', async ({
  page,
}) => {
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const markdown = [
    '## Markdown 支持',
    '',
    '| 功能 | 状态 | 备注 | 验证方式 |',
    '| :--- | :---: | ---: | --- |',
    '| 表格 | **已支持** | 对齐生效 | 浏览器实际检查表格元素与内容 |',
    '| 任务列表 | 可用 | `inline code` | 桌面与手机都可阅读 |',
    '',
    '- [x] 已完成',
    '- [ ] 待处理',
    '',
    '~~旧方案~~ https://example.com',
    '',
    '```text',
    '| fenced | code |',
    '| --- | --- |',
    '```',
    '',
    '<img src=x onerror="alert(1)">',
    '[危险链接](javascript:alert%281%29)',
  ].join('\n');
  const projectResponse = await page.request.post('/api/projects', {
    data: {
      name: 'Markdown test',
      repositoryPath: await repo(root, 'markdown'),
      deploymentMode: 'NONE',
    },
  });
  expect(projectResponse.ok()).toBe(true);
  const project = await projectResponse.json();
  await page.route('**/api/conversations/*/messages?*', async (route) => {
    await route.fulfill({
      json: {
        hasMore: false,
        messages: [
          {
            id: 'markdown-message',
            conversationId: new URL(route.request().url()).pathname.split('/')[3],
            role: 'assistant',
            content: markdown,
            status: 'COMPLETED',
            createdAt: Date.now(),
          },
        ],
      },
    });
  });
  await page.goto(`/projects/${project.id}`);
  const reply = page.locator('.message.assistant .markdown');
  await expect(reply.getByRole('table')).toHaveCount(1);
  await expect(reply.getByRole('columnheader')).toHaveText(['功能', '状态', '备注', '验证方式']);
  await expect(reply.getByRole('cell', { name: '已支持', exact: true })).toBeVisible();
  await expect(reply.getByRole('cell', { name: '对齐生效' })).toHaveCSS('text-align', 'right');
  await expect(reply.getByRole('checkbox').first()).toBeChecked();
  await expect(reply.getByRole('checkbox').first()).toBeDisabled();
  await expect(reply.getByRole('checkbox').last()).not.toBeChecked();
  await expect(reply.locator('del')).toHaveText('旧方案');
  await expect(reply.getByRole('link', { name: 'https://example.com' })).toHaveAttribute(
    'href',
    'https://example.com',
  );
  await expect(reply.locator('pre code')).toContainText('| fenced | code |');
  await expect(reply.locator('img, script, a[href^="javascript:"]')).toHaveCount(0);
  await page.screenshot({ path: 'artifacts/browser/markdown-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const scroller = reply.getByRole('region', { name: 'Markdown 表格' });
  expect(await scroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  await scroller.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => scroller.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  await page.screenshot({ path: 'artifacts/browser/markdown-mobile.png', fullPage: true });

  const ticketResponse = await page.request.post(`/api/projects/${project.id}/tickets`, {
    data: {
      title: 'Markdown discussion',
      description: markdown,
      executionAuthorization: 'AUTHORIZED',
    },
  });
  expect(ticketResponse.ok()).toBe(true);
  const ticket = await ticketResponse.json();
  await page.route('**/api/runs/*/logs?*', async (route) => {
    const response = await route.fetch();
    const value = await response.json();
    value.events.push({
      id: 'markdown-execution-message',
      type: 'item/completed',
      createdAt: Date.now(),
      payload: { item: { id: 'markdown-reply', type: 'agentMessage', text: markdown } },
    });
    await route.fulfill({ response, json: value });
  });
  await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
  await expect(page.locator('.issue-comment-user').getByRole('table')).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page.getByRole('button', { name: '验收完成', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '执行与测试', exact: true }).click();
  await expect(page.locator('.execution-message').getByRole('table').first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(failures).toEqual([]);
});

for (const authorized of [false, true])
  test(`batch Ticket drafts require one explicit click and preserve dependencies (${authorized ? 'authorized' : 'analysis only'})`, async ({
    page,
  }) => {
    const project = await (
      await page.request.post('/api/projects', {
        data: {
          name: `Batch ${authorized}`,
          repositoryPath: await repo(root, `batch-${authorized}`),
          deploymentMode: 'NONE',
        },
      })
    ).json();
    await page.goto(`/projects/${project.id}`);
    await page
      .getByLabel('发送给 Assistant')
      .fill('BROWSER_BATCH: 拆分成接口、界面和验证三个 Ticket。');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    const card = page.getByRole('region', { name: 'Ticket 草稿组' });
    await checkDraftScope(card);
    await expect(card.getByRole('button', { name: '创建全部 Ticket', exact: true })).toBeEnabled();
    await expect(card).toContainText('依赖：Batch API、Batch UI');
    expect(
      (await (await page.request.get(`/api/projects/${project.id}/tickets`)).json()).length,
    ).toBe(0);
    const before = await (await page.request.get(`/api/projects/${project.id}/snapshot`)).json();
    await page.screenshot({
      path: `artifacts/browser/ticket-batch-${authorized}.png`,
      fullPage: true,
    });
    await card
      .getByRole('button', {
        name: authorized ? '创建全部 Ticket 并授权开发' : '创建全部 Ticket',
        exact: true,
      })
      .click();
    await expect(card.getByRole('button', { name: /查看 Ticket/ })).toHaveCount(3);
    const after = await (await page.request.get(`/api/projects/${project.id}/snapshot`)).json();
    expect(after.runs.filter((r: { role: string }) => r.role === 'ASSISTANT').length).toBe(
      before.runs.filter((r: { role: string }) => r.role === 'ASSISTANT').length,
    );
    const list = after.tickets as { id: string; title: string; status: string }[];
    const a = list.find((t) => t.title === 'Batch API')!;
    const b = list.find((t) => t.title === 'Batch UI')!;
    const c = list.find((t) => t.title === 'Batch tests')!;
    await page.reload();
    await expect(
      page
        .getByRole('region', { name: 'Ticket 草稿组' })
        .getByRole('button', { name: /查看 Ticket/ }),
    ).toHaveCount(3);
    if (authorized) {
      await expect
        .poll(async () => (await (await page.request.get(`/api/tickets/${c.id}`)).json()).status)
        .toBe('REVIEW');
    } else {
      await expect
        .poll(async () => (await (await page.request.get(`/api/tickets/${b.id}`)).json()).status)
        .toBe('AWAITING_APPROVAL');
      await page.goto(`/projects/${project.id}/tickets/${b.id}`);
      await page.getByRole('button', { name: '批准并执行', exact: true }).click();
      await expect(page.getByRole('region', { name: 'Ticket 依赖' })).toContainText('等待上游成果');
      await page.goto(`/projects/${project.id}/tickets/${a.id}`);
      await page.getByRole('button', { name: '批准并执行', exact: true }).click();
      await expect
        .poll(async () => (await (await page.request.get(`/api/tickets/${b.id}`)).json()).status)
        .toBe('REVIEW');
      expect(
        (await (await page.request.get(`/api/tickets/${c.id}`)).json()).executionAuthorization,
      ).toBe('REQUIRES_APPROVAL');
    }
    await page.goto(`/projects/${project.id}/tickets/${b.id}`);
    const dependencies = page.getByRole('region', { name: 'Ticket 依赖' });
    await expect(dependencies).toContainText('Batch API');
    await expect(dependencies).toContainText('Batch tests');
    await expect(
      page
        .locator('.issue-sidebar section')
        .filter({ has: page.getByRole('heading', { name: '执行状态', exact: true }) }),
    ).not.toContainText('已取消');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({
      path: `artifacts/browser/ticket-dependencies-${authorized}-mobile.png`,
      fullPage: true,
    });
  });

test('accepts a dependent Ticket before its upstream and keeps the Git acceptance record across reloads', async ({
  page,
}) => {
  const dir = await repo(root, 'acceptance-dependencies');
  const project = await (
    await page.request.post('/api/projects', {
      data: { name: 'Acceptance dependency browser', repositoryPath: dir, deploymentMode: 'NONE' },
    })
  ).json();
  const create = async (title: string, dependsOn: string[] = []) =>
    (
      await page.request.post(`/api/projects/${project.id}/tickets`, {
        data: { title, description: title, dependsOn, executionAuthorization: 'AUTHORIZED' },
      })
    ).json();
  const a = await create('Upstream awaiting acceptance');
  const b = await create('Downstream accepted first', [a.id]);
  await page.goto(`/projects/${project.id}/tickets/${b.id}`);
  const panel = page.getByRole('region', { name: '验收与 Git 提交' });
  await expect(panel.getByRole('button', { name: '验收完成', exact: true })).toBeEnabled({
    timeout: 15000,
  });
  await expect(panel).toContainText('1 项尚未验收的上游');
  const detail = await (await page.request.get(`/api/tickets/${b.id}/acceptance`)).json();
  // Force a Git registration failure, then exercise the visible retry path.
  const ref = `refs/heads/workbench/accepted/${b.id}/${detail.resultId}`;
  const main = await git(dir, ['rev-parse', 'HEAD']);
  await git(dir, ['update-ref', ref, main]);
  await panel.getByRole('button', { name: '验收完成', exact: true }).click();
  await expect(panel).toContainText('验收提交失败');
  await expect(page.locator('.detail-heading').getByText('待验收', { exact: true })).toBeVisible();
  await git(dir, ['update-ref', '-d', ref, main]);
  await panel.getByRole('button', { name: '重试验收提交', exact: true }).click();
  await expect(page.locator('.detail-heading').getByText('已完成', { exact: true })).toBeVisible();
  await expect(panel).toContainText('验收分支');
  expect((await (await page.request.get(`/api/tickets/${a.id}`)).json()).status).toBe('REVIEW');
  await page.reload();
  await expect(panel).toContainText('1 项尚未验收的上游');
  await expect(panel.locator('.acceptance-sha').first()).toHaveText(detail.commit);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'artifacts/browser/ticket-acceptance-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({
    path: 'artifacts/browser/ticket-acceptance-desktop.png',
    fullPage: true,
  });
  await page.goto(`/projects/${project.id}/tickets/${a.id}`);
  await page.getByRole('button', { name: '验收完成', exact: true }).click();
  await expect(page.locator('.detail-heading').getByText('已完成', { exact: true })).toBeVisible();
  await page.goto(`/projects/${project.id}/tickets/${b.id}`);
  await expect(panel).toContainText('验收分支');
  await expect(panel).not.toContainText('项尚未验收的上游');
  expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(detail.commit);
});

test('switching projects cancels a delayed old snapshot and never replaces the selected project', async ({
  page,
}) => {
  const dirA = await repo(root, 'project-switch-a');
  const dirB = await repo(root, 'project-switch-b');
  const create = async (name: string, repositoryPath: string) =>
    (
      await page.request.post('/api/projects', {
        data: { name, repositoryPath, deploymentMode: 'NONE' },
      })
    ).json();
  const a = await create('Switch project A', dirA);
  const b = await create('Switch project B', dirB);
  await page.goto(`/projects/${a.id}`);
  await expect(page.getByLabel('发送给 Assistant')).toHaveAttribute(
    'placeholder',
    /Switch project A/,
  );
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const oldSnapshot = `**/api/projects/${a.id}/snapshot`;
  let received = false;
  await page.route(oldSnapshot, async (route) => {
    received = true;
    await gate;
    await route.continue().catch(() => {});
  });
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect.poll(() => received).toBe(true);
  const cancelled = page.waitForEvent('requestfailed', {
    predicate: (request) => request.url().endsWith(`/api/projects/${a.id}/snapshot`),
  });
  await page.evaluate((id) => {
    history.pushState({}, '', `/projects/${id}`);
    dispatchEvent(new PopStateEvent('popstate'));
  }, b.id);
  await expect(page.getByLabel('发送给 Assistant')).toHaveAttribute(
    'placeholder',
    /Switch project B/,
  );
  await cancelled;
  release();
  await expect(page.getByLabel('发送给 Assistant')).toHaveAttribute(
    'placeholder',
    /Switch project B/,
  );
});

test('Run recovery snapshots load only when expanded and preserve the full saved context', async ({
  page,
}) => {
  const dir = await repo(root, 'run-context-lazy');
  const project = await (
    await page.request.post('/api/projects', {
      data: { name: 'Lazy context', repositoryPath: dir, deploymentMode: 'NONE' },
    })
  ).json();
  const ticket = await (
    await page.request.post(`/api/projects/${project.id}/tickets`, {
      data: {
        title: 'Context record',
        description: 'Implement',
        executionAuthorization: 'AUTHORIZED',
      },
    })
  ).json();
  await expect
    .poll(async () => (await (await page.request.get(`/api/tickets/${ticket.id}`)).json()).status)
    .toBe('REVIEW');
  const snapshot = await (await page.request.get(`/api/projects/${project.id}/snapshot`)).json();
  const run = snapshot.runs.find((run: { role: string }) => run.role === 'DEVELOPER');
  expect(run.snapshotDetailsOmitted).toBe(true);
  expect(run.resumeContext.snapshot).toBeUndefined();
  let requests = 0;
  await page.route(`**/api/runs/${run.id}`, async (route) => {
    requests++;
    await route.continue();
  });
  await page.goto(`/projects/${project.id}/agents`);
  const card = page.locator('.run-card').filter({ hasText: run.id.slice(0, 8).toUpperCase() });
  await expect(card).toBeVisible();
  expect(requests).toBe(0);
  await card.getByText('恢复上下文', { exact: true }).click();
  await expect.poll(() => requests).toBe(1);
  await expect(card.locator('.log-code')).toContainText('startSnapshot');
  await expect(card.locator('.log-code')).toContainText('snapshot');
});

test('silent resource collection preserves later edits and Git Diff without cleanup controls', async ({
  page,
}) => {
  const dir = await repo(root, 'resource-cleanup-browser');
  const project = await (
    await page.request.post('/api/projects', {
      data: { name: 'Resource cleanup browser', repositoryPath: dir, deploymentMode: 'NONE' },
    })
  ).json();
  await page.request.patch(`/api/projects/${project.id}`, { data: { autoCleanupEnabled: false } });
  const ticket = await (
    await page.request.post(`/api/projects/${project.id}/tickets`, {
      data: {
        title: 'Reclaim accepted feature',
        description: 'Implement a result',
        executionAuthorization: 'AUTHORIZED',
      },
    })
  ).json();
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
  await page.getByRole('button', { name: '验收完成', exact: true }).click();
  await expect(page.locator('.detail-heading').getByText('已完成', { exact: true })).toBeVisible();
  const accepted = await (await page.request.get(`/api/tickets/${ticket.id}/acceptance`)).json();
  const resources = await (await page.request.get(`/api/tickets/${ticket.id}/resources`)).json();
  const workspace = resources.workspaces[0];
  await git(dir, ['merge', '--no-ff', '--no-edit', accepted.commit]);
  await writeFile(join(workspace.path, 'later.txt'), 'unaccepted follow-up');
  await expect(page.getByRole('region', { name: 'Ticket 资源回收' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /回收|清理/ })).toHaveCount(0);
  await page.request.post(`/api/projects/${project.id}/resource-cleanup`, { data: {} });
  await expect
    .poll(
      async () =>
        (await (await page.request.get(`/api/tickets/${ticket.id}/resources`)).json()).workspaces[0]
          .cleanupReason,
    )
    .toContain('未保存');
  expect(await readFile(join(workspace.path, 'later.txt'), 'utf8')).toBe('unaccepted follow-up');
  await rm(join(workspace.path, 'later.txt'));
  await page.request.post(`/api/projects/${project.id}/resource-cleanup`, { data: {} });
  await expect
    .poll(
      async () =>
        (await (await page.request.get(`/api/tickets/${ticket.id}/resources`)).json()).workspaces[0]
          .resourceStatus,
    )
    .toBe('CLEANED');
  await page.getByRole('button', { name: 'Git Diff', exact: true }).click();
  await expect(page.locator('.diff-code')).toContainText('+implemented');
  await expect(page.getByText('以下为固定 Git 成果的历史 Diff。', { exact: true })).toBeVisible();
  const redeploy = await page.request.post(`/api/tickets/${ticket.id}/deploy`, { data: {} });
  expect(redeploy.status()).toBe(409);
  await page.route(`**/api/tickets/${ticket.id}/deployments`, async (route) => {
    await route.fulfill({
      json: [
        {
          id: 'cleaned-artifact',
          ticketId: ticket.id,
          runId: 'saved-run',
          status: 'READY',
          phase: 'READY',
          artifactStatus: 'CLEANED',
          createdAt: Date.now(),
          url: null,
          error: null,
          jobStatus: 'COMPLETED',
        },
      ],
    });
  });
  await page.reload();
  await page
    .getByRole('region', { name: '本地部署' })
    .getByText('部署记录 · 1', { exact: true })
    .click();
  await expect(page.getByText(/产物已清理|正在回收|回收未完成/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: '部署此历史产物', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '重新部署此 Ticket', exact: true })).toBeDisabled();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'artifacts/browser/resource-cleanup-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: '项目设置', exact: true }).click();
  await expect(page.getByRole('region', { name: '项目资源回收' })).toHaveCount(0);
  await expect(page.getByLabel('旧产物保留天数')).toHaveCount(0);
  const saved = await (await page.request.get(`/api/projects/${project.id}`)).json();
  expect(saved).not.toHaveProperty('artifactRetentionDays');
  expect(failures).toEqual([]);
  await page.screenshot({
    path: 'artifacts/browser/resource-cleanup-settings.png',
    fullPage: true,
  });
});
