import { it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { runs, jobs, locks, projectClaims, approvals, tickets } from '@workbench/database';
import type { RunOptions, TurnResult } from '@workbench/runtime-adapter';
import { fixture, until } from './helpers.js';
import { completedReport, rejectedRepair } from '../apps/server/src/modules/finalization.js';
import { ticketDiscussion } from '../apps/server/src/modules/discussion.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;
const timeoutReport = {
  outcome: 'BLOCKED',
  summary: '本地场景加载超时',
  tests: [{ command: 'browser check', result: 'FAILED', details: '等待按钮 120 秒超时' }],
  remaining: ['排查加载'],
};
const completed = {
  outcome: 'COMPLETED',
  summary: '定位并修复加载问题，复测通过',
  tests: [{ command: 'browser check', result: 'PASSED', details: '静态构建实际运行通过' }],
  remaining: [],
  diagnostics: ['记录各阶段耗时，确认缓存等待异常；修复后使用静态构建验证。'],
  coverage: {
    scope: 'TARGETED',
    reason: '覆盖受影响的加载流程',
    covered: ['浏览器加载复测'],
    omitted: [],
    references: [],
  },
};
async function scripted(
  f: Fixture,
  handler: (
    options: RunOptions,
    round: number,
    finish: (report: unknown) => TurnResult,
  ) => Promise<TurnResult>,
) {
  const runtime = await f.w.runtimes.start(f.project.id);
  const original = runtime.run.bind(runtime);
  let count = 0;
  runtime.run = async (options) => {
    if (options.role === 'MONITOR') return original(options);
    const threadId = options.threadId ?? randomUUID(),
      turnId = randomUUID();
    options.onThread(threadId);
    options.onTurn(turnId);
    const finish = (report: unknown): TurnResult => ({
      threadId,
      turnId,
      status: 'completed',
      text: JSON.stringify(report),
      error: null,
    });
    return handler(options, count++, finish);
  };
  return { runtime, original, count: () => count };
}
function create(f: Fixture) {
  return f.w.tasks.createTicket(f.project.id, {
    title: '修复航班加载',
    description: '修复加载并完成浏览器验收',
    executionAuthorization: 'AUTHORIZED',
  });
}
function history(f: Fixture, ticketId: string) {
  return f.store.db
    .select()
    .from(runs)
    .where(eq(runs.ticketId, ticketId))
    .all()
    .filter((r) => r.role === 'DEVELOPER');
}

it('an unsupported BLOCKED report continues diagnosis in the same authorized Job/Thread/Worktree and retains writer ownership', async () => {
  const f = await fixture();
  try {
    let firstThread: string | undefined;
    let firstCwd = '';
    await scripted(f, async (options, round, finish) => {
      const job = f.store.db.select().from(jobs).get()!;
      if (round === 0) {
        firstCwd = options.cwd;
        await writeFile(join(options.cwd, 'partial.txt'), 'preserved');
        const result = finish(timeoutReport);
        firstThread = result.threadId;
        return result;
      }
      expect(round).toBe(1);
      expect(options.threadId).toBe(firstThread);
      expect(options.cwd).toBe(firstCwd);
      expect(await readFile(join(options.cwd, 'partial.txt'), 'utf8')).toBe('preserved');
      expect(options.prompt).toContain('本地场景加载超时');
      expect(options.prompt).toContain('等待按钮 120 秒超时');
      expect(options.prompt).toContain('稳定静态构建');
      expect(f.w.tasks.ticket(job.targetId).status).toBe('IN_PROGRESS');
      expect(f.w.tasks.ticket(job.targetId).executionAuthorization).toBe('AUTHORIZED');
      const all = history(f, job.targetId);
      expect(all.find((r) => r.status === 'CONTINUED')?.report?.tests).toEqual(timeoutReport.tests);
      const current = all.find((r) => r.status === 'RUNNING')!;
      expect(f.store.db.select().from(projectClaims).get()?.runId).toBe(current.id);
      expect(f.store.db.select().from(locks).get()?.holderRunId).toBe(current.id);
      return finish(completed);
    });
    const ticket = create(f);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
    const all = history(f, ticket.id);
    expect(all).toHaveLength(2);
    expect(all[1]?.previousRunId).toBe(all[0]?.id);
    expect(f.store.db.select().from(jobs).all()).toHaveLength(1);
    expect(f.store.db.select().from(approvals).all()).toHaveLength(1);
    expect(f.w.snapshot(f.project.id).locks).toHaveLength(0);
    expect(
      ticketDiscussion(f.store.db, ticket.id).some(
        (e) => e.status === 'CONTINUED' && e.body.includes('继续定位'),
      ),
    ).toBe(true);
  } finally {
    await f.close();
  }
});

it('stalled diagnostics are independently reviewed and do not requeue after an evidenced stop', async () => {
  const f = await fixture();
  try {
    const script = await scripted(f, async (options, round, finish) =>
      finish(
        options.sandbox === 'read-only'
          ? { decision: 'STOP', evidence: '故障固定，环境无可用替代路径', nextStep: '' }
          : round === 0
            ? { ...timeoutReport, outcome: 'FAILED' }
            : {
                ...timeoutReport,
                outcome: 'FAILED',
                diagnostics: [
                  '请求均返回 200；缓存事务始终未提交；尝试清空临时浏览器缓存后仍可复现，尚未定位事务等待原因。',
                ],
              },
      ),
    );
    const ticket = create(f);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'FAILED');
    expect(script.count()).toBe(5);
    const all = history(f, ticket.id);
    expect(all[1]?.report?.diagnostics).toHaveLength(1);
    expect(all.at(-1)?.report?.summary).toContain('独立复核');
    expect(all.at(-1)?.threadId).not.toBe(all[0]?.threadId);
    const job = f.store.db.select().from(jobs).get()!;
    expect(job.activeKey).toBeNull();
    f.w.scheduler.pump(f.project.id);
    await new Promise((r) => setTimeout(r, 50));
    expect(script.count()).toBe(5);
    expect(f.store.db.select().from(projectClaims).all()).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('a necessary question during diagnosis uses the same Ticket, holds the writer and continues after the answer', async () => {
  const f = await fixture();
  try {
    await scripted(f, async (options, round, finish) => {
      if (round === 0) return finish(timeoutReport);
      expect(options.tools?.map((t) => t.name)).toContain('workbench_ask_user');
      const answer = await options.onRequest({
        id: 123,
        method: 'item/tool/call',
        params: {
          tool: 'workbench_ask_user',
          callId: 'diagnosis-question',
          arguments: { question: '已确认必须连接指定测试环境，请提供测试环境地址。' },
        },
      });
      expect(JSON.stringify(answer)).toContain('https://test.example');
      return finish(completed);
    });
    const ticket = create(f);
    await until(() => Boolean(f.w.tasks.ticket(ticket.id).pendingQuestion));
    const waiting = f.w.tasks.ticket(ticket.id);
    expect(waiting.status).toBe('BLOCKED');
    expect(history(f, ticket.id).some((r) => r.status === 'WAITING_USER')).toBe(true);
    expect(f.store.db.select().from(projectClaims).all()).toHaveLength(1);
    expect(f.w.snapshot(f.project.id).locks).toHaveLength(1);
    const waitingJob = f.store.db.select().from(jobs).get()!;
    await expect(f.w.scheduler.resume(f.project.id, waitingJob.id)).rejects.toMatchObject({
      code: 'ANSWER_REQUIRED',
    });
    expect(f.store.db.select().from(projectClaims).all()).toHaveLength(1);
    f.w.agents.respond(ticket.id, waiting.pendingQuestion!.id, 'https://test.example');
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
    expect(f.store.db.select().from(jobs).all()).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it('diagnostic continuation can be cancelled without starting another Turn or losing the worktree', async () => {
  const f = await fixture();
  try {
    const runtime = await f.w.runtimes.start(f.project.id);
    const original = runtime.run.bind(runtime);
    let script: { count: () => number };
    script = await scripted(f, async (options, round, finish) =>
      round === 0
        ? finish(timeoutReport)
        : original({ ...options, prompt: options.prompt + '\nWAIT diagnostic' }),
    );
    const ticket = create(f);
    await until(
      () =>
        history(f, ticket.id).some((r) => r.status === 'CONTINUED') &&
        f.instances[0]!.active.size > 0,
    );
    const job = f.store.db.select().from(jobs).get()!;
    await f.w.scheduler.cancel(f.project.id, job.id);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'CANCELLED');
    expect(script.count()).toBe(2);
    expect(history(f, ticket.id).map((r) => r.status)).toEqual(['CONTINUED', 'INTERRUPTED']);
    expect(f.store.db.select().from(projectClaims).all()).toHaveLength(0);
    expect((await f.w.scheduler.diff(ticket.id)).workspace).toBeDefined();
  } finally {
    await f.close();
  }
});

it('uncertain background execution stays BLOCKED with its claim and never starts diagnostic follow-ups', async () => {
  const f = await fixture();
  let restore: (() => Promise<void>) | undefined;
  try {
    const script = await scripted(f, async (options, round, finish) => finish(timeoutReport));
    restore = script.runtime.stop.bind(script.runtime);
    script.runtime.backgroundProcesses = async () => ['unconfirmed child'];
    script.runtime.stop = async () => {
      throw new Error('cannot confirm process stopped');
    };
    const ticket = create(f);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'BLOCKED');
    expect(script.count()).toBe(1);
    expect(f.store.db.select().from(projectClaims).all()).toHaveLength(1);
    expect(history(f, ticket.id)[0]?.error).toContain('后台进程');
    script.runtime.stop = restore;
  } finally {
    if (restore) f.instances[0]!.stop = restore;
    await f.close();
  }
});

it('even an initial FAILED report with evidence receives a diagnostic follow-up before the coordinator accepts a failure', async () => {
  const f = await fixture();
  try {
    const script = await scripted(f, async (options, round, finish) =>
      round === 0
        ? finish({
            ...timeoutReport,
            outcome: 'FAILED',
            diagnostics: ['等待 120 秒后按钮仍未出现。'],
          })
        : finish(completed),
    );
    const ticket = create(f);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
    expect(script.count()).toBe(2);
    expect(history(f, ticket.id)[0]?.status).toBe('CONTINUED');
  } finally {
    await f.close();
  }
});

it('a read-only Action can ask a necessary question through an interaction Ticket without creating a second Job', async () => {
  const f = await fixture();
  try {
    await scripted(f, async (options, round, finish) => {
      expect(options.role).toBe('ASSISTANT');
      expect(options.tools?.map((t) => t.name)).toContain('workbench_ask_user');
      await options.onRequest({
        id: 12,
        method: 'item/tool/call',
        params: {
          tool: 'workbench_ask_user',
          callId: 'read-question',
          arguments: { question: '仓库中没有目标模块，请提供要调查的模块名称。' },
        },
      });
      return finish(completed);
    });
    const action = f.w.tasks.createAction(f.project.id, {
      description: '调查模块',
      executionMode: 'READ_ONLY',
      type: 'INVESTIGATION',
    });
    await until(() => Boolean(f.w.tasks.action(action.id).interactionTicketId));
    const question = f.w.tasks.ticket(f.w.tasks.action(action.id).interactionTicketId!);
    expect(question.purpose).toBe('INTERACTION');
    expect(f.store.db.select().from(projectClaims).all()).toHaveLength(0);
    f.w.agents.respond(question.id, question.pendingQuestion!.id, 'src/input.js');
    await until(() => f.w.tasks.action(action.id).status === 'COMPLETED');
    expect(f.store.db.select().from(jobs).all()).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it('a persisted unanswered question remains BLOCKED even if the original Turn has already ended', async () => {
  const f = await fixture();
  try {
    const script = await scripted(f, async (options, round, finish) => {
      const run = f.store.db
        .select()
        .from(runs)
        .all()
        .find((r) => r.status === 'RUNNING' && r.role === 'DEVELOPER')!;
      f.store.db
        .update(tickets)
        .set({
          pendingQuestion: {
            id: 'persisted-question',
            method: 'item/tool/call',
            params: { question: '请提供缺失的目标数据源。' },
            runId: run.id,
            instanceId: 'expired-runtime',
            resolved: false,
          },
        })
        .where(eq(tickets.id, run.ticketId!))
        .run();
      return finish(timeoutReport);
    });
    const ticket = create(f);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'BLOCKED');
    expect(script.count()).toBe(1);
    expect(history(f, ticket.id)[0]?.report?.summary).toContain('等待用户答复');
    const job = f.store.db.select().from(jobs).get()!;
    await expect(f.w.scheduler.resume(f.project.id, job.id)).rejects.toMatchObject({
      code: 'ANSWER_REQUIRED',
    });
    expect(history(f, ticket.id)[0]?.resumeContext?.snapshot).toBeDefined();
  } finally {
    await f.close();
  }
});

it('preserves the report and claim on a failed list and reuses only unchanged work after clearance', async () => {
  const f = await fixture();
  try {
    const script = await scripted(f, async (options, round, finish) => {
      await writeFile(join(options.cwd, 'result.txt'), 'done');
      return finish(completed);
    });
    script.runtime.backgroundProcesses = async () => {
      throw new Error('list failed');
    };
    const ticket = create(f);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'BLOCKED');
    const [run] = history(f, ticket.id);
    const job = f.w.snapshot(f.project.id).jobs.find((j) => j.id === run!.jobId)!;
    expect(job).toMatchObject({ lockHeld: true, finalizeRunId: run!.id });
    expect(run!.resumeContext?.snapshot).toBeTruthy();
    await expect(
      f.w.scheduler.resume(f.project.id, job.id, false, false, run!.id),
    ).rejects.toMatchObject({ code: 'BACKGROUND_ACTIVE' });
    script.runtime.backgroundProcesses = async () => [];
    await f.w.scheduler.resume(f.project.id, job.id, false, false, run!.id);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
    expect(script.count()).toBe(1);
    expect(history(f, ticket.id).at(-1)?.report?.summary).toBe(completed.summary);
    expect(f.store.db.select().from(locks).all()).toHaveLength(0);
    await expect(
      f.w.scheduler.resume(f.project.id, job.id, false, false, run!.id),
    ).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it('requires review and targeted verification when cleanup changes the workspace', async () => {
  const f = await fixture();
  try {
    let cwd = '';
    const script = await scripted(f, async (options, round, finish) => {
      cwd = options.cwd;
      if (round === 0) await writeFile(join(cwd, 'result.txt'), 'done');
      else expect(options.prompt).toContain('仅继续收尾');
      return finish(completed);
    });
    let calls = 0;
    script.runtime.backgroundProcesses = async () => {
      if (++calls === 1) return ['unknown'];
      if (calls === 2) await writeFile(join(cwd, 'result.txt'), 'changed');
      return [];
    };
    const ticket = create(f);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'BLOCKED');
    const [run] = history(f, ticket.id);
    expect(run!.resumeContext?.cleanup).toMatchObject({ state: 'CHANGED' });
    await expect(
      f.w.scheduler.resume(f.project.id, run!.jobId!, false, false, run!.id),
    ).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' });
    await f.w.scheduler.resume(f.project.id, run!.jobId!, true, false, run!.id);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
    expect(script.count()).toBe(2);
  } finally {
    await f.close();
  }
});

it('terminates only registered temporary terminals from this turn and records sanitized diagnostics', async () => {
  const f = await fixture();
  try {
    let pending: unknown[] = [];
    const script = await scripted(f, async (options, round, finish) => {
      const result = finish(completed);
      const item = {
        type: 'commandExecution',
        id: 'item',
        processId: '99',
        cwd: options.cwd,
        command: "/bin/bash -lc 'date; WORKBENCH_TEMPORARY=1 bash qa/end --password secret'",
      };
      options.onEvent({
        method: 'item/started',
        params: { threadId: result.threadId, turnId: result.turnId, item },
      });
      pending = [
        { ...item, itemId: item.id, osPid: 9876 },
        { ...item, itemId: 'unrelated', processId: '7', osPid: 55 },
      ];
      return result;
    });
    const stopped: string[] = [];
    script.runtime.backgroundProcesses = async () => pending;
    script.runtime.terminateBackgroundProcess = async (_, pid) => {
      stopped.push(pid);
      pending = pending.slice(1);
      return true;
    };
    const ticket = create(f);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'BLOCKED', 16000);
    const cleanup = history(f, ticket.id)[0]!.resumeContext?.cleanup;
    expect(stopped).toEqual(['99']);
    expect(cleanup).toMatchObject({
      state: 'BLOCKED',
      processes: [
        { pid: 9876, command: 'bash qa/end …', result: 'TERMINATED' },
        { pid: 55, result: 'PROTECTED' },
      ],
    });
    expect(JSON.stringify(cleanup)).not.toContain('secret');
  } finally {
    await f.close();
  }
}, 20000);

it('accepts a legacy cleanup failure only after diff review, with no automatic redevelopment', async () => {
  const f = await fixture();
  try {
    const script = await scripted(f, async (options, round, finish) => {
      if (!round) await writeFile(join(options.cwd, 'result.txt'), 'old');
      else expect(options.prompt).toContain('仅继续收尾');
      return finish(completed);
    });
    script.runtime.backgroundProcesses = async () => {
      throw new Error('offline');
    };
    const t = create(f);
    await until(() => f.w.tasks.ticket(t.id).status === 'BLOCKED');
    const r = history(f, t.id)[0]!;
    const failed = {
      status: 'FAILED' as const,
      error: '任务仍有后台进程，保留工作区锁；请停止 Runtime 后核验恢复',
    };
    f.store.db
      .update(runs)
      .set({ ...failed, resumeContext: { runtimeInstanceId: script.runtime.instanceId } })
      .where(eq(runs.id, r.id))
      .run();
    f.store.db
      .update(jobs)
      .set({ ...failed, activeKey: null })
      .where(eq(jobs.id, r.jobId!))
      .run();
    f.store.db.update(tickets).set({ status: 'FAILED' }).where(eq(tickets.id, t.id)).run();
    f.store.db.delete(locks).run();
    f.store.db.delete(projectClaims).run();
    script.runtime.backgroundProcesses = async () => [];
    const job = f.w.snapshot(f.project.id).jobs.find((j) => j.id === r.jobId)!;
    expect(job).toMatchObject({ finalizeRunId: r.id, lockHeld: false });
    expect(job.error).not.toContain('保留工作区锁');
    await expect(
      f.w.scheduler.resume(f.project.id, job.id, false, false, r.id),
    ).rejects.toMatchObject({ code: 'RECOVERY_REVIEW_REQUIRED' });
    await f.w.scheduler.resume(f.project.id, job.id, true, false, r.id);
    await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW');
    expect(script.count()).toEqual(2);
  } finally {
    await f.close();
  }
});

it('continues automatically after a temporary command disappears and releases its lock', async () => {
  const f = await fixture();
  try {
    const script = await scripted(f, async (options, round, finish) => {
      await writeFile(join(options.cwd, 'result.txt'), 'ready');
      return finish(completed);
    });
    let queries = 0;
    script.runtime.backgroundProcesses = async () =>
      ++queries === 1 ? [{ itemId: 'old', processId: '4', command: 'sleep 1', cwd: f.root }] : [];
    const t = create(f);
    await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW');
    expect(script.count()).toBe(1);
    expect(history(f, t.id)[0]?.resumeContext?.cleanup).toMatchObject({
      state: 'CLEARED',
      processes: [{ result: 'EXITED' }],
    });
    expect(f.store.db.select().from(locks).all()).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('reviews evidence after a rejected pure replay without bypassing the test gate', async () => {
  const f = await fixture();
  try {
    const script = await scripted(f, async (options, round, finish) => {
      if (round === 0) {
        await writeFile(join(options.cwd, 'result.txt'), 'done');
        return finish({
          ...completed,
          tests: [
            ...completed.tests,
            { command: 'test:impact --list', result: 'FAILED', details: 'unknown file' },
          ],
        });
      }
      expect(options.prompt).toContain('仅继续收尾');
      expect(options.prompt).toContain('原报告未通过验证策略');
      expect(options.prompt).toContain('test:impact --list');
      return finish(completed);
    });
    script.runtime.backgroundProcesses = async () => {
      throw new Error('offline');
    };
    const ticket = create(f);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'BLOCKED');
    const original = history(f, ticket.id)[0]!;
    script.runtime.backgroundProcesses = async () => [];
    const finish = (runId: string) =>
      f.w.scheduler.resume(f.project.id, original.jobId!, false, false, runId);
    await finish(original.id);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
    expect(script.count()).toBe(2);
    const review = history(f, ticket.id);
    expect(review[1]?.status).toBe('CONTINUED');
    expect(review[1]?.report?.tests).toContainEqual(expect.objectContaining({ result: 'FAILED' }));
    expect(review[2]?.report?.outcome).toBe('COMPLETED');
  } finally {
    await f.close();
  }
});

it('continues beyond two failures with new evidence and keeps the worktree and passed checks', async () => {
  const f = await fixture();
  try {
    const script = await scripted(f, async (o, n, finish) => {
      if (n > 0) {
        expect(o.preferHigh).toBe(true);
        expect(o.prompt).toContain('check-alpha');
      }
      if (n === 4) return finish(completed);
      return finish({
        ...timeoutReport,
        outcome: 'FAILED',
        diagnostics: ['new evidence ' + ['cache', 'server', 'shader', 'renderer'][n]],
        tests: [
          ...timeoutReport.tests,
          { command: 'check-alpha', result: 'PASSED', details: 'ok' },
        ],
      });
    });
    const t = create(f);
    await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW');
    expect(script.count()).toBe(5);
    expect(new Set(history(f, t.id).map((r) => r.threadId)).size).toBe(1);
  } finally {
    await f.close();
  }
});

it('runs a fresh read-only review and gives its next step back to the original authorized task', async () => {
  const f = await fixture();
  try {
    const script = await scripted(f, async (o, n, finish) => {
      if (n < 3) return finish({ ...timeoutReport, outcome: 'FAILED', diagnostics: ['unchanged'] });
      if (n === 3) {
        expect(o.threadId).toBeUndefined();
        expect(o.sandbox).toBe('read-only');
        expect(o.tools).toEqual([]);
        expect(o.prompt).toContain('独立只读失败复核');
        return finish({ decision: 'CONTINUE', evidence: '有可用日志', nextStep: '检查缓存索引' });
      }
      expect(o.prompt).toContain('检查缓存索引');
      expect(o.sandbox).toBe('workspace-write');
      expect(o.tools?.map((t) => t.name)).toContain('workbench_ask_user');
      return finish(completed);
    });
    const t = create(f);
    await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW');
    expect(script.count()).toBe(5);
    expect(f.w.snapshot(f.project.id).locks).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('recovers a truncated final response without starting a new worktree', async () => {
  const f = await fixture();
  try {
    const script = await scripted(f, async (o, n, finish) => {
      if (!n)
        return {
          ...finish({}),
          status: 'failed',
          error: { message: 'Incomplete response: max_output_tokens' },
        };
      expect(o.prompt).toContain('仅补齐简短报告');
      return finish(completed);
    });
    const t = create(f);
    await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW');
    expect(script.count()).toBe(2);
    expect(new Set(history(f, t.id).map((r) => r.workspaceId)).size).toBe(1);
  } finally {
    await f.close();
  }
});

import {
  batchChecks,
  validateActionReport,
  type ExecutionReport,
} from '../apps/server/src/modules/execution-policy.js';
it('only supersedes failures on a later passing rerun of the same batch command', () => {
  const ok = { command: 'check', result: 'PASSED' as const, details: 'ok' };
  const fail = { ...ok, result: 'FAILED' as const, details: 'bad probe' };
  const report: ExecutionReport = {
    outcome: 'COMPLETED',
    summary: 'done',
    diagnostics: [],
    remaining: [],
    tests: [fail, ok],
  };
  const rerun = batchChecks(report);
  expect(rerun.tests).toEqual([ok]);
  expect(rerun.diagnostics[0]).toContain('bad probe');
  for (const tests of [
    [ok, fail],
    [fail, { ...ok, command: 'other' }],
    [{ ...fail, result: 'NOT_RUN' as const }, ok],
  ]) {
    expect(validateActionReport(batchChecks({ ...report, tests }), 'TARGETED', true).outcome).toBe(
      'FAILED',
    );
  }
  expect(batchChecks(report, ['other']).outcome).toBe('FAILED');
});

it('interrupts runaway output, preserves edits and repairs only the report in a fresh read-only turn', async () => {
  const f = await fixture();
  try {
    let interrupts = 0;
    const script = await scripted(f, async (o, n, finish) => {
      if (!n) {
        await writeFile(join(o.cwd, 'preserved.txt'), 'unchanged');
        o.onEvent({
          method: 'item/completed',
          params: { item: { type: 'commandExecution', command: 'browser check', exitCode: 0 } },
        });
        o.onEvent({
          method: 'item/agentMessage/delta',
          params: { itemId: 'final', delta: '{"summary":"broken' },
        });
        for (let i = 0; i < 5000; i++)
          o.onEvent({
            method: 'item/agentMessage/delta',
            params: { itemId: 'final', delta: '                    \n\n' },
          });
        expect(o.discardOutput?.()).toBe(true);
        return { ...finish({}), status: 'interrupted', text: '' };
      }
      expect(o.threadId).toBeUndefined();
      expect(o.sandbox).toBe('read-only');
      expect(o.networkAccess).toBe(false);
      expect(o.tools).toEqual([]);
      expect(o.prompt).toContain('仅补齐简短报告');
      expect(o.prompt).toContain('browser check');
      expect(o.prompt).toContain('broken');
      expect(await readFile(join(o.cwd, 'preserved.txt'), 'utf8')).toBe('unchanged');
      return finish(completed);
    });
    script.runtime.interrupt = async () => {
      interrupts++;
    };
    const t = create(f);
    await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW');
    const rows = history(f, t.id);
    expect(rows).toHaveLength(2);
    expect(rows[0].output.length).toBeLessThan(1500);
    expect(rows[1].resumeContext?.reportOnly).toBe(true);
    expect(interrupts).toBe(1);
  } finally {
    await f.close();
  }
});
it('does not loop or deliver when the repair also fails', async () => {
  const f = await fixture();
  try {
    const script = await scripted(f, async (_o, _n, finish) => ({
      ...finish({}),
      text: 'bad'.repeat(30000),
    }));
    const t = create(f);
    await until(() => f.w.tasks.ticket(t.id).status === 'FAILED');
    expect(script.count()).toBe(2);
  } finally {
    await f.close();
  }
});

it.each(['mapped', 'missing', 'changed'])(
  'reviews a rejected reconstructed Ticket report once (%s)',
  async (mode) => {
    const f = await fixture();
    try {
      const failed = {
        command: 'node --test a b',
        result: 'FAILED',
        details: 'b failed; fixed then ran separately',
      };
      const script = await scripted(f, async (o, n, finish) => {
        if (!n) {
          await writeFile(join(o.cwd, 'result.txt'), 'done');
          return { ...finish({}), text: 'malformed' };
        }
        if (n === 1) {
          expect(o.sandbox).toBe('read-only');
          return finish({ ...completed, tests: [failed, ...completed.tests] });
        }
        expect(n).toBe(2);
        expect(o.prompt).toContain('仅继续收尾');
        expect(o.prompt).toContain(failed.command);
        expect(o.threadId).toBeUndefined();
        if (mode === 'changed') await writeFile(join(o.cwd, 'result.txt'), 'changed');
        return finish({
          ...completed,
          tests: [{ command: 'node --test b', result: 'PASSED', details: 'fixed fixture' }],
          rechecks: [
            {
              failedCommand: failed.command,
              passedCommands: [mode === 'missing' ? 'not checked' : 'node --test b'],
              reason: 'a passed in first run, b verified after fixture repair',
            },
          ],
        });
      });
      const ticket = create(f);
      await until(() => ['REVIEW', 'FAILED'].includes(f.w.tasks.ticket(ticket.id).status), 10000);
      expect(script.count()).toBe(3);
      expect(f.w.tasks.ticket(ticket.id).status).toBe(mode === 'mapped' ? 'REVIEW' : 'FAILED');
      const rows = history(f, ticket.id);
      expect(rows[1]?.report?.tests).toContainEqual(failed);
      // Legacy versions persisted a terminal snapshot instead of continuing.
      const repaired = rows[1]!;
      const legacy = {
        ...repaired,
        status: 'FAILED' as const,
        resumeContext: { ...repaired.resumeContext, snapshot: repaired.report?.git },
      };
      expect(rejectedRepair(legacy)).toBe(true);
      expect(completedReport(legacy)?.tests).toContainEqual(failed);
      expect(rejectedRepair({ ...legacy, resumeContext: { reportOnly: true } })).toBe(false);
      if (mode === 'mapped')
        expect(rows[2]?.report?.diagnostics).toContainEqual(
          expect.stringContaining(failed.command),
        );
      else expect(f.w.tasks.ticket(ticket.id).currentResultId).toBeFalsy();
    } finally {
      await f.close();
    }
  },
);
