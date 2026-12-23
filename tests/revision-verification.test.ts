import { it, expect, vi } from 'vitest';
import { fixture, until } from './helpers.js';
import { ticketVerificationContext } from '../apps/server/src/modules/revision-verification.js';
import { addTicketComment } from '../apps/server/src/modules/discussion.js';
import { emit } from '@workbench/core';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';

it('plans and executes targeted revisions against the same delivered evidence and current feedback', async () => {
  const f = await fixture();
  try {
    const runtime = await f.w.runtimes.start(f.project.id);
    const original = runtime.run.bind(runtime);
    const prompts: string[] = [];
    vi.spyOn(runtime, 'run').mockImplementation(async (options) => {
      prompts.push(options.prompt);
      const result = await original(options);
      if (options.role === 'DEVELOPER' && prompts.length > 2)
        await writeFile(join(options.cwd, 'result.txt'), 'revised');
      return result;
    });
    const t = f.w.tasks.createTicket(f.project.id, {
      title: '地勤测试',
      description: '逐场核对昼夜实景',
      executionAuthorization: 'AUTHORIZED',
    });
    const current = () => f.w.tasks.ticket(t.id);
    await until(() => current().status === 'REVIEW');
    const first = current().currentResultId!;
    const delivery = f.w
      .snapshot(f.project.id)
      .runs.find((r) => r.ticketId === t.id && r.role === 'DEVELOPER')!;
    expect(prompts).toHaveLength(2);
    for (const p of prompts) {
      expect(p).toContain('首次交付：');
      expect(p).not.toContain('返修增量验收');
    }
    f.w.tasks.requestChanges(t.id, '车辆突然消失，检查同车连续性');
    await until(() => current().status === 'REVIEW' && current().currentResultId !== first);
    expect(prompts).toHaveLength(4);
    for (const p of prompts.slice(2)) {
      expect(p).toContain('返修增量验收');
      expect(p).toContain('车辆突然消失，检查同车连续性');
      expect(p).toContain(delivery.id);
      expect(p).toContain('controlled runtime');
      expect(p).toContain('全部受影响实例');
      expect(p).toContain('本轮明确要求逐项验证的必须逐项完成');
    }
    expect(ticketVerificationContext(f.store.db, current())).not.toContain('车辆突然消失');
  } finally {
    await f.close();
  }
});
it('isolates review rounds, withdrawn requests and scope changes even after long discussion', async () => {
  const f = await fixture();
  try {
    const t = f.w.tasks.createTicket(f.project.id, {
      title: 'scope',
      description: 'repeatable',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW');
    const ticket = f.w.tasks.ticket(t.id);
    const db = f.store.db;
    emit(db, t.projectId, 'ticket.changes_withdrawn', { ticketId: t.id, feedback: 'withdrawn' });
    emit(db, t.projectId, 'ticket.changes_requested', {
      ticketId: t.id,
      reviewResultId: 'unrelated',
      feedback: 'unrelated',
    });
    expect(ticketVerificationContext(db, ticket)).not.toContain('返修增量验收');
    emit(db, t.projectId, 'ticket.changes_requested', {
      ticketId: t.id,
      reviewResultId: ticket.currentResultId,
      feedback: 'confirm continuity',
    });
    for (let i = 0; i < 52; i++) addTicketComment(db, t.id, 'discussion ' + i);
    const context = ticketVerificationContext(db, ticket);
    expect(context).toContain('返修增量验收');
    expect(context).toContain('confirm continuity');
    expect(context).toContain('discussion 51');
    expect(context).not.toMatch(/unrelated|withdrawn/);
    for (const testScope of ['NONE', 'MINIMAL', 'FULL'] as const)
      expect(ticketVerificationContext(db, { ...ticket, testScope })).not.toContain('返修增量验收');
  } finally {
    await f.close();
  }
});
