import { expect, it, vi } from 'vitest';
import { id, stamp } from '@workbench/core';
import { conversations, messages, runs, executionEvents } from '@workbench/database';
import { eq } from 'drizzle-orm';
import { fixture, TestRuntime, until } from './helpers.js';
import { consultAssistant } from '../apps/server/src/modules/assistant-evidence.js';
import { ticketDiscussion } from '../apps/server/src/modules/discussion.js';
import { executionActivities } from '@workbench/shared/execution-log';
import { executionLogPage } from '../apps/server/src/modules/history.js';

const path = '/archive/backup-366/';
const question = (callId: string) => ({
  id: callId,
  method: 'item/tool/call',
  params: {
    tool: 'workbench_ask_user',
    callId,
    arguments: { question: '请提供版本 366 备份路径及清单，勿提供密钥。' },
  },
});

for (const mode of ['found', 'invented', 'escalate']) {
  it('consults the original batch conversation before blocking Developer: ' + mode, async () => {
    const messageId = id();
    const lookup = vi.fn();
    let response: unknown;
    const f = await fixture(async (opts) => {
      if (opts.role !== 'DEVELOPER') return;
      response = await opts.onRequest(question('one'));
      if (mode === 'escalate') await opts.onRequest(question('two'));
    });
    try {
      const projectId = f.project.id;
      const conversationId = f.w.snapshot(projectId).conversations[0].id;
      const db = f.store.db;
      db.insert(messages)
        .values({
          id: messageId,
          conversationId,
          projectId,
          role: 'assistant',
          content: '已备份至 ' + path,
          status: 'RUNNING',
          ...stamp(),
        })
        .run();
      const draft = f.w.tasks.proposeTickets(projectId, messageId, {
        tickets: [{ key: 'backup', title: '导入备份', description: '核验版本 366', dependsOn: [] }],
      });
      db.update(messages).set({ status: 'COMPLETED' }).where(eq(messages.id, messageId)).run();
      const other = id();
      db.insert(conversations)
        .values({ id: other, projectId, title: '其他对话', ...stamp() })
        .run();
      for (let i = 0; i < 9; i++)
        db.insert(messages)
          .values({
            id: id(),
            conversationId: i ? conversationId : other,
            projectId,
            role: 'assistant',
            content: i ? '无关回复' : 'other-private-chat',
            status: 'COMPLETED',
            ...stamp(),
          })
          .run();
      const runtime = await f.w.runtimes.start(projectId);
      const original = runtime.run.bind(runtime);
      runtime.run = async (opts) => {
        if (!opts.evidenceOnly) return original(opts);
        lookup(opts);
        return {
          threadId: id(),
          turnId: id(),
          status: 'completed',
          error: null,
          text: JSON.stringify({
            decision: 'FACT',
            messageId,
            quote: mode === 'invented' ? '/invented/path' : path,
          }),
        };
      };
      const [ticket] = f.w.tasks.createTicketsFromDraft(
        conversationId,
        messageId,
        draft.id,
        'AUTHORIZED',
      );
      if (mode !== 'found') {
        await until(() => !!f.w.tasks.ticket(ticket.id).pendingQuestion);
        const q = f.w.tasks.ticket(ticket.id).pendingQuestion!;
        expect(q.params.callId).toBe(mode === 'invented' ? 'one' : 'two');
        f.w.agents.respond(ticket.id, q.id, '用户补充');
      }
      await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
      expect(lookup).toHaveBeenCalledTimes(1);
      const opts = lookup.mock.calls[0][0];
      expect(opts).toMatchObject({
        role: 'ASSISTANT',
        sandbox: 'read-only',
        networkAccess: false,
        tools: [],
      });
      expect(opts.threadId).toBeUndefined();
      expect(opts.prompt).toContain(path);
      expect(opts.prompt).not.toContain('other-private-chat');
      expect(JSON.stringify(response)).toContain(mode === 'invented' ? '用户补充' : path);
      const evidence = db
        .select()
        .from(executionEvents)
        .where(eq(executionEvents.type, 'workbench/assistantEvidence'))
        .all();
      expect(evidence).toHaveLength(mode === 'invented' ? 0 : 1);
      if (mode === 'found') {
        expect(f.w.tasks.ticket(ticket.id).pendingQuestion).toBeNull();
        const log = executionLogPage(db, evidence[0].runId, 0, 200);
        expect(executionActivities(log.events, 'COMPLETED')).toContainEqual(
          expect.objectContaining({ title: 'Assistant 核对来源对话', output: path }),
        );
        expect(ticketDiscussion(db, ticket.id).some((e) => e.kind === 'ANSWER')).toBe(false);
        expect(db.select().from(runs).where(eq(runs.role, 'DEVELOPER')).all()).toHaveLength(1);
      }
    } finally {
      await f.close();
    }
  });
}

it('interrupts only the consultation on cancellation and falls back to the user', async () => {
  const rt = new TestRuntime();
  const interrupt = vi.spyOn(rt, 'interrupt');
  const controller = new AbortController();
  rt.run = async (opts) => {
    opts.onThread('lookup');
    opts.onTurn('turn');
    return new Promise(() => {});
  };
  const result = consultAssistant(
    { task: 'test', replies: [] },
    'path?',
    rt,
    '/',
    null,
    controller.signal,
  );
  controller.abort();
  await expect(result).resolves.toBeUndefined();
  expect(interrupt).toHaveBeenCalledWith('lookup', 'turn');
});

it('does not consult saved facts to obtain approval', async () => {
  const rt = new TestRuntime();
  const run = vi.spyOn(rt, 'run');
  expect(
    await consultAssistant(
      { task: 'test', replies: [] },
      '请授权删除原目录',
      rt,
      '/',
      null,
      new AbortController().signal,
    ),
  ).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
});
