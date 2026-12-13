import { it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  runs,
  jobs,
  tickets,
  projectClaims,
  approvals,
  projects,
  runtimeConfigs,
  openDatabase,
} from '@workbench/database';
import { RuntimeUnavailableError, processStart, stopOwnedGroup } from '@workbench/runtime-adapter';
import { spawn } from 'node:child_process';
import { Workbench } from '../apps/server/src/workbench.js';
import { fixture, until, TestRuntime } from './helpers.js';
import { git } from '../apps/server/src/infrastructure/git.js';

it('detects a disappeared process without an exit callback and automatically continues the same authorized Ticket with its partial files', async () => {
  const f = await fixture();
  try {
    await f.w.start();
    const ticket = f.w.tasks.createTicket(f.project.id, {
      title: 'WAIT_ONCE',
      description: 'WAIT_ONCE then finish',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => (f.instances[0]?.active.size ?? 0) > 0);
    const job = f.store.db.select().from(jobs).get()!;
    const first = f.store.db
      .select()
      .from(runs)
      .all()
      .find((r) => r.jobId === job.id)!;
    await writeFile(
      join(
        f.w.snapshot(f.project.id).workspaces.find((w) => w.ticketId === ticket.id)!.path,
        'partial.txt',
      ),
      'keep partial edits',
    );
    const old = f.instances[0]!;
    const oldExit = old.onExit!;
    old.onExit = undefined;
    old.alive = false;
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW', 11000);
    const history = f.store.db
      .select()
      .from(runs)
      .all()
      .filter((r) => r.jobId === job.id);
    expect(history).toHaveLength(2);
    expect(history[1]?.previousRunId).toBe(first.id);
    expect(history[1]?.threadId).toBe(first.threadId);
    expect(history[0]?.resumeContext?.runtimeRecovery).toMatchObject({
      state: 'RESUMED',
      confirmedStopped: true,
    });
    expect(history[1]?.resumeContext?.automaticRecoveryAttempts).toBe(1);
    expect(
      await readFile(
        join(
          f.w.snapshot(f.project.id).workspaces.find((w) => w.ticketId === ticket.id)!.path,
          'partial.txt',
        ),
        'utf8',
      ),
    ).toBe('keep partial edits');
    expect(f.store.db.select().from(jobs).all()).toHaveLength(1);
    expect(f.store.db.select().from(approvals).all()).toHaveLength(1);
    expect(f.store.db.select().from(projectClaims).all()).toHaveLength(0);
    const replacement = f.w.runtimes.instances.get(f.project.id);
    oldExit(new Error('late old exit'));
    expect(f.w.runtimes.instances.get(f.project.id)).toBe(replacement);
    expect(f.w.tasks.ticket(ticket.id).status).toBe('REVIEW');
  } finally {
    await f.close();
  }
});

async function interrupted() {
  const f = await fixture();
  const ticket = f.w.tasks.createTicket(f.project.id, {
    title: 'WAIT_ONCE',
    description: 'WAIT_ONCE finish later',
    executionAuthorization: 'AUTHORIZED',
  });
  await until(() => (f.instances[0]?.active.size ?? 0) > 0);
  const job = f.store.db.select().from(jobs).get()!;
  f.instances[0]!.onExit?.(new RuntimeUnavailableError('simulated crash'));
  await f.w.runtimes.stop(f.project.id);
  await until(() =>
    Boolean(
      (
        f.store.db
          .select()
          .from(runs)
          .all()
          .find((r) => r.jobId === job.id)?.resumeContext?.runtimeRecovery as
          { state?: string } | undefined
      )?.state,
    ),
  );
  return { ...f, ticket, job };
}
it('a Runtime crash during a user interruption preserves the requested pause', async () => {
  const f = await fixture();
  try {
    const ticket = f.w.tasks.createTicket(f.project.id, {
      title: 'WAIT',
      description: 'WAIT',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => (f.instances[0]?.active.size ?? 0) > 0);
    const job = f.store.db.select().from(jobs).get()!;
    await f.w.scheduler.interrupt(f.project.id, job.id);
    f.instances[0]!.onExit?.(new RuntimeUnavailableError('crash while interrupting'));
    await f.w.runtimes.stop(f.project.id);
    await until(() => f.w.tasks.job(job.id).status === 'PAUSED');
    expect(f.w.tasks.ticket(ticket.id).status).toBe('PAUSED');
    await f.w.scheduler.maintainRecovery();
    expect(f.store.db.select().from(runs).where(eq(runs.jobId, job.id)).all()).toHaveLength(1);
    expect(f.store.db.select().from(projectClaims).all()).toHaveLength(0);
  } finally {
    await f.close();
  }
});
it('does not automatically continue after the stopped worktree changes', async () => {
  const f = await interrupted();
  try {
    const run = f.store.db
      .select()
      .from(runs)
      .all()
      .find((r) => r.jobId === f.job.id)!;
    const workspace = f.w
      .snapshot(f.project.id)
      .workspaces.find((w) => w.ticketId === f.ticket.id)!;
    await writeFile(join(workspace.path, 'outside.txt'), 'changed after stop');
    await f.w.runtimes.start(f.project.id);
    await new Promise((r) => setTimeout(r, 1050));
    await f.w.scheduler.maintainRecovery();
    expect(f.w.tasks.job(f.job.id).status).toBe('BLOCKED');
    expect(f.w.tasks.job(f.job.id).error).toContain('工作区在暂停后发生变化');
    expect(
      f.store.db
        .select()
        .from(runs)
        .all()
        .filter((r) => r.jobId === f.job.id),
    ).toHaveLength(1);
    expect(f.store.db.select().from(projectClaims).get()?.jobId).toBe(f.job.id);
  } finally {
    await f.close();
  }
});
it('revoked authorization and a paused project prevent automatic continuation', async () => {
  const f = await interrupted();
  try {
    f.store.db
      .update(tickets)
      .set({ executionAuthorization: 'REQUIRES_APPROVAL' })
      .where(eq(tickets.id, f.ticket.id))
      .run();
    f.store.db
      .update(projects)
      .set({ status: 'PAUSED' })
      .where(eq(projects.id, f.project.id))
      .run();
    await f.w.scheduler.maintainRecovery();
    expect(
      f.store.db
        .select()
        .from(runs)
        .all()
        .filter((r) => r.jobId === f.job.id),
    ).toHaveLength(1);
    expect(f.w.tasks.job(f.job.id).status).toBe('BLOCKED');
  } finally {
    await f.close();
  }
});
it('an unconfirmed stop remains blocked and never releases writer ownership', async () => {
  const f = await interrupted();
  try {
    const run = f.store.db
      .select()
      .from(runs)
      .all()
      .find((r) => r.jobId === f.job.id)!;
    // Replace a pending candidate with the result of an unsuccessful stop verification.
    f.store.db
      .update(runs)
      .set({ resumeContext: { ...run.resumeContext, runtimeRecovery: null } })
      .where(eq(runs.id, run.id))
      .run();
    await f.w.scheduler.queueRuntimeRecovery(f.job.id, run.id, 'could not stop children', false);
    await f.w.runtimes.start(f.project.id);
    await f.w.scheduler.maintainRecovery();
    expect(f.w.tasks.job(f.job.id).status).toBe('BLOCKED');
    expect(f.w.tasks.job(f.job.id).error).toContain('无法确认旧进程');
    expect(f.store.db.select().from(projectClaims).get()?.jobId).toBe(f.job.id);
  } finally {
    await f.close();
  }
});
it('bounds repeated infrastructure recovery without marking it completed', async () => {
  const f = await interrupted();
  try {
    const run = f.store.db
      .select()
      .from(runs)
      .all()
      .find((r) => r.jobId === f.job.id)!;
    f.store.db
      .update(runs)
      .set({
        resumeContext: {
          ...run.resumeContext,
          automaticRecoveryAttempts: 3,
          runtimeRecovery: null,
        },
      })
      .where(eq(runs.id, run.id))
      .run();
    await f.w.scheduler.queueRuntimeRecovery(f.job.id, run.id, 'repeated Runtime failure', true);
    expect(f.w.tasks.ticket(f.ticket.id).status).toBe('FAILED');
    expect(f.w.tasks.job(f.job.id).error).toContain('连续自动恢复已达 3 次');
    expect(f.store.db.select().from(projectClaims).all()).toHaveLength(0);
    expect((await f.w.scheduler.diff(f.ticket.id)).workspace).toBeDefined();
  } finally {
    await f.close();
  }
});
it('a changed HEAD is not treated as a verified continuation', async () => {
  const f = await interrupted();
  try {
    const run = f.store.db
      .select()
      .from(runs)
      .all()
      .find((r) => r.jobId === f.job.id)!;
    const workspace = f.w
      .snapshot(f.project.id)
      .workspaces.find((w) => w.ticketId === f.ticket.id)!;
    await writeFile(join(workspace.path, 'other.txt'), 'other commit');
    await git(workspace.path, ['add', '.']);
    await git(workspace.path, ['commit', '-m', 'unexpected commit']);
    f.store.db
      .update(runs)
      .set({ resumeContext: { ...run.resumeContext, runtimeRecovery: null } })
      .where(eq(runs.id, run.id))
      .run();
    await f.w.scheduler.queueRuntimeRecovery(f.job.id, run.id, 'Runtime stopped', true);
    expect(f.w.tasks.job(f.job.id).error).toContain('HEAD');
    expect(f.w.tasks.job(f.job.id).status).toBe('BLOCKED');
  } finally {
    await f.close();
  }
});

for (const startupProof of [false, true])
  it(`continues once after reopening SQLite with ${startupProof ? 'a verified owned process' : 'a persisted pending recovery'}`, async () => {
    const f = await interrupted();
    let reopened: ReturnType<typeof openDatabase> | undefined;
    let restarted: Workbench | undefined;
    let pid: number | undefined;
    let identity: string | null = null;
    try {
      await f.w.close();
      const previous = f.store.db.select().from(runs).where(eq(runs.jobId, f.job.id)).get()!;
      if (startupProof) {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          detached: true,
          stdio: 'ignore',
          cwd: f.root,
        });
        pid = child.pid!;
        identity = await processStart(pid);
        expect(identity).toBeTruthy();
        f.store.db
          .update(runtimeConfigs)
          .set({ pid, processStart: identity, runtimeStatus: 'RUNNING' })
          .where(eq(runtimeConfigs.projectId, f.project.id))
          .run();
        f.store.db
          .update(runs)
          .set({
            status: 'RUNNING',
            resumeContext: {
              ...previous.resumeContext,
              runtimeRecovery: null,
            },
          })
          .where(eq(runs.id, previous.id))
          .run();
      }
      const path = join(f.root, 'reopened.db');
      await f.store.sqlite.backup(path);
      reopened = openDatabase(path);
      restarted = new Workbench(
        reopened.db,
        f.root,
        () => {},
        () => new TestRuntime(),
      );
      await restarted.start();
      await until(() => restarted!.tasks.ticket(f.ticket.id).status === 'REVIEW');
      const history = reopened.db.select().from(runs).where(eq(runs.jobId, f.job.id)).all();
      expect(history).toHaveLength(2);
      expect(history[1]?.previousRunId).toBe(previous.id);
      expect(history[1]?.threadId).toBe(previous.threadId);
      expect(reopened.db.select().from(jobs).all()).toHaveLength(1);
      if (pid) expect(await processStart(pid)).toBeNull();
    } finally {
      await restarted?.close();
      reopened?.close();
      if (pid) await stopOwnedGroup(pid, identity);
      await f.close();
    }
  });
