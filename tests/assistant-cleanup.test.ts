import { expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { messages, executionEvents } from '@workbench/database';
import { fixture, until } from './helpers.js';

it('exposes scoped query and start tools to Assistant without creating a job and deduplicates starts', async () => {
  const results: any[] = [];
  let starts = 0;
  const f = await fixture(async (options) => {
    if (options.role !== 'ASSISTANT') return;
    expect(options.tools?.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['workbench_get_cleanup', 'workbench_start_cleanup']),
    );
    expect(options.prompt).toContain('本轮用户明确要求清理或回收');
    const call = (tool: string, callId: string, args = {}) =>
      options.onRequest({
        id: callId,
        method: 'item/tool/call',
        params: { tool, callId, arguments: args },
      });
    results.push(await call('workbench_get_cleanup', 'query'));
    results.push(await call('workbench_start_cleanup', 'start'));
    results.push(await call('workbench_start_cleanup', 'start'));
    results.push(await call('workbench_get_cleanup', 'queued'));
    await expect(
      call('workbench_start_cleanup', 'bad-scope', { projectId: 'another-project' }),
    ).rejects.toThrow();
  });
  try {
    f.w.cleanup.onQueued = () => {
      starts++;
    };
    const c = f.w.snapshot(f.project.id).conversations[0]!;
    const reply = await f.w.agents.chat(c.id, '查一下资源清理状态，然后现在清理项目资源');
    await until(
      () =>
        f.store.db.select().from(messages).where(eq(messages.id, reply!.id)).get()?.status ===
        'COMPLETED',
    );
    const body = (result: any) => JSON.parse(result.contentItems[0].text);
    expect(body(results[0])).toMatchObject({
      artifactRetention: 'CURRENT_AND_PREVIOUS',
      autoCleanupEnabled: true,
      queued: false,
    });
    expect(body(results[1])).toEqual({ queued: true });
    expect(results[1]).toEqual(results[2]);
    expect(body(results[3]).queued).toBe(true);
    expect(starts).toBe(1);
    expect(f.w.snapshot(f.project.id).jobs).toHaveLength(0);
    expect(f.w.snapshot(f.project.id).actions).toHaveLength(0);
    expect(
      f.store.db
        .select()
        .from(executionEvents)
        .all()
        .filter((event) => event.type === 'tool.completed'),
    ).toHaveLength(3);
    await f.w.cleanup.process(f.project.id);
    expect(f.w.cleanup.detail(f.project.id).queued).toBe(false);
  } finally {
    await f.close();
  }
});
