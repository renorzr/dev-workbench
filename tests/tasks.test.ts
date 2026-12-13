import { it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  openDatabase,
  projects,
  tickets,
  jobs,
  approvals,
  outbox,
  workspaces,
} from '@workbench/database';
import { stamp, assertTicketTransition } from '@workbench/core';
import { Tasks } from '../apps/server/src/modules/tasks.js';
const content = {
  summary: '实现导出',
  steps: ['实现接口', '测试'],
  risks: [],
  affectedFiles: ['src/export.ts'],
};
function setup() {
  const store = openDatabase(':memory:');
  store.db
    .insert(projects)
    .values({
      id: 'p',
      name: 'P',
      repositoryPath: '/tmp/p',
      repositoryKey: '/tmp/p/.git',
      defaultBranch: 'main',
      ...stamp(),
    })
    .run();
  store.db
    .insert(workspaces)
    .values({
      id: 'w',
      projectId: 'p',
      path: '/tmp/p',
      branch: 'main',
      baseCommit: 'abc',
      kind: 'PRIMARY',
      ...stamp(),
    })
    .run();
  return { ...store, tasks: new Tasks(store.db) };
}
it('M3 binds approval to current plan and atomically enqueues it once', () => {
  const s = setup();
  try {
    const t = s.tasks.createTicket('p', { title: 'export', description: 'build export' });
    s.db.update(tickets).set({ status: 'ANALYZING' }).where(eq(tickets.id, t.id)).run();
    const plan = s.tasks.savePlan(t.id, content);
    expect(s.tasks.ticket(t.id).status).toBe('AWAITING_APPROVAL');
    expect(s.db.select().from(jobs).all()).toHaveLength(0);
    const first = s.tasks.approve(t.id, plan.id),
      second = s.tasks.approve(t.id, plan.id);
    expect(first.id).toBe(second.id);
    expect(s.db.select().from(approvals).all()).toHaveLength(1);
    expect(s.db.select().from(outbox).all().length).toBeGreaterThan(0);
    s.tasks.requestChanges(t.id, '增加校验');
    s.db.update(tickets).set({ status: 'ANALYZING' }).where(eq(tickets.id, t.id)).run();
    const next = s.tasks.savePlan(t.id, { ...content, steps: ['增加校验'] });
    expect(next.version).toBe(2);
    expect(() => s.tasks.approve(t.id, plan.id)).toThrow('方案已更新');
    expect(s.tasks.ticket(t.id).status).toBe('QUEUED');
  } finally {
    s.close();
  }
});
it('M3 authorized Ticket needs no extra scope or manual plan approval', () => {
  const s = setup();
  try {
    const t = s.tasks.createTicket('p', {
      title: 'direct',
      description: 'do it',
      executionAuthorization: 'AUTHORIZED',
    });
    s.db.update(tickets).set({ status: 'ANALYZING' }).where(eq(tickets.id, t.id)).run();
    s.tasks.savePlan(t.id, content);
    expect(s.tasks.ticket(t.id).status).toBe('QUEUED');
    expect(s.db.select().from(approvals).get()?.source).toBe('TICKET_AUTHORIZATION');
    expect(() => assertTicketTransition('DONE', 'IN_PROGRESS')).toThrow();
  } finally {
    s.close();
  }
});
it('M4 Action targets a project workspace and enters the shared queue without a plan', () => {
  const s = setup();
  try {
    const a = s.tasks.createAction('p', { description: 'run tests' });
    expect(a.workspaceId).toBe('w');
    expect(s.db.select().from(jobs).get()?.jobType).toBe('ACTION');
    expect(() =>
      s.tasks.createAction('p', { description: 'wrong workspace', workspaceId: 'other' }),
    ).toThrow('工作区');
  } finally {
    s.close();
  }
});
