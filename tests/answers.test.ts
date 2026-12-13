import { it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { events, executionEvents, jobs, runs, tickets } from '@workbench/database';
import { emit } from '@workbench/core';
import { fixture, until, TestRuntime } from './helpers.js';
import { Workbench } from '../apps/server/src/workbench.js';
import { backfillTicketAnswers, recordTicketAnswer } from '../apps/server/src/modules/answers.js';
import { ticketDiscussion } from '../apps/server/src/modules/discussion.js';
import { executionLogPage, ticketTimeline } from '../apps/server/src/modules/history.js';
import { executionActivities } from '../apps/web/src/execution-log.js';

async function endedQuestion() {
  const prompts: string[] = [];
  const f = await fixture(async (options) => {
    if (options.role === 'DEVELOPER') prompts.push(options.prompt);
  });
  const runtime = await f.w.runtimes.start(f.project.id);
  const original = runtime.run.bind(runtime);
  let first = true;
  runtime.run = async (options) => {
    if (options.role !== 'DEVELOPER' || !first) return original(options);
    first = false;
    const threadId = randomUUID(),
      turnId = randomUUID();
    options.onThread(threadId);
    options.onTurn(turnId);
    const run = f.store.db
      .select()
      .from(runs)
      .all()
      .find((r) => r.role === 'DEVELOPER' && r.status === 'RUNNING')!;
    f.store.db
      .update(tickets)
      .set({
        pendingQuestion: {
          id: 'ended-question',
          method: 'item/tool/call',
          params: { question: '使用哪个搜索服务？' },
          runId: run.id,
          instanceId: runtime.instanceId,
          resolved: false,
        },
      })
      .where(eq(tickets.id, run.ticketId!))
      .run();
    return {
      threadId,
      turnId,
      status: 'completed',
      error: null,
      text: JSON.stringify({
        outcome: 'BLOCKED',
        summary: '等待搜索服务答复',
        tests: [],
        remaining: ['获取答复'],
        diagnostics: [],
      }),
    };
  };
  const ticket = f.w.tasks.createTicket(f.project.id, {
    title: 'Answer then continue',
    description: 'Use the supplied service',
    executionAuthorization: 'AUTHORIZED',
  });
  await until(
    () =>
      f.w.tasks.ticket(ticket.id).status === 'BLOCKED' &&
      f.w.snapshot(f.project.id).locks.length === 0,
  );
  const question = f.w.tasks.ticket(ticket.id).pendingQuestion!;
  const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === ticket.id)!;
  return { ...f, ticket, question, job, prompts };
}

it('an answer to an ended Turn automatically resumes the same authorized Job/Thread/Workspace, supplies the answer and appears once in all three histories', async () => {
  const f = await endedQuestion();
  try {
    const original = f.store.db.select().from(runs).where(eq(runs.id, f.question.runId)).get()!;
    const answer = '就用 Codex 原生搜索服务';
    expect(f.w.agents.respond(f.ticket.id, f.question.id, answer)).toMatchObject({
      resumed: false,
      resumePending: true,
    });
    expect(
      f.w.agents.respond(f.ticket.id, f.question.id, 'duplicate must not overwrite'),
    ).toMatchObject({ alreadyAnswered: true });
    await until(() => f.w.tasks.ticket(f.ticket.id).status === 'REVIEW');
    const history = f.store.db
      .select()
      .from(runs)
      .all()
      .filter((r) => r.role === 'DEVELOPER');
    expect(history).toHaveLength(2);
    expect(history[1]).toMatchObject({
      jobId: f.job.id,
      threadId: original.threadId,
      workspaceId: original.workspaceId,
      previousRunId: original.id,
    });
    expect(f.prompts[0]).toContain(answer);
    expect(f.prompts[0]).toContain('不要重复询问已回答的问题');
    expect(f.w.snapshot(f.project.id).jobs).toHaveLength(1);
    expect(f.w.tasks.job(f.job.id).error).toBeNull();
    const discussion = ticketDiscussion(f.store.db, f.ticket.id).filter((e) => e.kind === 'ANSWER');
    expect(discussion).toHaveLength(1);
    expect(discussion[0]?.body).toContain(answer);
    const timeline = ticketTimeline(f.store.db, f.ticket.id).filter(
      (e) => e.type === 'ticket.answered',
    );
    expect(timeline).toHaveLength(1);
    expect(timeline[0]?.payload).toMatchObject({
      question: '使用哪个搜索服务？',
      answer,
      runId: original.id,
    });
    const log = executionLogPage(f.store.db, original.id, 0, 200);
    const answers = executionActivities(log.events, 'BLOCKED').filter((a) => a.kind === 'answer');
    expect(answers).toHaveLength(1);
    expect(answers[0]?.output).toContain(answer);
    expect(f.w.tasks.ticket(f.ticket.id).pendingQuestion?.answer).toBe(answer);
  } finally {
    await f.close();
  }
});

it('live answers retain the running Turn and writer rather than starting a replacement Job', async () => {
  const f = await fixture(async (options) => {
    if (options.role === 'DEVELOPER')
      await options.onRequest({
        id: 1,
        method: 'item/tool/call',
        params: {
          tool: 'workbench_ask_user',
          callId: 'live-question',
          arguments: { question: '使用哪个端口？' },
        },
      });
  });
  try {
    const ticket = f.w.tasks.createTicket(f.project.id, {
      title: 'Live answer',
      description: 'Configure port',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => Boolean(f.w.tasks.ticket(ticket.id).pendingQuestion));
    const q = f.w.tasks.ticket(ticket.id).pendingQuestion!;
    expect(f.w.agents.respond(ticket.id, q.id, '4310')).toMatchObject({ resumed: true });
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
    expect(
      f.store.db
        .select()
        .from(runs)
        .all()
        .filter((r) => r.role === 'DEVELOPER'),
    ).toHaveLength(1);
    expect(ticketDiscussion(f.store.db, ticket.id).filter((e) => e.kind === 'ANSWER')).toHaveLength(
      1,
    );
    expect(
      executionLogPage(f.store.db, q.runId, 0, 200).events.filter(
        (e) => e.type === 'workbench/userAnswer',
      ),
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it('a saved answer survives reopening the coordinator before the resume is dispatched', async () => {
  const f = await endedQuestion();
  let replacement: Workbench | undefined;
  try {
    f.w.tasks.onQueued = undefined;
    f.w.agents.respond(f.ticket.id, f.question.id, 'persisted answer');
    await f.w.close();
    let prompt = '';
    replacement = new Workbench(
      f.store.db,
      f.root,
      () => {},
      () =>
        new TestRuntime(async (options) => {
          if (options.role === 'DEVELOPER') prompt = options.prompt;
        }),
    );
    await replacement.start();
    await until(() => replacement!.tasks.ticket(f.ticket.id).status === 'REVIEW');
    expect(prompt).toContain('persisted answer');
    expect(
      ticketDiscussion(f.store.db, f.ticket.id).filter((e) => e.kind === 'ANSWER'),
    ).toHaveLength(1);
  } finally {
    await replacement?.close();
    await f.close();
  }
});

it('changed workspace checks prevent automatic execution and expose a recovery reason without losing the answer', async () => {
  const f = await endedQuestion();
  try {
    const workspace = f.w
      .snapshot(f.project.id)
      .workspaces.find((w) => w.id === f.job.workspaceId)!;
    await writeFile(join(workspace.path, 'outside-change.txt'), 'changed after the Turn ended');
    f.w.agents.respond(f.ticket.id, f.question.id, 'saved before review');
    await until(() =>
      Boolean(f.w.tasks.job(f.job.id).error?.startsWith('答复已保存，自动恢复未完成')),
    );
    expect(f.w.tasks.job(f.job.id).status).toBe('BLOCKED');
    expect(f.prompts).toHaveLength(0);
    expect(
      ticketDiscussion(f.store.db, f.ticket.id).find((e) => e.kind === 'ANSWER')?.body,
    ).toContain('saved before review');
    expect(
      ticketTimeline(f.store.db, f.ticket.id).some((e) => e.type === 'ticket.answer_resume_failed'),
    ).toBe(true);
  } finally {
    await f.close();
  }
});

it('answers do not restore execution authorization that the user has revoked', async () => {
  const f = await endedQuestion();
  try {
    f.store.db
      .update(tickets)
      .set({ executionAuthorization: 'REQUIRES_APPROVAL' })
      .where(eq(tickets.id, f.ticket.id))
      .run();
    f.w.agents.respond(f.ticket.id, f.question.id, 'answer without new authorization');
    await f.w.scheduler.pump(f.project.id);
    expect(f.w.tasks.job(f.job.id).status).toBe('BLOCKED');
    expect(f.prompts).toHaveLength(0);
    expect(
      ticketDiscussion(f.store.db, f.ticket.id).filter((e) => e.kind === 'ANSWER'),
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it.each(['PAUSED', 'CANCELLED'] as const)(
  'answering does not override an explicit %s state',
  async (status) => {
    const f = await endedQuestion();
    try {
      f.store.db.update(jobs).set({ status }).where(eq(jobs.id, f.job.id)).run();
      f.store.db.update(tickets).set({ status }).where(eq(tickets.id, f.ticket.id)).run();
      f.w.agents.respond(f.ticket.id, f.question.id, 'saved without restarting');
      await f.w.scheduler.pump(f.project.id);
      expect(f.w.tasks.job(f.job.id).status).toBe(status);
      expect(f.w.tasks.ticket(f.ticket.id).status).toBe(status);
      expect(f.prompts).toHaveLength(0);
      expect(
        ticketDiscussion(f.store.db, f.ticket.id).filter((e) => e.kind === 'ANSWER'),
      ).toHaveLength(1);
    } finally {
      await f.close();
    }
  },
);

it('waits for another project writer without interrupting it and resumes automatically when it releases the project', async () => {
  const f = await endedQuestion();
  try {
    const action = f.w.tasks.createAction(f.project.id, { description: 'WAIT another writer' });
    await until(() => f.w.tasks.action(action.id).status === 'RUNNING');
    const busy = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === action.id)!;
    f.w.agents.respond(f.ticket.id, f.question.id, 'resume when the writer finishes');
    await f.w.scheduler.pump(f.project.id);
    expect(f.w.tasks.job(busy.id).status).toBe('RUNNING');
    expect(f.w.tasks.job(f.job.id).status).toBe('BLOCKED');
    await f.w.scheduler.cancel(f.project.id, busy.id);
    await until(() => f.w.tasks.ticket(f.ticket.id).status === 'REVIEW');
    expect(f.prompts.some((p) => p.includes('resume when the writer finishes'))).toBe(true);
  } finally {
    await f.close();
  }
});

it('legacy answered questions are backfilled idempotently at their original answer time and successive answers remain separate', async () => {
  const f = await endedQuestion();
  try {
    f.w.tasks.onQueued = undefined;
    const old = emit(f.store.db, f.project.id, 'ticket.updated', {
      ticketId: f.ticket.id,
      answered: true,
      resumed: false,
    });
    const answeredAt = old.createdAt - 1000;
    f.store.db.update(events).set({ createdAt: answeredAt }).where(eq(events.id, old.id)).run();
    f.store.db
      .update(tickets)
      .set({ pendingQuestion: { ...f.question, resolved: true, answer: 'legacy answer' } })
      .where(eq(tickets.id, f.ticket.id))
      .run();
    backfillTicketAnswers(f.store.db);
    backfillTicketAnswers(f.store.db);
    const second = {
      ...f.question,
      id: 'second-question',
      resolved: true,
      answer: 'second answer',
      answeredAt: answeredAt + 500,
    };
    recordTicketAnswer(f.store.db, f.w.tasks.ticket(f.ticket.id), second);
    const history = ticketDiscussion(f.store.db, f.ticket.id).filter((e) => e.kind === 'ANSWER');
    expect(history).toHaveLength(2);
    expect(history[0]?.createdAt).toBe(answeredAt);
    expect(history[0]?.body).toContain('legacy answer');
    expect(history[1]?.body).toContain('second answer');
    expect(
      f.store.db
        .select()
        .from(executionEvents)
        .all()
        .filter((e) => e.type === 'workbench/userAnswer'),
    ).toHaveLength(2);
  } finally {
    await f.close();
  }
});
