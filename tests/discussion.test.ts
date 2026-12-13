import { it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { tickets, runs, jobs } from '@workbench/database';
import { emit, stamp } from '@workbench/core';
import { fixture, until } from './helpers.js';
import { ticketDiscussion, addTicketComment } from '../apps/server/src/modules/discussion.js';
import { createApp } from '../apps/server/src/app.js';

it('Ticket discussion retains feedback, versioned Monitor replies and Developer results beyond the snapshot window', async () => {
  const f = await fixture();
  try {
    f.w.tasks.onTicketCreated = undefined;
    const ticket = f.w.tasks.createTicket(f.project.id, { title: '反馈', description: '实现功能' });
    const other = f.w.tasks.createTicket(f.project.id, {
      title: '另一个',
      description: '不应混入',
    });
    f.store.db.update(tickets).set({ status: 'ANALYZING' }).where(eq(tickets.id, ticket.id)).run();
    const first = f.w.tasks.savePlan(ticket.id, {
      summary: '初始方案',
      steps: ['实现'],
      risks: [],
      affectedFiles: [],
    });
    // Keep causal order distinct even on a fast in-memory database.
    await new Promise((r) => setTimeout(r, 5));
    f.w.tasks.requestChanges(ticket.id, '请补充空输入校验');
    for (let i = 0; i < 150; i++)
      emit(f.store.db, f.project.id, 'run.updated', { ticketId: ticket.id, index: i });
    await new Promise((r) => setTimeout(r, 5));
    f.store.db.update(tickets).set({ status: 'ANALYZING' }).where(eq(tickets.id, ticket.id)).run();
    const next = f.w.tasks.savePlan(ticket.id, {
      summary: '已回应修改意见，补充空输入校验',
      steps: ['添加校验'],
      risks: [],
      affectedFiles: ['input.ts'],
    });
    const saved = addTicketComment(f.store.db, ticket.id, '验收时检查键盘操作');
    addTicketComment(f.store.db, other.id, '不属于当前 Ticket 的评论');
    f.store.db
      .insert(runs)
      .values({
        id: 'developer-result',
        projectId: f.project.id,
        ticketId: ticket.id,
        role: 'DEVELOPER',
        status: 'COMPLETED',
        startedAt: Date.now(),
        finishedAt: Date.now(),
        ...stamp(),
        report: {
          summary: '已实现校验',
          tests: [{ command: 'pnpm test', result: 'PASSED', details: '2 passed' }],
        },
      })
      .run();
    const discussion = ticketDiscussion(f.store.db, ticket.id);
    expect(discussion.map((e) => e.kind)).toEqual([
      'PLAN',
      'CHANGES_REQUESTED',
      'PLAN',
      'COMMENT',
      'EXECUTION',
    ]);
    expect(discussion.filter((e) => e.kind === 'PLAN').map((e) => e.planId)).toEqual([
      first.id,
      next.id,
    ]);
    expect(discussion.find((e) => e.id === saved.id)?.body).toBe('验收时检查键盘操作');
    expect(discussion.at(-1)?.body).toContain('pnpm test — PASSED：2 passed');
    expect(discussion.at(-1)?.body).toContain('已实现校验');
    expect(f.w.tasks.ticket(ticket.id).executionAuthorization).toBe('REQUIRES_APPROVAL');
    expect(f.w.tasks.ticket(ticket.id).status).toBe('AWAITING_APPROVAL');
    expect(f.store.db.select().from(jobs).all()).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('Monitor receives this Ticket feedback even after many unrelated events and replies without authorizing development', async () => {
  const f = await fixture();
  const feedback = '请补充空输入校验';
  let prompt = '';
  try {
    const ticket = f.w.tasks.createTicket(f.project.id, { title: '修订', description: '实现' });
    await until(() => f.w.tasks.ticket(ticket.id).status === 'AWAITING_APPROVAL');
    f.w.tasks.onTicketCreated = undefined;
    f.w.tasks.requestChanges(ticket.id, feedback);
    for (let i = 0; i < 150; i++)
      emit(f.store.db, f.project.id, 'run.updated', { ticketId: ticket.id });
    // Capture the real Monitor prompt through the controlled runtime.
    const runtime = f.instances[0]!;
    const original = runtime.run.bind(runtime);
    runtime.run = async (options) => {
      if (options.role === 'MONITOR') prompt = options.prompt;
      return original(options);
    };
    f.w.agents.analyze(ticket.id);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'AWAITING_APPROVAL');
    expect(prompt).toContain(feedback);
    expect(
      ticketDiscussion(f.store.db, ticket.id).filter((e) => e.author === 'MONITOR'),
    ).toHaveLength(2);
    expect(f.w.tasks.ticket(ticket.id).executionAuthorization).toBe('REQUIRES_APPROVAL');
  } finally {
    await f.close();
  }
});

it('discussion API persists ordinary comments without running agents, validates content and rejects missing tickets', async () => {
  const { app, workbench, store } = await createApp({
    databasePath: ':memory:',
    scheduling: false,
  });
  try {
    store.db
      .insert((await import('@workbench/database')).projects)
      .values({
        id: 'p',
        name: 'P',
        repositoryPath: '/tmp/discussion',
        repositoryKey: '/tmp/discussion/.git',
        defaultBranch: 'main',
        ...stamp(),
      })
      .run();
    workbench.tasks.onTicketCreated = undefined;
    const ticket = workbench.tasks.createTicket('p', {
      title: 'Comment',
      description: 'Analysis only',
    });
    expect((await app.inject(`/api/tickets/missing/discussion`)).statusCode).toBe(404);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/tickets/missing/comments',
          payload: { body: 'hello' },
        })
      ).statusCode,
    ).toBe(404);
    for (const payload of [
      { body: '  ' },
      { body: 'x'.repeat(10001) },
      { body: '开发', author: 'DEVELOPER' },
    ])
      expect(
        (await app.inject({ method: 'POST', url: `/api/tickets/${ticket.id}/comments`, payload }))
          .statusCode,
      ).toBe(400);
    const result = await app.inject({
      method: 'POST',
      url: `/api/tickets/${ticket.id}/comments`,
      payload: { body: ' **请检查** ' },
    });
    expect(result.statusCode).toBe(200);
    const entries = (await app.inject(`/api/tickets/${ticket.id}/discussion`)).json();
    expect(entries).toMatchObject([{ author: 'USER', kind: 'COMMENT', body: '**请检查**' }]);
    expect(store.db.select().from(runs).all()).toHaveLength(0);
    expect(store.db.select().from(jobs).all()).toHaveLength(0);
    expect(workbench.tasks.ticket(ticket.id).executionAuthorization).toBe('REQUIRES_APPROVAL');
  } finally {
    await app.close();
  }
});
