import { it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { messages, runs, conversations } from '@workbench/database';
import { id, stamp } from '@workbench/core';
import { fixture, until } from './helpers.js';
import Fastify from 'fastify';
import { registerRoutes } from '../apps/server/src/routes.js';

it('acknowledges sending without waiting for the model and deduplicates retried client message IDs', async () => {
  const f = await fixture();
  const app = Fastify();
  registerRoutes(app, f.w);
  try {
    const conversation = f.w.snapshot(f.project.id).conversations[0]!;
    const clientMessageId = id();
    const payload = { content: 'WAIT_ONCE', clientMessageId };
    const send = () =>
      app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/messages`,
        payload,
      });
    const first = await send();
    expect(first.statusCode).toBe(200);
    expect(first.json().status).toBe('RUNNING');
    const again = await send();
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(first.json().id);
    expect(f.store.db.select().from(messages).all()).toHaveLength(2);
    expect(f.store.db.select().from(runs).all()).toHaveLength(1);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/conversations/${conversation.id}/messages`,
          payload: { content: 'different', clientMessageId },
        })
      ).statusCode,
    ).toBe(409);
    await f.w.agents.interruptChat(conversation.id);
    await until(
      () =>
        f.store.db.select().from(messages).where(eq(messages.id, first.json().id)).get()?.status ===
        'INTERRUPTED',
    );
    expect((await send()).json().id).toBe(first.json().id);
    const otherId = id();
    f.store.db
      .insert(conversations)
      .values({ id: otherId, projectId: f.project.id, title: 'Other', ...stamp() })
      .run();
    expect(
      (await app.inject({ method: 'POST', url: `/api/conversations/${otherId}/messages`, payload }))
        .statusCode,
    ).toBe(409);
    expect(f.store.db.select().from(runs).all()).toHaveLength(1);
  } finally {
    await app.close();
    await f.close();
  }
});

it('stops the current chat Turn, keeps busy until terminal confirmation and allows another message', async () => {
  const f = await fixture();
  try {
    const conversation = f.w.snapshot(f.project.id).conversations[0]!;
    const reply = (await f.w.agents.chat(conversation.id, 'WAIT_ONCE'))!;
    await until(() => (f.instances[0]?.active.size ?? 0) > 0);
    expect(await f.w.agents.interruptChat(conversation.id)).toEqual({ interruptRequested: true });
    expect(await f.w.agents.interruptChat(conversation.id)).toEqual({ interruptRequested: true });
    await expect(f.w.agents.chat(conversation.id, 'too early')).rejects.toThrow('正在回答');
    await until(
      () =>
        f.store.db.select().from(messages).where(eq(messages.id, reply.id)).get()?.status ===
        'INTERRUPTED',
    );
    expect(
      f.store.db.select().from(messages).where(eq(messages.id, reply.id)).get()?.content,
    ).toContain('回复已停止');
    const next = (await f.w.agents.chat(conversation.id, 'hello'))!;
    await until(
      () =>
        f.store.db.select().from(messages).where(eq(messages.id, next.id)).get()?.status ===
        'COMPLETED',
    );
    expect(await f.w.agents.interruptChat(conversation.id)).toEqual({ interruptRequested: false });
  } finally {
    await f.close();
  }
});

it('a stop requested before the Runtime starts is delivered once the Turn ID arrives', async () => {
  const f = await fixture();
  try {
    const conversation = f.w.snapshot(f.project.id).conversations[0]!;
    const reply = (await f.w.agents.chat(conversation.id, 'WAIT_ONCE'))!;
    expect(await f.w.agents.interruptChat(conversation.id)).toEqual({ interruptRequested: true });
    await until(
      () =>
        f.store.db.select().from(messages).where(eq(messages.id, reply.id)).get()?.status ===
        'INTERRUPTED',
    );
  } finally {
    await f.close();
  }
});

it('chat interruption only affects its Conversation and leaves the Developer running', async () => {
  const f = await fixture();
  try {
    const conversation = f.w.snapshot(f.project.id).conversations[0]!;
    const other = id();
    f.store.db
      .insert(conversations)
      .values({ id: other, projectId: f.project.id, title: 'Other', ...stamp() })
      .run();
    const ticket = f.w.tasks.createTicket(f.project.id, {
      title: 'WAIT',
      description: 'WAIT',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(
      () =>
        f.w.tasks.ticket(ticket.id).status === 'IN_PROGRESS' &&
        (f.instances[0]?.active.size ?? 0) > 0,
    );
    const reply = (await f.w.agents.chat(conversation.id, 'WAIT_ONCE'))!;
    await until(() => f.instances[0]!.active.size === 2);
    expect(await f.w.agents.interruptChat(other)).toEqual({ interruptRequested: false });
    await f.w.agents.interruptChat(conversation.id);
    await until(
      () =>
        f.store.db.select().from(messages).where(eq(messages.id, reply.id)).get()?.status ===
        'INTERRUPTED',
    );
    expect(f.w.tasks.ticket(ticket.id).status).toBe('IN_PROGRESS');
    expect(f.instances[0]!.active.size).toBe(1);
    expect(
      f.store.db
        .select()
        .from(runs)
        .all()
        .find((r) => r.ticketId === ticket.id && r.role === 'DEVELOPER')?.status,
    ).toBe('RUNNING');
  } finally {
    await f.close();
  }
});
