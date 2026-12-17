import { it, expect } from 'vitest';
import { eq, and } from 'drizzle-orm';
import { jobs, runs, tickets, locks, projectClaims } from '@workbench/database';
import { fixture, until, repo, TestRuntime } from './helpers.js';
import { git } from '../apps/server/src/infrastructure/git.js';
import { Workbench } from '../apps/server/src/workbench.js';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stopOwnedGroup } from '@workbench/runtime-adapter';
it('M2-M5 analyzes, approves, executes a real worktree and exposes an untracked diff without merging', async () => {
  const f = await fixture();
  try {
    const ticket = f.w.tasks.createTicket(f.project.id, {
      title: 'Add result',
      description: 'Implement output file',
    });
    await until(() => f.w.tasks.ticket(ticket.id).status === 'AWAITING_APPROVAL');
    const planId = f.w.tasks.ticket(ticket.id).currentPlanId!;
    expect(f.w.snapshot(f.project.id).jobs).toHaveLength(0);
    f.w.tasks.approve(ticket.id, planId);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
    const diff = await f.w.scheduler.diff(ticket.id);
    expect(diff.diff).toContain('+implemented');
    expect(diff.workspace?.path).not.toBe(f.repositoryPath);
    expect(await git(f.repositoryPath, ['status', '--porcelain'])).toBe('');
    expect(f.w.snapshot(f.project.id).locks).toHaveLength(0);
    expect(
      f.w
        .snapshot(f.project.id)
        .runs.some((r) => r.role === 'DEVELOPER' && r.status === 'COMPLETED'),
    ).toBe(true);
  } finally {
    await f.close();
  }
});
it('M4 atomically claims one writer per project, while another project can claim independently', async () => {
  const f = await fixture();
  try {
    f.w.tasks.onQueued = undefined;
    const second = await f.w.projects.create({
      name: 'Second',
      repositoryPath: await repo(f.root, 'second'),
    });
    f.w.tasks.createAction(f.project.id, { description: 'write A' });
    f.w.tasks.createAction(f.project.id, { description: 'write B' });
    f.w.tasks.createAction(second.id, { description: 'write C' });
    expect(f.w.scheduler.claim(f.project.id)?.job.status).toBe('CLAIMED');
    expect(f.w.scheduler.claim(f.project.id)).toBeNull();
    expect(f.w.scheduler.claim(second.id)?.job.status).toBe('CLAIMED');
    const investigation = f.w.tasks.createAction(f.project.id, {
      description: 'inspect',
      type: 'INVESTIGATION',
      executionMode: 'READ_ONLY',
    });
    expect(f.w.scheduler.claim(f.project.id)?.job.targetId).toBe(investigation.id);
  } finally {
    await f.close();
  }
});
it('M6 holds write claim until interruption is confirmed, then preserves worktree for resume', async () => {
  const f = await fixture();
  try {
    const ticket = f.w.tasks.createTicket(f.project.id, {
      title: 'WAIT',
      description: 'WAIT',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() =>
      f.w.snapshot(f.project.id).runs.some((r) => r.role === 'DEVELOPER' && Boolean(r.turnId)),
    );
    const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === ticket.id)!;
    await f.w.scheduler.interrupt(f.project.id, job.id);
    expect(f.w.tasks.job(job.id).status).toBe('INTERRUPTING');
    expect(
      f.store.db.select().from(projectClaims).where(eq(projectClaims.jobId, job.id)).get(),
    ).toBeDefined();
    await until(() => f.w.tasks.job(job.id).status === 'PAUSED');
    expect(f.w.snapshot(f.project.id).locks).toHaveLength(0);
    const before = f.w.snapshot(f.project.id).workspaces.find((w) => w.ticketId === ticket.id)!;
    // Make the next execution finish while preserving the same approved task/workspace.
    f.store.db
      .update(tickets)
      .set({ title: 'Continue', description: 'continue' })
      .where(eq(tickets.id, ticket.id))
      .run();
    await f.w.scheduler.resume(f.project.id, job.id);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
    expect(f.w.snapshot(f.project.id).workspaces.find((w) => w.ticketId === ticket.id)?.id).toBe(
      before.id,
    );
    expect(f.store.db.select().from(runs).where(eq(runs.jobId, job.id)).all()).toHaveLength(2);
  } finally {
    await f.close();
  }
});
it('M6 rejects preemption of an uninterruptible Action', async () => {
  const f = await fixture();
  try {
    const a = f.w.tasks.createAction(f.project.id, {
      description: 'WAIT migration',
      interruptible: false,
    });
    await until(() => f.w.snapshot(f.project.id).runs.some((r) => Boolean(r.turnId)));
    const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === a.id)!;
    await expect(f.w.scheduler.interrupt(f.project.id, job.id)).rejects.toMatchObject({
      code: 'NOT_INTERRUPTIBLE',
    });
  } finally {
    await f.close();
  }
});
it('M6 startup blocks uncertain claimed work and preserves the project write claim', async () => {
  const f = await fixture();
  let restarted: Workbench | undefined;
  try {
    f.w.tasks.onQueued = undefined;
    const a = f.w.tasks.createAction(f.project.id, { description: 'maintenance' });
    const claim = f.w.scheduler.claim(f.project.id)!;
    restarted = new Workbench(
      f.store.db,
      f.root,
      () => {},
      () => new TestRuntime(),
    );
    await restarted.runtimes.recover();
    expect(restarted.tasks.job(claim.job.id).status).toBe('BLOCKED');
    expect(f.store.db.select().from(projectClaims).get()?.jobId).toBe(claim.job.id);
    restarted.tasks.onQueued = undefined;
    restarted.tasks.createAction(f.project.id, { description: 'another maintenance' });
    expect(restarted.scheduler.claim(f.project.id)).toBeNull();
    await expect(restarted.scheduler.resume(f.project.id, claim.job.id)).rejects.toMatchObject({
      code: 'RECOVERY_REVIEW_REQUIRED',
    });
  } finally {
    if (restarted) await restarted.close();
    await f.close();
  }
});
it('M6 detects changes to contents of previously untracked files before resuming', async () => {
  const f = await fixture();
  try {
    const a = f.w.tasks.createAction(f.project.id, { description: 'WAIT' });
    await until(() => f.w.snapshot(f.project.id).runs.some((r) => Boolean(r.turnId)));
    const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === a.id)!;
    await writeFile(join(f.repositoryPath, 'untracked.txt'), 'before');
    await f.w.scheduler.interrupt(f.project.id, job.id);
    await until(() => f.w.tasks.job(job.id).status === 'PAUSED');
    await writeFile(join(f.repositoryPath, 'untracked.txt'), 'after');
    await expect(f.w.scheduler.resume(f.project.id, job.id)).rejects.toMatchObject({
      code: 'WORKSPACE_CHANGED',
    });
  } finally {
    await f.close();
  }
});
it('M6 never terminates a PID with a different recorded identity', async () => {
  await expect(stopOwnedGroup(process.pid, 'not-the-current-start-time')).rejects.toThrow(
    '身份变化',
  );
});
it('M6 runs maintenance in the paused worktree and automatically resumes using recorded maintenance context', async () => {
  const f = await fixture();
  try {
    const ticket = f.w.tasks.createTicket(f.project.id, {
      title: 'WAIT_ONCE',
      description: 'WAIT_ONCE then complete',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() =>
      f.w.snapshot(f.project.id).runs.some((r) => r.role === 'DEVELOPER' && Boolean(r.turnId)),
    );
    const original = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === ticket.id)!;
    const a = f.w.tasks.createAction(f.project.id, {
      description: 'maintenance first',
      workspaceId: original.workspaceId!,
      interruptCurrent: true,
    });
    await f.w.scheduler.preempt(f.project.id, a.id);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
    expect(f.w.tasks.action(a.id).status).toBe('COMPLETED');
    const history = f.store.db.select().from(runs).where(eq(runs.jobId, original.id)).all();
    expect(history).toHaveLength(2);
    expect(history[0]!.resumeContext?.maintenanceActionIds).toEqual([a.id]);
  } finally {
    await f.close();
  }
});
it('M4-M5 read-only work runs beside a writer while another write remains queued', async () => {
  const f = await fixture();
  try {
    const writer = f.w.tasks.createAction(f.project.id, { description: 'WAIT writer' });
    await until(() => f.w.snapshot(f.project.id).runs.some((r) => Boolean(r.turnId)));
    const pending = f.w.tasks.createAction(f.project.id, { description: 'queued maintenance' }),
      read = f.w.tasks.createAction(f.project.id, {
        description: 'inspect code',
        type: 'INVESTIGATION',
        executionMode: 'READ_ONLY',
      });
    await until(() => f.w.tasks.action(read.id).status === 'COMPLETED');
    expect(f.w.tasks.action(pending.id).status).toBe('PENDING');
    expect(f.w.tasks.action(writer.id).status).toBe('RUNNING');
    const runtime = f.instances[0]!,
      entry = [...runtime.active.entries()][0]!;
    entry[1].resolve({
      threadId: entry[0],
      turnId: entry[1].turnId,
      status: 'completed',
      text: JSON.stringify({
        outcome: 'COMPLETED',
        summary: 'writer finished',
        tests: [],
        remaining: [],
      }),
      error: null,
    });
    runtime.active.delete(entry[0]);
    await until(() => f.w.tasks.action(pending.id).status === 'COMPLETED');
  } finally {
    await f.close();
  }
});
it('M4 separate project Runtimes execute concurrently', async () => {
  const f = await fixture();
  try {
    const second = await f.w.projects.create({
      name: 'Parallel',
      repositoryPath: await repo(f.root, 'parallel'),
    });
    const a = f.w.tasks.createAction(f.project.id, { description: 'WAIT project A' }),
      b = f.w.tasks.createAction(second.id, { description: 'WAIT project B' });
    await until(
      () =>
        f.w.tasks.action(a.id).status === 'RUNNING' &&
        f.w.tasks.action(b.id).status === 'RUNNING' &&
        f.instances.length === 2 &&
        f.instances.every((r) => r.active.size === 1),
    );
    expect(f.w.runtimes.instances.get(f.project.id)).not.toBe(
      f.w.runtimes.instances.get(second.id),
    );
  } finally {
    await f.close();
  }
});
it('M2-M6 routes a necessary runtime question through an interaction Ticket without releasing the writer', async () => {
  const f = await fixture(async (options) => {
    if (options.role === 'DEVELOPER')
      await options.onRequest({
        id: 123,
        method: 'item/tool/call',
        params: {
          tool: 'workbench_ask_user',
          callId: 'question-call',
          arguments: { question: 'Which port should be used?' },
          threadId: 'test-thread',
        },
      });
  });
  try {
    const a = f.w.tasks.createAction(f.project.id, { description: 'configure a port' });
    await until(() => f.w.tasks.action(a.id).status === 'BLOCKED');
    const action = f.w.tasks.action(a.id),
      ticket = f.w.tasks.ticket(action.interactionTicketId!);
    expect(ticket.purpose).toBe('INTERACTION');
    expect(f.w.snapshot(f.project.id).locks).toHaveLength(1);
    f.w.agents.respond(ticket.id, ticket.pendingQuestion!.id, '4310');
    await until(() => f.w.tasks.action(a.id).status === 'COMPLETED');
    expect(f.w.tasks.ticket(ticket.id).status).toBe('DONE');
    expect(f.w.snapshot(f.project.id).jobs).toHaveLength(1);
  } finally {
    await f.close();
  }
});
it('revoking an executing Ticket returns it to approval and preserves the worktree and prior Run for later approval', async () => {
  const f = await fixture();
  try {
    const t = f.w.tasks.createTicket(f.project.id, {
      title: 'WAIT_ONCE',
      description: 'WAIT_ONCE task',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() =>
      f.w.snapshot(f.project.id).runs.some((r) => r.role === 'DEVELOPER' && Boolean(r.turnId)),
    );
    const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === t.id)!;
    f.store.db
      .update(tickets)
      .set({ executionAuthorization: 'REQUIRES_APPROVAL' })
      .where(eq(tickets.id, t.id))
      .run();
    await f.w.scheduler.interrupt(f.project.id, job.id);
    await until(() => f.w.tasks.ticket(t.id).status === 'AWAITING_APPROVAL');
    expect(f.w.tasks.job(job.id).status).toBe('CANCELLED');
    expect(f.w.snapshot(f.project.id).locks).toHaveLength(0);
    const workspace = f.w.snapshot(f.project.id).workspaces.find((w) => w.ticketId === t.id)!;
    const next = f.w.tasks.approve(t.id, f.w.tasks.ticket(t.id).currentPlanId!);
    expect(next.id).not.toBe(job.id);
    await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW');
    const history = f.w
      .snapshot(f.project.id)
      .runs.filter((r) => r.role === 'DEVELOPER' && r.ticketId === t.id);
    expect(history).toHaveLength(2);
    expect(history[0]!.previousRunId).toBe(history[1]!.id);
    expect(f.w.snapshot(f.project.id).workspaces.find((w) => w.ticketId === t.id)?.id).toBe(
      workspace.id,
    );
  } finally {
    await f.close();
  }
});
it('M5 an unsupported blocked report is diagnosed and fails explicitly without marking the Ticket ready for review', async () => {
  const f = await fixture();
  try {
    const ticket = f.w.tasks.createTicket(f.project.id, {
      title: 'REPORT_BLOCKED',
      description: 'REPORT_BLOCKED',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => f.w.tasks.ticket(ticket.id).status === 'FAILED');
    const history = f.w.snapshot(f.project.id).runs.filter((r) => r.role === 'DEVELOPER');
    expect(history).toHaveLength(4);
    const run = history.find((r) => r.status === 'FAILED');
    expect(run?.resumeContext?.independentReview).toBe(true);
    expect(run?.report?.outcome).toBe('FAILED');
    expect(history.filter((r) => r.status === 'CONTINUED')).toHaveLength(3);
    expect(f.w.tasks.ticket(ticket.id).status).not.toBe('REVIEW');
  } finally {
    await f.close();
  }
});
