import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { openDatabase, messages, runtimeConfigs } from '@workbench/database';
import { Workbench } from '../apps/server/src/workbench.js';
import { git } from '../apps/server/src/infrastructure/git.js';
const root = await mkdtemp(join(tmpdir(), 'workbench-real-smoke-'));
const repositoryPath = join(root, 'repository');
await mkdir(repositoryPath);
await git(repositoryPath, ['init', '-b', 'main']);
await git(repositoryPath, ['config', 'user.name', 'Workbench Smoke']);
await git(repositoryPath, ['config', 'user.email', 'smoke@example.test']);
await writeFile(
  join(repositoryPath, 'package.json'),
  JSON.stringify({ name: 'workbench-smoke', type: 'module', scripts: { test: 'node --test' } }),
);
await writeFile(join(repositoryPath, 'math.js'), 'export const double = n => n * 2;\n');
await writeFile(
  join(repositoryPath, 'math.test.js'),
  "import {test} from 'node:test';\nimport assert from 'node:assert/strict';\nimport {double} from './math.js';\ntest('double',()=>assert.equal(double(3),6));\n",
);
await git(repositoryPath, ['add', '.']);
await git(repositoryPath, ['commit', '-m', 'initial']);
const store = openDatabase(join(root, 'workbench.db'));
const w = new Workbench(store.db, root, () => {});
let success = false;
const result: Record<string, unknown> = {
  startedAt: new Date().toISOString(),
  codexVersion: '0.174.0',
  temporaryRoot: root,
};
async function wait(check: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('Smoke timed out');
}
try {
  const p = await w.projects.create({ name: 'Real Codex Smoke', repositoryPath });
  await w.start();
  store.db
    .update(runtimeConfigs)
    .set({ sandboxMode: 'danger-full-access' })
    .where(eq(runtimeConfigs.projectId, p.id))
    .run();
  console.log('Registered disposable project');
  const conv = w.snapshot(p.id).conversations[0]!;
  const response = await w.agents.chat(
    conv.id,
    '只读查看 math.js，告诉我 double(3) 的结果和代码位置。不要创建 Ticket 或 Action，不要修改文件。',
  );
  await wait(
    () =>
      store.db.select().from(messages).where(eq(messages.id, response!.id)).get()?.status !==
      'RUNNING',
    180000,
  );
  const reply = store.db.select().from(messages).where(eq(messages.id, response!.id)).get()!;
  if (reply.status !== 'COMPLETED') throw new Error(reply.content);
  result.discussion = {
    status: reply.status,
    text: reply.content,
    ticketsCreated: w.snapshot(p.id).tickets.length,
    actionsCreated: w.snapshot(p.id).actions.length,
  };
  if (w.snapshot(p.id).tickets.length || w.snapshot(p.id).actions.length)
    throw new Error('Discussion unexpectedly created a task');
  console.log('Read-only discussion completed');
  const request = await w.agents.chat(
    conv.id,
    '请通过工作台工具整理一个简短的 Ticket 草稿，标题 Add triple utility。需求：在 math.js 中新增导出 triple(n)，返回 n * 3，保留 double；为 triple 补充 Node 内置测试并运行 npm test。不安装依赖，不创建子 Agent，不提交或推送。只整理草稿并展示创建选项，不创建 Ticket、不开发，不修改文件。',
  );
  await wait(
    () =>
      store.db.select().from(messages).where(eq(messages.id, request!.id)).get()?.status !==
      'RUNNING',
    180000,
  );
  const draftReply = store.db.select().from(messages).where(eq(messages.id, request!.id)).get()!;
  const draft = draftReply.ticketDraft;
  if (!draft) throw new Error('Assistant did not prepare a structured Ticket draft');
  if (w.snapshot(p.id).tickets.length)
    throw new Error('Assistant created a Ticket before the click');
  result.assistantProposedDraft = draft;
  const assistantTurns = w.snapshot(p.id).runs.filter((r) => r.role === 'ASSISTANT').length;
  const ticket = w.tasks.createTicketFromDraft(conv.id, draftReply.id, draft.id, 'AUTHORIZED');
  result.ticketCreatedByClick = true;
  result.creationDidNotCallAssistant =
    w.snapshot(p.id).runs.filter((r) => r.role === 'ASSISTANT').length === assistantTurns;
  await wait(
    () => ['REVIEW', 'BLOCKED', 'FAILED'].includes(w.tasks.ticket(ticket.id).status),
    600000,
  );
  const snapshot = w.snapshot(p.id);
  result.ticket = w.tasks.ticket(ticket.id);
  result.runs = snapshot.runs.map((r) => ({
    id: r.id,
    role: r.role,
    status: r.status,
    output: r.output,
    error: r.error,
    report: r.report,
  }));
  if (w.tasks.ticket(ticket.id).status !== 'REVIEW')
    throw new Error(`Ticket ${w.tasks.ticket(ticket.id).status}: ${JSON.stringify(result.runs)}`);
  result.diff = (await w.scheduler.diff(ticket.id)).diff;
  result.primaryGitStatus = await git(repositoryPath, ['status', '--porcelain']);
  if (result.primaryGitStatus !== '') throw new Error('Primary repository was modified');
  if (!String(result.diff).includes('triple')) throw new Error('No triple change in worktree diff');
  const actionReply = await w.agents.chat(
    conv.id,
    '请通过工作台工具创建一个只读调查 Action：读取 math.js 并报告 double(4) 的结果。executionMode=READ_ONLY，type=INVESTIGATION。只创建一次，不修改文件。',
  );
  await wait(
    () =>
      store.db.select().from(messages).where(eq(messages.id, actionReply!.id)).get()?.status !==
      'RUNNING',
    180000,
  );
  const createdActions = w.snapshot(p.id).actions;
  if (createdActions.length !== 1)
    throw new Error(`Assistant created ${createdActions.length} actions instead of one`);
  await wait(
    () => ['COMPLETED', 'FAILED', 'BLOCKED'].includes(w.tasks.action(createdActions[0]!.id).status),
    180000,
  );
  result.assistantCreatedAction = w.tasks.action(createdActions[0]!.id);
  if (w.tasks.action(createdActions[0]!.id).status !== 'COMPLETED')
    throw new Error('Assistant-created Action did not complete');
  success = true;
  result.success = true;
  console.log('Real Monitor → authorized queue → Developer → worktree diff completed');
} catch (error) {
  result.success = false;
  result.error = error instanceof Error ? error.message : String(error);
  console.error(result.error);
  process.exitCode = 1;
} finally {
  await w.close();
  store.close();
  await mkdir(resolve('artifacts'), { recursive: true });
  await writeFile(
    resolve('artifacts/real-smoke.json'),
    JSON.stringify({ ...result, finishedAt: new Date().toISOString() }, null, 2),
  );
  if (success) await rm(root, { recursive: true, force: true });
  else console.log(`Diagnostic directory retained: ${root}`);
}
