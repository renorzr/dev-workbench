import { it, expect } from 'vitest';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { jobs, runs, tickets, projectClaims, events } from '@workbench/database';
import type { TurnResult } from '@workbench/runtime-adapter';
import { fixture, until } from './helpers.js';
import { registerRoutes } from '../apps/server/src/routes.js';

async function interaction(live = false) {
  const f = await fixture();
  const app = Fastify();
  registerRoutes(app, f.w);
  const runtime = await f.w.runtimes.start(f.project.id);
  const original = runtime.run.bind(runtime);
  let stop!: () => void;
  const interrupted = new Promise<void>((resolve) => {
    stop = resolve;
  });
  const threadId = randomUUID(),
    turnId = randomUUID();
  runtime.interrupt = async (thread, turn) => {
    expect([thread, turn]).toEqual([threadId, turnId]);
    stop();
  };
  runtime.run = async (options): Promise<TurnResult> => {
    if (!options.prompt.includes('cancel-this-question')) return original(options);
    options.onThread(threadId);
    options.onTurn(turnId);
    void options
      .onRequest({
        id: 17,
        method: 'item/tool/call',
        params: {
          tool: 'workbench_ask_user',
          callId: 'question',
          arguments: { question: '请给出需要调查的提交。' },
        },
      })
      .catch(() => {});
    if (live) await interrupted;
    return {
      threadId,
      turnId,
      status: live ? 'interrupted' : 'completed',
      error: null,
      text: JSON.stringify({
        outcome: 'BLOCKED',
        summary: '需要提交信息',
        tests: [],
        remaining: [],
        diagnostics: [],
      }),
    };
  };
  const action = f.w.tasks.createAction(f.project.id, {
    description: 'cancel-this-question',
    executionMode: 'READ_ONLY',
    type: 'INVESTIGATION',
  });
  await until(
    () =>
      f.w.tasks.action(action.id).status === 'BLOCKED' &&
      (live ||
        (!!f.store.db.select().from(runs).get()?.finishedAt &&
          !!f.store.db.select().from(runs).get()?.report)),
  );
  const ticket = f.w.tasks.ticket(f.w.tasks.action(action.id).interactionTicketId!);
  const job = f.store.db.select().from(jobs).where(eq(jobs.targetId, action.id)).get()!;
  const post = (url: string) => app.inject({ method: 'POST', url, payload: {} });
  return {
    ...f,
    post,
    action,
    ticket,
    job,
    stop,
    async close() {
      stop();
      await app.close();
      await f.close();
    },
  };
}

it.each([true, false])(
  'cancelling an interaction cancels only its linked action, live=%s',
  async (live) => {
    const f = await interaction(live);
    try {
      const other = f.w.tasks.createAction(f.project.id, {
        description: 'WAIT_ONCE unrelated writer',
        type: 'COMMAND',
        executionMode: 'ISOLATED_WRITE',
      });
      await until(() => f.instances.some((r) => r.active.size > 0));
      const url = '/api/tickets/' + f.ticket.id + '/cancel';
      expect((await f.post(url)).statusCode).toBe(200);
      await until(() => f.w.tasks.action(f.action.id).status === 'CANCELLED');
      expect(f.w.tasks.ticket(f.ticket.id)).toMatchObject({
        status: 'CANCELLED',
        pendingQuestion: null,
      });
      expect(f.w.tasks.job(f.job.id)).toMatchObject({ status: 'CANCELLED', activeKey: null });
      expect((await f.post(url)).statusCode).toBe(200);
      expect(f.w.tasks.action(other.id).status).toBe('RUNNING');
      expect(f.instances[0]?.alive).toBe(true);
      expect(f.store.db.select().from(projectClaims).get()?.jobId).not.toBe(f.job.id);
      expect(
        f.store.db.select().from(events).where(eq(events.type, 'job.cancelled')).all(),
      ).toHaveLength(1);
    } finally {
      await f.close();
    }
  },
);

it('closes a stopped historical action whose interaction ticket was already cancelled', async () => {
  const f = await interaction();
  try {
    f.store.db
      .update(tickets)
      .set({ status: 'CANCELLED' })
      .where(eq(tickets.id, f.ticket.id))
      .run();
    f.store.db
      .update(runs)
      .set({ report: null, resumeContext: { runtimeRecovery: { confirmedStopped: true } } })
      .where(eq(runs.jobId, f.job.id))
      .run();
    const result = await f.post('/api/actions/' + f.action.id + '/cancel');
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ status: 'CANCELLED', activeKey: null, error: null });
    expect(f.w.tasks.ticket(f.ticket.id).pendingQuestion).toBeNull();
  } finally {
    await f.close();
  }
});

it('keeps both sides blocked until shutdown is confirmed', async () => {
  const f = await interaction();
  try {
    f.store.db
      .update(runs)
      .set({ resumeContext: { runtimeRecovery: { confirmedStopped: false } } })
      .where(eq(runs.jobId, f.job.id))
      .run();
    expect((await f.post('/api/tickets/' + f.ticket.id + '/cancel')).statusCode).toBe(409);
    expect(f.w.tasks.action(f.action.id).status).toBe('BLOCKED');
    expect(f.w.tasks.job(f.job.id).activeKey).toBe('ACTION:' + f.action.id);
    expect(f.w.tasks.ticket(f.ticket.id).status).toBe('BLOCKED');
  } finally {
    await f.close();
  }
});

it('an earlier question cannot cancel a different run', async () => {
  const f = await interaction();
  try {
    f.store.db
      .update(tickets)
      .set({ pendingQuestion: { ...f.ticket.pendingQuestion!, runId: randomUUID() } })
      .where(eq(tickets.id, f.ticket.id))
      .run();
    expect((await f.post('/api/tickets/' + f.ticket.id + '/cancel')).statusCode).toBe(200);
    expect(f.w.tasks.action(f.action.id).status).toBe('BLOCKED');
    expect(f.w.tasks.job(f.job.id).status).toBe('BLOCKED');
  } finally {
    await f.close();
  }
});

it('rejects a late reply during cancellation and closes the live question from the Action side', async () => {
  const f = await interaction(true);
  try {
    const runtime = f.instances[0]!;
    runtime.interrupt = async () => {};
    expect((await f.post('/api/actions/' + f.action.id + '/cancel')).statusCode).toBe(200);
    expect(f.w.tasks.job(f.job.id).status).toBe('INTERRUPTING');
    expect(() => f.w.agents.respond(f.ticket.id, f.ticket.pendingQuestion!.id, 'late')).toThrow(
      /无法再答复/,
    );
    f.stop();
    await until(() => f.w.tasks.ticket(f.ticket.id).status === 'CANCELLED');
    expect(f.w.tasks.job(f.job.id).status).toBe('CANCELLED');
  } finally {
    await f.close();
  }
});
