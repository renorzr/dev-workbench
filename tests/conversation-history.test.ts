import { it, expect } from 'vitest';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { messages, conversations, agentThreads } from '@workbench/database';
import { id, stamp } from '@workbench/core';
import { fixture, until } from './helpers.js';
import { registerRoutes } from '../apps/server/src/routes.js';

it('pages tied message timestamps in insertion order and scopes cursors to their conversation', async () => {
  const f = await fixture();
  const app = Fastify();
  registerRoutes(app, f.w);
  try {
    const projectId = f.project.id;
    const conversationId = f.w.snapshot(projectId).conversations[0]!.id;
    const other = id();
    f.store.db
      .insert(conversations)
      .values({ id: other, projectId, ...stamp() })
      .run();
    const rows = Array.from({ length: 67 }, (_, i) => ({
      projectId,
      conversationId,
      id: id(),
      createdAt: 100,
      updatedAt: 100,
      role: 'user',
      content: String(i),
    }));
    f.store.db.insert(messages).values(rows).run();
    const url = `/api/conversations/${conversationId}/messages?limit=30`;
    let page = (await app.inject(url)).json();
    expect(page.messages).toHaveLength(30);
    expect(page.messages[0].content).toBe('37');
    const collected = [...page.messages];
    for (const length of [30, 7]) {
      expect(page.hasMore).toBe(true);
      page = (await app.inject(url + '&before=' + page.messages[0].id)).json();
      expect(page.messages).toHaveLength(length);
      collected.unshift(...page.messages);
    }
    expect(page.hasMore).toBe(false);
    expect(collected.map((m) => m.id)).toEqual(rows.map((m) => m.id));
    expect(
      (await app.inject(`/api/conversations/${other}/messages?before=${rows[0]!.id}`)).statusCode,
    ).toBe(404);
  } finally {
    await app.close();
    await f.close();
  }
});

it('resumes only the Codex session of the selected conversation and ignores legacy shared threads', async () => {
  const prompts: string[] = [];
  const f = await fixture(async (options) => {
    prompts.push(options.prompt);
  });
  try {
    const projectId = f.project.id;
    const a = f.w.snapshot(projectId).conversations[0]!.id;
    const b = id();
    f.store.db
      .insert(conversations)
      .values({ id: b, projectId, ...stamp() })
      .run();
    const send = async (conversationId: string, content: string) => {
      const reply = (await f.w.agents.chat(conversationId, content))!;
      await until(
        () =>
          f.store.db.select().from(messages).where(eq(messages.id, reply.id)).get()?.status ===
          'COMPLETED',
      );
      return f.store.db.select().from(agentThreads).all().at(-1)!;
    };
    const legacy = await send(a, 'OnlyAlpha');
    f.store.db.update(agentThreads).set({ conversationId: null }).run();
    const first = await send(a, 'AlphaAgain');
    const second = await send(b, 'OnlyBravo');
    expect(first.threadId).not.toBe(legacy.threadId);
    expect(second.threadId).not.toBe(first.threadId);
    expect(prompts[1]).toContain('OnlyAlpha');
    expect(prompts[2]).not.toContain('OnlyAlpha');
    await send(a, 'ReturnAlpha');
    expect(prompts[3]).not.toContain('OnlyBravo');
    const threads = f.w
      .snapshot(projectId)
      .runs.filter((r) => r.role === 'ASSISTANT')
      .map((r) => r.threadId);
    expect(threads.filter((t) => t === first.threadId)).toHaveLength(2);
    expect(threads.filter((t) => t === second.threadId)).toHaveLength(1);
  } finally {
    await f.close();
  }
});
