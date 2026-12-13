import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { openDatabase, messages, runtimeConfigs } from '@workbench/database';
import { Workbench } from '../apps/server/src/workbench.js';
import { git } from '../apps/server/src/infrastructure/git.js';
import { Dependencies } from '../apps/server/src/modules/dependencies.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const root = await mkdtemp(join(tmpdir(), 'workbench-batch-real-'));
const repositoryPath = join(root, 'repository');
await mkdir(repositoryPath);
await git(repositoryPath, ['init', '-b', 'main']);
await git(repositoryPath, ['config', 'user.name', 'Workbench Smoke']);
await git(repositoryPath, ['config', 'user.email', 'smoke@example.test']);
await writeFile(
  join(repositoryPath, 'package.json'),
  JSON.stringify({ name: 'batch-smoke', type: 'module', scripts: { test: 'node --test' } }),
);
await writeFile(join(repositoryPath, 'math.js'), 'export const double = n => n * 2;\n');
await git(repositoryPath, ['add', '.']);
await git(repositoryPath, ['commit', '-m', 'initial']);
const store = openDatabase(join(root, 'workbench.db'));
const w = new Workbench(store.db, root, () => {});
const evidence: Record<string, unknown> = { startedAt: new Date().toISOString() };
async function wait(check: () => boolean, label: string) {
  const deadline = Date.now() + 480000;
  let nextProgress = 0;
  while (Date.now() < deadline) {
    if (check()) return;
    if (Date.now() >= nextProgress) {
      console.log(
        label +
          ': ' +
          JSON.stringify(
            w.projects
              .list()
              .map((p) =>
                w.snapshot(p.id).tickets.map((t) => ({ title: t.title, status: t.status })),
              ),
          ),
      );
      nextProgress = Date.now() + 20000;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(label + ' exceeded verification deadline; see retained evidence');
}
try {
  const project = await w.projects.create({
    name: 'Real batch dependency smoke',
    repositoryPath,
    deploymentMode: 'NONE',
  });
  store.db
    .update(runtimeConfigs)
    .set({ sandboxMode: 'danger-full-access' })
    .where(eq(runtimeConfigs.projectId, project.id))
    .run();
  await w.start();
  const conversation = w.snapshot(project.id).conversations[0]!;
  const reply = await w.agents.chat(
    conversation.id,
    '请使用 workbench_propose_tickets 一次整理恰好两个草稿，不开发，不创建 Action，不修改文件。A 标题 Add triple：在 math.js 新增导出 triple(n) 返回 n*3，保留 double；新增 Node 内置测试，运行 npm test。不安装依赖、不推送、不创建子 Agent。B 标题 Add quadruple：依赖 A，在 math.js 新增导出 quadruple(n)，必须通过 triple(n)+n 实现并保留已有导出；新增 Node 内置测试并运行 npm test。B 的 dependsOn 使用 A 的组内 key。描述中包含以上验收点。只保存草稿组等待用户点击，不声称 Ticket 已创建或已授权。',
  );
  await wait(
    () =>
      store.db.select().from(messages).where(eq(messages.id, reply!.id)).get()?.status !==
      'RUNNING',
    'Assistant draft',
  );
  const message = store.db.select().from(messages).where(eq(messages.id, reply!.id)).get()!;
  if (
    message.status !== 'COMPLETED' ||
    !message.ticketDraftBatch ||
    message.ticketDraftBatch.tickets.length !== 2
  )
    throw new Error('Real Assistant did not produce the requested batch');
  if (w.snapshot(project.id).tickets.length || w.snapshot(project.id).actions.length)
    throw new Error('Assistant created tasks before the click');
  evidence.draft = message.ticketDraftBatch;
  const created = w.tasks.createTicketsFromDraft(
    conversation.id,
    message.id,
    message.ticketDraftBatch.id,
    'AUTHORIZED',
  );
  const b = created.find((t) => new Dependencies(store.db).edges(t.id).length)!;
  if (!b) throw new Error('No downstream dependency');
  await wait(
    () =>
      created.every((t) =>
        ['REVIEW', 'FAILED', 'BLOCKED', 'CANCELLED'].includes(w.tasks.ticket(t.id).status),
      ),
    'Development chain',
  );
  const snapshot = w.snapshot(project.id);
  evidence.tickets = snapshot.tickets;
  evidence.runs = snapshot.runs.map((r) => ({
    id: r.id,
    ticketId: r.ticketId,
    role: r.role,
    status: r.status,
    report: r.report,
    error: r.error,
  }));
  if (!created.every((t) => w.tasks.ticket(t.id).status === 'REVIEW'))
    throw new Error('Real development chain did not complete');
  const workspace = (await w.scheduler.diff(b.id)).workspace!;
  const code = await readFile(join(workspace.path, 'math.js'), 'utf8');
  const values = await promisify(execFile)(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import {triple,quadruple} from './math.js'; if(triple(3)!==9 || quadruple(3)!==12) throw Error('wrong result'); console.log(JSON.stringify({triple:triple(3),quadruple:quadruple(3)}))",
    ],
    { cwd: workspace.path },
  );
  const tests = await promisify(execFile)('npm', ['test'], { cwd: workspace.path, timeout: 30000 });
  evidence.downstream = {
    code,
    values: JSON.parse(values.stdout),
    tests: tests.stdout,
    dependencies: new Dependencies(store.db).details(b.id),
  };
  evidence.mainStatus = await git(repositoryPath, ['status', '--porcelain']);
  if (evidence.mainStatus !== '') throw new Error('Main repository was modified');
  evidence.success = true;
  console.log('Real Codex batch, development chain and actual tests passed');
} catch (error) {
  evidence.success = false;
  evidence.error = error instanceof Error ? error.message : String(error);
  for (const project of w.projects.list()) evidence.failureSnapshot = w.snapshot(project.id);
  process.exitCode = 1;
  console.error(evidence.error);
} finally {
  await w.close();
  store.close();
  evidence.finishedAt = new Date().toISOString();
  await mkdir(resolve('artifacts'), { recursive: true });
  await writeFile(
    resolve('artifacts/ticket-dependencies-real-verification.json'),
    JSON.stringify(evidence, null, 2),
  );
  await rm(root, { recursive: true, force: true });
}
