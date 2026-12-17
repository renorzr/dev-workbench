import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '@workbench/database';
import {
  RuntimeUnavailableError,
  type Runtime,
  type RunOptions,
  type TurnResult,
} from '@workbench/runtime-adapter';
import { git } from '../apps/server/src/infrastructure/git.js';
import { Workbench } from '../apps/server/src/workbench.js';
export async function repo(parent: string, name = 'repo') {
  const dir = join(parent, name);
  await mkdir(dir, { recursive: true });
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'user.email', 'test@example.test']);
  await git(dir, ['config', 'user.name', 'Test']);
  await writeFile(join(dir, 'README.md'), 'initial\n');
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-m', 'initial']);
  return dir;
}
export async function until(check: () => boolean | Promise<boolean>, timeout = 6000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Condition did not become true');
}
export class TestRuntime implements Runtime {
  readonly instanceId = randomUUID();
  readonly pid = null;
  onExit?: (error: Error) => void;
  active = new Map<
    string,
    {
      options: RunOptions;
      resolve: (result: TurnResult) => void;
      reject: (error: Error) => void;
      turnId: string;
    }
  >();
  constructor(
    readonly runHook?: (options: RunOptions) => Promise<void>,
    readonly waited = new Set<string>(),
  ) {}
  alive = true;
  async checkHealth() {
    if (!this.alive) throw new RuntimeUnavailableError('simulated process disappeared');
  }
  async start() {
    this.alive = true;
  }
  async stop() {
    this.alive = false;
    for (const [, entry] of this.active)
      entry.reject(new RuntimeUnavailableError('Test Runtime stopped'));
    this.active.clear();
  }
  async backgroundProcesses() {
    return [];
  }
  async run(options: RunOptions) {
    const threadId = options.threadId ?? randomUUID(),
      turnId = randomUUID();
    options.onThread(threadId);
    options.onTurn(turnId);
    const result = (text: string, status = 'completed'): TurnResult => ({
      threadId,
      turnId,
      text,
      status,
      error: null,
    });
    if (options.prompt.startsWith('独立只读失败复核'))
      return result(
        JSON.stringify({ decision: 'STOP', evidence: '测试环境没有其他授权步骤', nextStep: '' }),
      );
    if (options.role === 'MONITOR')
      return result(
        JSON.stringify({
          summary: '测试方案',
          steps: ['修改文件', '运行验证'],
          risks: [],
          affectedFiles: ['result.txt'],
        }),
      );
    if (
      options.prompt.includes('REPORT_BLOCKED') &&
      (!options.prompt.includes('REPORT_BLOCKED_ONCE') || !options.prompt.includes('轮继续诊断'))
    )
      return result(
        JSON.stringify({
          outcome: 'BLOCKED',
          summary: '执行环境不可用',
          tests: [{ command: 'npm test', result: 'NOT_RUN', details: 'not started' }],
          remaining: ['implement task'],
        }),
      );
    const taskId = options.prompt.match(/任务 ([\w-]+) \(/)?.[1] ?? threadId;
    if (
      options.prompt.includes('WAIT') &&
      (!options.prompt.includes('WAIT_ONCE') ||
        (!this.waited.has(taskId) && !options.prompt.includes('恢复上下文')))
    ) {
      this.waited.add(taskId);
      return new Promise<TurnResult>((resolve, reject) =>
        this.active.set(threadId, { options, resolve, reject, turnId }),
      );
    }
    if (options.prompt.includes('FAIL_TEST')) throw new Error('simulated execution failure');
    if (options.role === 'DEVELOPER' && !options.prompt.includes('验证补测：仅运行检查'))
      await writeFile(join(options.cwd, 'result.txt'), 'implemented\n');
    if (this.runHook) await this.runHook(options);
    const command = {
      id: 'test-command',
      type: 'commandExecution',
      command: 'test',
      cwd: options.cwd,
      status: 'inProgress',
    };
    options.onEvent({ method: 'item/started', params: { threadId, turnId, item: command } });
    options.onEvent({
      method: 'item/commandExecution/outputDelta',
      params: { threadId, turnId, itemId: command.id, delta: 'test output' },
    });
    options.onEvent({
      method: 'item/completed',
      params: {
        threadId,
        turnId,
        item: { ...command, status: 'completed', exitCode: 0, aggregatedOutput: 'test output' },
      },
    });
    const scope = options.prompt.match(/本次验证范围：(NONE|MINIMAL|TARGETED|FULL)/)?.[1];
    return result(
      options.outputSchema
        ? JSON.stringify({
            outcome: 'COMPLETED',
            summary:
              scope === 'NONE' ? '已完成 Git 与版本核验，未运行回归测试' : '已执行：测试通过',
            diagnostics: options.prompt.includes('轮继续诊断')
              ? ['已根据上一轮超时记录检查加载条件并复测通过（可控 Runtime）。']
              : [],
            tests:
              scope === 'NONE'
                ? []
                : [{ command: 'test', result: 'PASSED', details: 'controlled runtime' }],
            remaining: [],
            ...(scope
              ? {
                  coverage: {
                    scope,
                    reason: '根据所选范围执行（可控 Runtime）',
                    covered: scope === 'NONE' ? ['Git 合并、依赖及版本核验'] : ['本轮指定检查'],
                    omitted:
                      scope === 'FULL'
                        ? []
                        : scope === 'NONE'
                          ? [{ check: '回归测试', reason: '用户明确选择不回归', required: false }]
                          : [{ check: '完整项目回归', reason: '未纳入本轮范围', required: false }],
                    references: [],
                  },
                }
              : {}),
          })
        : '已执行：测试通过',
    );
  }
  async interrupt(threadId: string, turnId: string) {
    const entry = this.active.get(threadId);
    if (!entry) return;
    setTimeout(() => {
      this.active.delete(threadId);
      entry.resolve({ threadId, turnId, status: 'interrupted', text: '已中断', error: null });
    }, 100);
  }
}
export async function fixture(runHook?: (options: RunOptions) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'workbench-suite-')),
    repositoryPath = await repo(root),
    store = openDatabase(':memory:');
  const instances: TestRuntime[] = [],
    waited = new Set<string>();
  const w = new Workbench(
    store.db,
    root,
    () => {},
    () => {
      const r = new TestRuntime(runHook, waited);
      instances.push(r);
      return r;
    },
  );
  const project = await w.projects.create({ name: 'Test', repositoryPath, deploymentMode: 'NONE' });
  return {
    root,
    repositoryPath,
    store,
    w,
    project,
    instances,
    async close() {
      await w.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
