import { it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  messages,
  tickets,
  jobs,
  runs,
  ticketResults,
  ticketDependencies,
  workspaces,
  projectClaims,
} from '@workbench/database';
import { id, stamp } from '@workbench/core';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, until, repo, TestRuntime } from './helpers.js';
import { Dependencies } from '../apps/server/src/modules/dependencies.js';
import { git } from '../apps/server/src/infrastructure/git.js';
import { Workbench } from '../apps/server/src/workbench.js';

function prepareBatch(f: Awaited<ReturnType<typeof fixture>>, items: unknown[]) {
  const conversationId = f.w.snapshot(f.project.id).conversations[0]!.id;
  const messageId = id();
  f.store.db
    .insert(messages)
    .values({
      id: messageId,
      projectId: f.project.id,
      conversationId,
      role: 'assistant',
      content: '',
      status: 'RUNNING',
      ...stamp(),
    })
    .run();
  const draft = f.w.tasks.proposeTickets(f.project.id, messageId, { tickets: items });
  f.store.db.update(messages).set({ status: 'COMPLETED' }).where(eq(messages.id, messageId)).run();
  return { conversationId, messageId, draft };
}
const item = (key: string, dependsOn: string[] = []) => ({
  key,
  title: key,
  description: `DEPENDENCY_${key}`,
  dependsOn,
});

it('a model can propose a batch but cannot create or authorize any Ticket', async () => {
  const f = await fixture(async (options) => {
    if (options.role === 'ASSISTANT')
      await options.onRequest({
        id: 1,
        method: 'item/tool/call',
        params: {
          tool: 'workbench_propose_tickets',
          callId: 'batch',
          arguments: {
            tickets: [item('A'), item('B', ['A']), item('C', ['A', 'B'])],
            executionAuthorization: 'AUTHORIZED',
          },
        },
      });
  });
  try {
    const c = f.w.snapshot(f.project.id).conversations[0]!;
    const reply = await f.w.agents.chat(c.id, '直接做这三个需求');
    await until(
      () =>
        f.store.db.select().from(messages).where(eq(messages.id, reply!.id)).get()?.status ===
        'COMPLETED',
    );
    const batch = f.store.db.select().from(messages).where(eq(messages.id, reply!.id)).get()!
      .ticketDraftBatch!;
    expect(batch.tickets).toHaveLength(3);
    expect(batch.executionAuthorization).toBeNull();
    expect(f.w.snapshot(f.project.id).tickets).toHaveLength(0);
    expect(f.w.snapshot(f.project.id).runs.map((r) => r.role)).toEqual(['ASSISTANT']);
  } finally {
    await f.close();
  }
});

it('batch click is atomic, persistent and idempotent without escalating authorization', async () => {
  const f = await fixture();
  try {
    f.w.tasks.onTicketCreated = undefined;
    const { conversationId, messageId, draft } = prepareBatch(f, [item('A'), item('B', ['A'])]);
    const first = f.w.tasks.createTicketsFromDraft(
      conversationId,
      messageId,
      draft.id,
      'REQUIRES_APPROVAL',
    );
    const again = f.w.tasks.createTicketsFromDraft(
      conversationId,
      messageId,
      draft.id,
      'AUTHORIZED',
    );
    expect(again.map((t) => t.id)).toEqual(first.map((t) => t.id));
    expect(again.map((t) => t.executionAuthorization)).toEqual([
      'REQUIRES_APPROVAL',
      'REQUIRES_APPROVAL',
    ]);
    expect(f.store.db.select().from(ticketDependencies).all()).toMatchObject([
      { ticketId: first[1]!.id, dependsOnId: first[0]!.id },
    ]);
    expect(f.w.snapshot(f.project.id).runs).toHaveLength(0);
    expect(() =>
      f.w.tasks.createTicketsFromDraft('wrong', messageId, draft.id, 'AUTHORIZED'),
    ).toThrow();
    expect(() =>
      f.w.tasks.createTicketsFromDraft(conversationId, messageId, 'stale', 'AUTHORIZED'),
    ).toThrow('草稿');

    const other = f.w.tasks.createTicket(f.project.id, {
      title: 'Existing',
      description: 'existing',
    });
    const next = prepareBatch(f, [item('C', [other.id])]);
    f.store.db
      .update(tickets)
      .set({ purpose: 'INTERACTION' })
      .where(eq(tickets.id, other.id))
      .run();
    expect(() =>
      f.w.tasks.createTicketsFromDraft(
        next.conversationId,
        next.messageId,
        next.draft.id,
        'AUTHORIZED',
      ),
    ).toThrow('研发');
    expect(f.w.snapshot(f.project.id).tickets).toHaveLength(3); // No partial C remains.
    expect(
      f.store.db.select().from(messages).where(eq(messages.id, next.messageId)).get()!
        .ticketDraftBatch!.tickets[0]!.ticketId,
    ).toBeNull();
  } finally {
    await f.close();
  }
});

it('rejects duplicate keys, missing references, self dependencies, cycles and cross-project dependencies', async () => {
  const f = await fixture();
  try {
    f.w.tasks.onTicketCreated = undefined;
    for (const items of [
      [item('A'), item('A')],
      [item('A', ['A'])],
      [item('A', ['B']), item('B', ['A'])],
      [item('A', ['missing'])],
    ])
      expect(() => prepareBatch(f, items)).toThrow();
    const other = await f.w.projects.create({
      name: 'Other',
      repositoryPath: await repo(f.root, 'other'),
      deploymentMode: 'NONE',
    });
    const foreign = f.w.tasks.createTicket(other.id, { title: 'Foreign', description: 'foreign' });
    expect(() => prepareBatch(f, [item('A', [foreign.id])])).toThrow('同一项目');
    expect(() =>
      f.w.tasks.createTicket(f.project.id, {
        title: 'Invalid',
        description: 'invalid',
        dependsOn: [foreign.id],
      }),
    ).toThrow('同一项目');
    const a = f.w.tasks.createTicket(f.project.id, { title: 'A', description: 'a' });
    const b = f.w.tasks.createTicket(f.project.id, {
      title: 'B',
      description: 'b',
      dependsOn: [a.id],
    });
    expect(() => f.w.tasks.updateDependencies(a.id, [b.id])).toThrow('循环');
    expect(new Dependencies(f.store.db).edges(a.id)).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('runs A → B → C with actual uncommitted upstream code, fixed versions and no main/index mutation', async () => {
  const order: string[] = [];
  const f = await fixture(async (options) => {
    if (options.role !== 'DEVELOPER') return;
    if (options.prompt.includes('DEPENDENCY_A')) {
      order.push('A');
      await writeFile(join(options.cwd, 'a.txt'), 'upstream A\n');
    }
    if (options.prompt.includes('DEPENDENCY_B')) {
      expect(await readFile(join(options.cwd, 'a.txt'), 'utf8')).toBe('upstream A\n');
      order.push('B');
      await writeFile(join(options.cwd, 'b.txt'), 'upstream B\n');
    }
    if (options.prompt.includes('DEPENDENCY_C')) {
      expect(await readFile(join(options.cwd, 'a.txt'), 'utf8')).toBe('upstream A\n');
      expect(await readFile(join(options.cwd, 'b.txt'), 'utf8')).toBe('upstream B\n');
      order.push('C');
    }
  });
  try {
    const mainHead = await git(f.repositoryPath, ['rev-parse', 'HEAD']);
    const d = prepareBatch(f, [item('A'), item('B', ['A']), item('C', ['A', 'B'])]);
    const created = f.w.tasks.createTicketsFromDraft(
      d.conversationId,
      d.messageId,
      d.draft.id,
      'AUTHORIZED',
    );
    await until(() => created.every((t) => f.w.tasks.ticket(t.id).status === 'REVIEW'), 10000);
    expect(order).toEqual(['A', 'B', 'C']);
    const dependency = new Dependencies(f.store.db);
    const a = dependency.result(f.w.tasks.ticket(created[0]!.id).currentResultId!);
    const b = dependency.result(f.w.tasks.ticket(created[1]!.id).currentResultId!);
    const c = dependency.result(f.w.tasks.ticket(created[2]!.id).currentResultId!);
    expect(c.inputs).toEqual({ [a.ticketId]: a.id, [b.ticketId]: b.id });
    const source = f.store.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, a.workspaceId))
      .get()!;
    expect(await git(source.path, ['status', '--porcelain'])).toContain('?? a.txt');
    expect(await git(source.path, ['diff', '--cached'])).toBe('');
    expect(await git(source.path, ['rev-parse', 'HEAD'])).toBe(mainHead);
    expect(await git(f.repositoryPath, ['rev-parse', 'HEAD'])).toBe(mainHead);
    expect(await git(f.repositoryPath, ['status', '--porcelain'])).toBe('');
    expect(f.w.snapshot(f.project.id).locks).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('merges multiple independent upstream results and retains both sets of files', async () => {
  const f = await fixture(async (options) => {
    if (options.role !== 'DEVELOPER') return;
    if (options.prompt.includes('DEPENDENCY_A')) await writeFile(join(options.cwd, 'a.txt'), 'A');
    if (options.prompt.includes('DEPENDENCY_B')) await writeFile(join(options.cwd, 'b.txt'), 'B');
    if (options.prompt.includes('DEPENDENCY_C')) {
      expect(await readFile(join(options.cwd, 'a.txt'), 'utf8')).toBe('A');
      expect(await readFile(join(options.cwd, 'b.txt'), 'utf8')).toBe('B');
    }
  });
  try {
    const d = prepareBatch(f, [item('A'), item('B'), item('C', ['A', 'B'])]);
    const created = f.w.tasks.createTicketsFromDraft(
      d.conversationId,
      d.messageId,
      d.draft.id,
      'AUTHORIZED',
    );
    await until(() => created.every((t) => f.w.tasks.ticket(t.id).status === 'REVIEW'), 10000);
    expect(new Dependencies(f.store.db).details(created[2]!.id)).toMatchObject({
      ready: true,
      stale: false,
    });
  } finally {
    await f.close();
  }
});

it('an unsatisfied dependency cannot take a writer or block unrelated work, and readiness does not grant authorization', async () => {
  const f = await fixture();
  try {
    const parent = f.w.tasks.createTicket(f.project.id, { title: 'Parent', description: 'parent' });
    const child = f.w.tasks.createTicket(f.project.id, {
      title: 'Child',
      description: 'child',
      dependsOn: [parent.id],
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => f.w.tasks.ticket(child.id).status === 'QUEUED');
    expect(f.w.scheduler.claim(f.project.id)).toBeNull();
    expect(f.store.db.select().from(projectClaims).all()).toHaveLength(0);
    const unrelated = f.w.tasks.createAction(f.project.id, {
      description: 'unrelated maintenance',
    });
    await until(() => f.w.tasks.action(unrelated.id).status === 'COMPLETED');
    expect(f.w.tasks.ticket(child.id).status).toBe('QUEUED');
    const current = f.w.tasks.ticket(parent.id);
    f.w.tasks.approve(parent.id, current.currentPlanId!);
    await until(() => f.w.tasks.ticket(child.id).status === 'REVIEW', 10000);
    const unapproved = f.w.tasks.createTicket(f.project.id, {
      title: 'Only analyze',
      description: 'analyze',
      dependsOn: [parent.id],
    });
    await until(() => f.w.tasks.ticket(unapproved.id).status === 'AWAITING_APPROVAL');
    expect(
      f.w.snapshot(f.project.id).jobs.filter((j) => j.targetId === unapproved.id),
    ).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('upstream failure keeps dependents pending; reopening the scheduler preserves the wait', async () => {
  const f = await fixture();
  let restarted: Workbench | undefined;
  try {
    const parent = f.w.tasks.createTicket(f.project.id, {
      title: 'REPORT_BLOCKED',
      description: 'REPORT_BLOCKED',
      executionAuthorization: 'AUTHORIZED',
    });
    const child = f.w.tasks.createTicket(f.project.id, {
      title: 'Child',
      description: 'child',
      dependsOn: [parent.id],
      executionAuthorization: 'AUTHORIZED',
    });
    await until(
      () =>
        f.w.tasks.ticket(parent.id).status === 'FAILED' &&
        f.w.tasks.ticket(child.id).status === 'QUEUED',
    );
    const childJob = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === child.id)!;
    await f.w.close();
    restarted = new Workbench(
      f.store.db,
      f.root,
      () => {},
      () => new TestRuntime(),
    );
    await restarted.start();
    await restarted.scheduler.pump(f.project.id);
    expect(restarted.tasks.job(childJob.id).status).toBe('PENDING');
    expect(
      restarted
        .snapshot(f.project.id)
        .runs.filter((r) => r.ticketId === child.id && r.role === 'DEVELOPER'),
    ).toHaveLength(0);
    const action = restarted.tasks.createAction(f.project.id, { description: 'independent' });
    await until(() => restarted!.tasks.action(action.id).status === 'COMPLETED');
  } finally {
    if (restarted) await restarted.close();
    await f.close();
  }
});

it('upstream rework marks old downstream results stale and refreshes them in a new worktree without discarding old changes', async () => {
  let version = 1;
  const f = await fixture(async (options) => {
    if (options.role !== 'DEVELOPER') return;
    if (options.prompt.includes('DEPENDENCY_A'))
      await writeFile(join(options.cwd, 'a.txt'), String(version));
    if (options.prompt.includes('DEPENDENCY_B'))
      expect(await readFile(join(options.cwd, 'a.txt'), 'utf8')).toBe(String(version));
  });
  try {
    const d = prepareBatch(f, [item('A'), item('B', ['A'])]);
    const [a, b] = f.w.tasks.createTicketsFromDraft(
      d.conversationId,
      d.messageId,
      d.draft.id,
      'AUTHORIZED',
    );
    await until(() => f.w.tasks.ticket(b!.id).status === 'REVIEW', 10000);
    const previous = (await f.w.scheduler.diff(b!.id)).workspace!;
    const oldResult = f.w.tasks.ticket(b!.id).currentResultId;
    version = 2;
    f.w.tasks.requestChanges(a!.id, 'Update upstream');
    await until(() => f.w.tasks.ticket(a!.id).status === 'REVIEW', 10000);
    expect(new Dependencies(f.store.db).details(b!.id).stale).toBe(true);
    expect(() => f.w.tasks.updateDependencies(b!.id, [])).toThrow('开始开发');
    f.w.tasks.requestChanges(b!.id, 'Use new upstream');
    await until(() => f.w.tasks.ticket(b!.id).status === 'REVIEW', 10000);
    expect(f.w.tasks.ticket(b!.id).currentResultId).not.toBe(oldResult);
    const next = (await f.w.scheduler.diff(b!.id)).workspace!;
    expect(next.id).not.toBe(previous.id);
    expect(await readFile(join(previous.path, 'a.txt'), 'utf8')).toBe('1');
    expect(await readFile(join(next.path, 'a.txt'), 'utf8')).toBe('2');
    expect(new Dependencies(f.store.db).details(b!.id).stale).toBe(false);
  } finally {
    await f.close();
  }
});

it('an unresolved integration cannot finish; diagnostic continuation resolves conflicts inside the downstream branch', async () => {
  let downstreamCalls = 0;
  const f = await fixture(async (options) => {
    if (options.role !== 'DEVELOPER') return;
    if (options.prompt.includes('DEPENDENCY_A'))
      await writeFile(join(options.cwd, 'README.md'), 'upstream A\n');
    if (options.prompt.includes('DEPENDENCY_B'))
      await writeFile(join(options.cwd, 'README.md'), 'upstream B\n');
    if (options.prompt.includes('DEPENDENCY_C')) {
      downstreamCalls++;
      if (downstreamCalls === 1) return;
      await writeFile(join(options.cwd, 'README.md'), 'upstream A and B\n');
      await git(options.cwd, ['add', 'README.md']);
      await git(options.cwd, ['commit', '-m', 'Resolve dependency integration']);
    }
  });
  try {
    const d = prepareBatch(f, [item('A'), item('B'), item('C', ['A', 'B'])]);
    const created = f.w.tasks.createTicketsFromDraft(
      d.conversationId,
      d.messageId,
      d.draft.id,
      'AUTHORIZED',
    );
    const c = created[2]!;
    await until(() => f.w.tasks.ticket(c.id).status === 'REVIEW', 10000);
    expect(downstreamCalls).toBe(2);
    expect(
      f.w.snapshot(f.project.id).runs.some((r) => r.ticketId === c.id && r.status === 'CONTINUED'),
    ).toBe(true);
    expect(
      f.store.db.select().from(ticketResults).where(eq(ticketResults.ticketId, c.id)).all(),
    ).toHaveLength(1);
    const workspace = (await f.w.scheduler.diff(c.id)).workspace!;
    expect(await readFile(join(workspace.path, 'README.md'), 'utf8')).toBe('upstream A and B\n');
    expect(await git(f.repositoryPath, ['status', '--porcelain'])).toBe('');
  } finally {
    await f.close();
  }
});

it('revised batch drafts invalidate old buttons, and unfinished or failed replies cannot be consumed', async () => {
  const f = await fixture();
  try {
    f.w.tasks.onTicketCreated = undefined;
    const old = prepareBatch(f, [item('A')]);
    f.store.db
      .update(messages)
      .set({ status: 'RUNNING' })
      .where(eq(messages.id, old.messageId))
      .run();
    const next = f.w.tasks.proposeTickets(f.project.id, old.messageId, {
      tickets: [item('A'), item('B', ['A'])],
    });
    expect(next.id).not.toBe(old.draft.id);
    expect(() =>
      f.w.tasks.createTicketsFromDraft(
        old.conversationId,
        old.messageId,
        old.draft.id,
        'AUTHORIZED',
      ),
    ).toThrow('草稿');
    expect(() =>
      f.w.tasks.createTicketsFromDraft(old.conversationId, old.messageId, next.id, 'AUTHORIZED'),
    ).toThrow('等待 Assistant');
    f.store.db
      .update(messages)
      .set({ status: 'FAILED' })
      .where(eq(messages.id, old.messageId))
      .run();
    expect(() =>
      f.w.tasks.createTicketsFromDraft(old.conversationId, old.messageId, next.id, 'AUTHORIZED'),
    ).toThrow('等待 Assistant');
    expect(f.w.snapshot(f.project.id).tickets).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('a missing legacy worktree cannot prevent unrelated jobs from running', async () => {
  const f = await fixture();
  try {
    const parent = f.w.tasks.createTicket(f.project.id, {
      title: 'Legacy',
      description: 'legacy',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => f.w.tasks.ticket(parent.id).status === 'REVIEW');
    f.store.db
      .update(tickets)
      .set({ currentResultId: null })
      .where(eq(tickets.id, parent.id))
      .run();
    f.store.db
      .update(workspaces)
      .set({ path: join(f.root, 'missing-legacy-worktree') })
      .where(eq(workspaces.ticketId, parent.id))
      .run();
    const child = f.w.tasks.createTicket(f.project.id, {
      title: 'Waiting child',
      description: 'wait',
      executionAuthorization: 'AUTHORIZED',
      dependsOn: [parent.id],
    });
    await until(() => f.w.tasks.ticket(child.id).status === 'QUEUED');
    const other = f.w.tasks.createAction(f.project.id, { description: 'unrelated maintenance' });
    await until(() => f.w.tasks.action(other.id).status === 'COMPLETED');
    expect(f.w.tasks.ticket(child.id).status).toBe('QUEUED');
    expect(f.store.db.select().from(projectClaims).all()).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('a legacy dependency uses its verified source Run even after a later deployment-only Run', async () => {
  const f = await fixture();
  try {
    const parent = f.w.tasks.createTicket(f.project.id, {
      title: 'Legacy source',
      description: 'legacy',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => f.w.tasks.ticket(parent.id).status === 'REVIEW');
    const resultId = f.w.tasks.ticket(parent.id).currentResultId!;
    f.store.db
      .update(tickets)
      .set({ currentResultId: null })
      .where(eq(tickets.id, parent.id))
      .run();
    f.store.db
      .insert(runs)
      .values({
        id: id(),
        projectId: f.project.id,
        ticketId: parent.id,
        role: 'DEVELOPER',
        status: 'COMPLETED',
        startedAt: Date.now(),
        ...stamp(),
      })
      .run();
    const child = f.w.tasks.createTicket(f.project.id, {
      title: 'Use legacy',
      description: 'uses verified source',
      dependsOn: [parent.id],
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => f.w.tasks.ticket(child.id).status === 'REVIEW');
    expect(f.w.tasks.ticket(parent.id).currentResultId).toBe(resultId);
    expect(new Dependencies(f.store.db).state(child.id).ready).toBe(true);
  } finally {
    await f.close();
  }
});
