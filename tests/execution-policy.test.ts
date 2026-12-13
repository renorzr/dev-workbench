import { it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { runs, jobs, locks, projectClaims, approvals, tickets } from '@workbench/database';
import type { RunOptions, TurnResult } from '@workbench/runtime-adapter';
import { fixture, until } from './helpers.js';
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

it('a failed report without diagnosis gets a follow-up; an evidenced failure stops as FAILED and is not requeued', async () => {
  const f = await fixture();
  try {
    const script = await scripted(f, async (options, round, finish) =>
      finish(
        round === 0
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
    expect(script.count()).toBe(2);
    const all = history(f, ticket.id);
    expect(all[1]?.report?.diagnostics).toHaveLength(1);
    const job = f.store.db.select().from(jobs).get()!;
    expect(job.activeKey).toBeNull();
    f.w.scheduler.pump(f.project.id);
    await new Promise((r) => setTimeout(r, 50));
    expect(script.count()).toBe(2);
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
