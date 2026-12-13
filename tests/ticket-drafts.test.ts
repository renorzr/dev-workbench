import { it, expect, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { messages, tickets } from '@workbench/database';
import { id, stamp } from '@workbench/core';
import { fixture, until } from './helpers.js';

it.each(['workbench_propose_ticket', 'workbench_create_ticket'])(
  '%s only proposes a draft even if a model claims AUTHORIZED or the user says directly develop',
  async (tool) => {
    const f = await fixture(async (options) => {
      if (options.role === 'ASSISTANT')
        await options.onRequest({
          id: 42,
          method: 'item/tool/call',
          params: {
            tool,
            callId: 'proposal',
            arguments: {
              title: 'Repair aircraft',
              description: '修复涂装和窗户缝隙，并验证显示效果。',
              executionAuthorization: 'AUTHORIZED',
            },
          },
        });
    });
    try {
      const c = f.w.snapshot(f.project.id).conversations[0]!;
      const response = await f.w.agents.chat(c.id, '直接开发这个修复');
      await until(
        () =>
          f.store.db.select().from(messages).where(eq(messages.id, response!.id)).get()?.status ===
          'COMPLETED',
      );
      const message = f.store.db
        .select()
        .from(messages)
        .where(eq(messages.id, response!.id))
        .get()!;
      expect(message.ticketDraft).toMatchObject({
        title: 'Repair aircraft',
        ticketId: null,
        executionAuthorization: null,
      });
      expect(f.w.snapshot(f.project.id).tickets).toHaveLength(0);
      expect(f.w.snapshot(f.project.id).jobs).toHaveLength(0);
      expect(f.w.snapshot(f.project.id).runs.map((r) => r.role)).toEqual(['ASSISTANT']);
    } finally {
      await f.close();
    }
  },
);

async function draftFixture() {
  const f = await fixture();
  f.w.tasks.onTicketCreated = undefined;
  f.w.tasks.onQueued = undefined;
  const conversation = f.w.snapshot(f.project.id).conversations[0]!,
    messageId = id();
  f.store.db
    .insert(messages)
    .values({
      id: messageId,
      projectId: f.project.id,
      conversationId: conversation.id,
      role: 'assistant',
      content: '草稿已整理，请选择创建方式。',
      status: 'RUNNING',
      ...stamp(),
    })
    .run();
  const draft = f.w.tasks.proposeTicket(f.project.id, messageId, {
    title: 'Prepared title',
    description: 'Prepared concise description',
  });
  return {
    ...f,
    conversation,
    messageId,
    draft,
    complete() {
      f.store.db
        .update(messages)
        .set({ status: 'COMPLETED' })
        .where(eq(messages.id, messageId))
        .run();
    },
  };
}
it('creates directly from stored draft only after click, without calling Assistant again, and retries cannot escalate authorization', async () => {
  const f = await draftFixture();
  try {
    const created = vi.fn();
    f.w.tasks.onTicketCreated = created;
    expect(() =>
      f.w.tasks.createTicketFromDraft(f.conversation.id, f.messageId, f.draft.id, 'AUTHORIZED'),
    ).toThrow('等待 Assistant');
    f.complete();
    const first = f.w.tasks.createTicketFromDraft(
      f.conversation.id,
      f.messageId,
      f.draft.id,
      'REQUIRES_APPROVAL',
    );
    const retried = f.w.tasks.createTicketFromDraft(
      f.conversation.id,
      f.messageId,
      f.draft.id,
      'AUTHORIZED',
    );
    expect(retried.id).toBe(first.id);
    expect(retried.executionAuthorization).toBe('REQUIRES_APPROVAL');
    expect(first.title).toBe(f.draft.title);
    expect(first.description).toBe(f.draft.description);
    expect(created).toHaveBeenCalledTimes(1);
    expect(f.w.snapshot(f.project.id).runs).toHaveLength(0);
    expect(f.w.snapshot(f.project.id).tickets).toHaveLength(1);
    expect(
      f.store.db.select().from(messages).where(eq(messages.id, f.messageId)).get()?.ticketDraft
        ?.ticketId,
    ).toBe(first.id);
  } finally {
    await f.close();
  }
});
it('authorized creation is chosen by the click and only runs after Monitor has prepared a plan', async () => {
  const f = await draftFixture();
  try {
    f.complete();
    const ticket = f.w.tasks.createTicketFromDraft(
      f.conversation.id,
      f.messageId,
      f.draft.id,
      'AUTHORIZED',
    );
    expect(ticket.executionAuthorization).toBe('AUTHORIZED');
    expect(f.w.snapshot(f.project.id).jobs).toHaveLength(0);
    f.store.db.update(tickets).set({ status: 'ANALYZING' }).where(eq(tickets.id, ticket.id)).run();
    f.w.tasks.savePlan(ticket.id, {
      summary: 'Plan',
      steps: ['Implement'],
      risks: [],
      affectedFiles: [],
    });
    expect(f.w.tasks.ticket(ticket.id).status).toBe('QUEUED');
  } finally {
    await f.close();
  }
});
it('does not allow cross-conversation, stale, or failed drafts to be consumed', async () => {
  const f = await draftFixture();
  try {
    f.complete();
    expect(() =>
      f.w.tasks.createTicketFromDraft(
        'different-conversation',
        f.messageId,
        f.draft.id,
        'AUTHORIZED',
      ),
    ).toThrow('消息');
    expect(() =>
      f.w.tasks.createTicketFromDraft(f.conversation.id, f.messageId, 'stale', 'AUTHORIZED'),
    ).toThrow('草稿');
    f.store.db.update(messages).set({ status: 'FAILED' }).where(eq(messages.id, f.messageId)).run();
    expect(() =>
      f.w.tasks.createTicketFromDraft(f.conversation.id, f.messageId, f.draft.id, 'AUTHORIZED'),
    ).toThrow('等待 Assistant');
    expect(f.w.snapshot(f.project.id).tickets).toHaveLength(0);
  } finally {
    await f.close();
  }
});
