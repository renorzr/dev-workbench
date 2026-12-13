import { expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { ticketAcceptances, tickets, runtimeConfigs, openDatabase } from '@workbench/database';
import { fixture, until } from './helpers.js';
import * as gitOps from '../apps/server/src/infrastructure/git.js';
import { registerRoutes } from '../apps/server/src/routes.js';
import { Workbench } from '../apps/server/src/workbench.js';

const { git, gitSnapshot } = gitOps;
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function feature(f: Fixture, title: string, dependsOn: string[] = []) {
  const ticket = f.w.tasks.createTicket(f.project.id, {
    title,
    description: title,
    dependsOn,
    executionAuthorization: 'AUTHORIZED',
  });
  await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
  f.w.acceptances.onQueued = undefined;
  return f.w.tasks.ticket(ticket.id);
}
const record = (f: Fixture, id: string) =>
  f.store.db.select().from(ticketAcceptances).where(eq(ticketAcceptances.id, id)).get()!;

it('registers only the verified commit, preserves later staged/untracked edits, and reports real default-branch inclusion', async () => {
  const f = await fixture();
  try {
    const ticket = await feature(f, 'Frozen acceptance');
    const workspace = (await f.w.scheduler.diff(ticket.id)).workspace!;
    await writeFile(join(workspace.path, 'result.txt'), 'later unverified change\n');
    await writeFile(join(workspace.path, 'README.md'), 'user staged change\n');
    await writeFile(join(workspace.path, 'later.txt'), 'unrelated\n');
    await git(workspace.path, ['add', 'README.md']);
    const before = await gitSnapshot(workspace.path);
    const indexBefore = await git(workspace.path, ['diff', '--cached', '--binary']);
    const mainBefore = await gitSnapshot(f.repositoryPath);
    const request = await f.w.acceptances.request(ticket.id, ticket.currentResultId!, null);
    await f.w.acceptances.process(f.project.id);
    const saved = record(f, request.id);
    expect(saved.status).toBe('COMPLETED');
    expect(saved.acceptedBy).toBe('LOCAL_USER');
    expect(saved.finishedAt).toBeTypeOf('number');
    expect(f.w.tasks.ticket(ticket.id).status).toBe('DONE');
    expect(await git(f.repositoryPath, ['show', `${saved.ref}:result.txt`])).toBe('implemented');
    expect(await gitSnapshot(workspace.path)).toEqual(before);
    expect(await git(workspace.path, ['diff', '--cached', '--binary'])).toBe(indexBefore);
    expect(await gitSnapshot(f.repositoryPath)).toMatchObject({
      head: saved.commit,
      status: '',
      trackedDiffHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(await git(f.repositoryPath, ['show', 'HEAD:result.txt'])).toBe('implemented');
    expect(mainBefore.head).not.toBe(saved.commit);
    expect((await f.w.acceptances.detail(ticket.id)).includedInDefaultBranch).toBe(true);
    await git(f.repositoryPath, ['update-ref', '-d', saved.ref, saved.commit]);
    expect((await f.w.acceptances.detail(ticket.id)).registrationValid).toBe(false);
  } finally {
    await f.close();
  }
});

it('keeps a divergent independent Ticket in REVIEW until its integrated version is verified', async () => {
  const f = await fixture(async (options) => {
    if (options.role === 'DEVELOPER')
      await writeFile(
        join(options.cwd, 'README.md'),
        options.prompt.includes('independent A') ? 'A\n' : 'B\n',
      );
  });
  try {
    const a = await feature(f, 'independent A');
    const b = await feature(f, 'independent B');
    const main = await git(f.repositoryPath, ['rev-parse', 'HEAD']);
    const rb = await f.w.acceptances.request(b.id, b.currentResultId!, null);
    await f.w.acceptances.process(f.project.id);
    expect(f.w.tasks.ticket(a.id).status).toBe('REVIEW');
    const ra = await f.w.acceptances.request(a.id, a.currentResultId!, null);
    await f.w.acceptances.process(f.project.id);
    expect(record(f, ra.id).status).toBe('FAILED');
    expect(record(f, ra.id).error).toContain('分叉');
    expect(f.w.tasks.ticket(a.id).status).toBe('REVIEW');
    expect(await git(f.repositoryPath, ['show', `${record(f, rb.id).ref}:README.md`])).toBe('B');
    expect(await git(f.repositoryPath, ['rev-parse', 'HEAD'])).toBe(record(f, rb.id).commit);
    expect(await git(f.repositoryPath, ['rev-parse', 'HEAD'])).not.toBe(main);
  } finally {
    await f.close();
  }
});

it('accepts the downstream first, records unaccepted transitive inputs, and never accepts upstream implicitly', async () => {
  const f = await fixture();
  try {
    const a = await feature(f, 'upstream A');
    const b = await feature(f, 'upstream B', [a.id]);
    const c = await feature(f, 'downstream C', [b.id]);
    const rc = await f.w.acceptances.request(c.id, c.currentResultId!, null);
    await f.w.acceptances.process(f.project.id);
    expect(record(f, rc.id).unacceptedInputs.sort()).toEqual([a.id, b.id].sort());
    expect(f.w.tasks.ticket(a.id).status).toBe('REVIEW');
    expect(f.w.tasks.ticket(b.id).status).toBe('REVIEW');
    expect((await f.w.acceptances.detail(c.id)).inputs.every((input) => !input.accepted)).toBe(
      true,
    );
    await f.w.acceptances.request(a.id, a.currentResultId!, null);
    await f.w.acceptances.process(f.project.id);
    expect(
      (await f.w.acceptances.detail(c.id)).inputs.find((input) => input.ticketId === a.id)
        ?.accepted,
    ).toBe(true);
    // Point-in-time evidence remains after later upstream acceptance.
    expect(record(f, rc.id).unacceptedInputs).toContain(a.id);
  } finally {
    await f.close();
  }
});

it('requires explicit result binding and deduplicates concurrent clicks, completed retries and events', async () => {
  const f = await fixture();
  const app = Fastify();
  registerRoutes(app, f.w);
  try {
    const a = await feature(f, 'Idempotent');
    const b = await feature(f, 'Other');
    const url = `/api/tickets/${a.id}`;
    expect(
      (await app.inject({ method: 'PATCH', url, payload: { status: 'DONE' } })).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url,
          payload: { status: 'DONE', resultId: b.currentResultId },
        })
      ).statusCode,
    ).toBe(409);
    const payload = { status: 'DONE', resultId: a.currentResultId, deploymentId: null };
    const results = await Promise.all([
      app.inject({ method: 'PATCH', url, payload }),
      app.inject({ method: 'PATCH', url, payload }),
    ]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(results[0].json().acceptance.id).toBe(results[1].json().acceptance.id);
    expect(f.w.tasks.ticket(a.id).status).toBe('DONE');
    expect((await app.inject({ method: 'PATCH', url, payload })).statusCode).toBe(200);
    expect(f.store.db.select().from(ticketAcceptances).all()).toHaveLength(1);
    expect(
      f.w
        .snapshot(f.project.id)
        .events.filter((e) => e.type === 'ticket.updated' && e.payload.status === 'DONE'),
    ).toHaveLength(1);
  } finally {
    await app.close();
    await f.close();
  }
});

it('invalidates queued acceptance when an upstream is reworked, and rejects accepting stale downstreams', async () => {
  const f = await fixture();
  try {
    const a = await feature(f, 'upstream');
    const b = await feature(f, 'downstream', [a.id]);
    const requested = await f.w.acceptances.request(b.id, b.currentResultId!, null);
    f.w.tasks.onTicketCreated = undefined;
    f.w.tasks.requestChanges(a.id, 'Rework upstream');
    await f.w.acceptances.process(f.project.id);
    expect(record(f, requested.id)).toMatchObject({ status: 'FAILED' });
    expect(record(f, requested.id).error).toContain('上游成果已更新');
    expect(f.w.tasks.ticket(b.id).status).toBe('REVIEW');
    await expect(f.w.acceptances.request(b.id, b.currentResultId!, null)).rejects.toMatchObject({
      code: 'DEPENDENCY_CHANGED',
    });
    expect(
      await git(f.repositoryPath, ['show-ref', '--verify', requested.ref]).catch(() => ''),
    ).toBe('');
  } finally {
    await f.close();
  }
});

it('does not overwrite a conflicting ref or mark DONE; retry reuses the original acceptance', async () => {
  const f = await fixture();
  try {
    const a = await feature(f, 'Retry registration');
    const requested = await f.w.acceptances.request(a.id, a.currentResultId!, null);
    const main = await git(f.repositoryPath, ['rev-parse', 'HEAD']);
    await git(f.repositoryPath, ['update-ref', requested.ref, main]);
    await f.w.acceptances.process(f.project.id);
    expect(record(f, requested.id).status).toBe('FAILED');
    expect(f.w.tasks.ticket(a.id).status).toBe('REVIEW');
    expect(await git(f.repositoryPath, ['rev-parse', requested.ref])).toBe(main);
    await git(f.repositoryPath, ['update-ref', '-d', requested.ref, main]);
    expect((await f.w.acceptances.request(a.id, a.currentResultId!, null)).id).toBe(requested.id);
    await f.w.acceptances.process(f.project.id);
    expect(record(f, requested.id).status).toBe('COMPLETED');
  } finally {
    await f.close();
  }
});

it('recovers across a disk database restart after Git registration but before recording DONE', async () => {
  const f = await fixture();
  try {
    const a = await feature(f, 'Crash recovery');
    const requested = await f.w.acceptances.request(a.id, a.currentResultId!, null);
    f.store.db
      .update(ticketAcceptances)
      .set({ status: 'REGISTERING' })
      .where(eq(ticketAcceptances.id, requested.id))
      .run();
    await git(f.repositoryPath, ['update-ref', requested.ref, requested.commit]);
    const path = join(f.root, 'restarted.db');
    await f.store.sqlite.backup(path);
    const store = openDatabase(path);
    const recovered = new Workbench(store.db, f.root, () => {});
    try {
      recovered.acceptances.recover();
      await recovered.acceptances.process(f.project.id);
      expect(recovered.tasks.ticket(a.id).status).toBe('DONE');
      expect(store.db.select().from(ticketAcceptances).all()).toHaveLength(1);
      expect((await recovered.acceptances.detail(a.id)).acceptance?.commit).toBe(requested.commit);
      expect(
        await git(f.repositoryPath, [
          'for-each-ref',
          '--format=%(objectname)',
          `refs/heads/workbench/accepted/${a.id}/`,
        ]),
      ).toBe(requested.commit);
    } finally {
      await recovered.close();
      store.close();
    }
  } finally {
    await f.close();
  }
});

it('accepts immediately alongside another worktree writer even when the Developer is disabled', async () => {
  const f = await fixture();
  try {
    const a = await feature(f, 'Ready to accept');
    const busy = f.w.tasks.createTicket(f.project.id, {
      title: 'Busy',
      description: 'WAIT',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => f.w.tasks.ticket(busy.id).status === 'IN_PROGRESS');
    const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === busy.id)!;
    await until(() =>
      f.w.snapshot(f.project.id).runs.some((r) => r.jobId === job.id && r.turnId !== null),
    );
    f.store.db
      .update(runtimeConfigs)
      .set({ developerEnabled: false })
      .where(eq(runtimeConfigs.projectId, f.project.id))
      .run();
    const requested = await f.w.acceptances.request(a.id, a.currentResultId!, null);
    await f.w.acceptances.process(f.project.id);
    expect(record(f, requested.id).status).toBe('COMPLETED');
    expect(f.w.tasks.job(job.id).status).toBe('RUNNING');
    await f.w.scheduler.interrupt(f.project.id, job.id);
    await until(() => f.w.tasks.job(job.id).status === 'PAUSED');
    await f.w.scheduler.pump(f.project.id);
    await until(() => f.w.tasks.ticket(a.id).status === 'DONE');
    expect(f.w.tasks.ticket(busy.id).status).toBe('PAUSED');
  } finally {
    await f.close();
  }
});

it('shares the writer barrier with claim() and invalidates a cancelled Ticket during Git registration', async () => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let spy: { mockRestore(): void } | undefined;
  try {
    const a = await feature(f, 'Concurrent registration');
    f.w.tasks.onQueued = undefined;
    f.w.tasks.createAction(f.project.id, {
      description: 'queued write',
      executionMode: 'ISOLATED_WRITE',
    });
    const requested = await f.w.acceptances.request(a.id, a.currentResultId!, null);
    spy = vi.spyOn(gitOps, 'git').mockImplementation(async (...args) => {
      if (args[1].includes('update-ref') && args[1].includes(requested.ref)) await gate;
      return git(...args);
    });
    const processing = f.w.acceptances.process(f.project.id);
    await until(() => record(f, requested.id).status === 'REGISTERING');
    expect(f.w.scheduler.claim(f.project.id)).toBeNull();
    expect(() => f.w.tasks.requestChanges(a.id, 'change during acceptance')).toThrow(
      '正在登记验收',
    );
    f.store.db.update(tickets).set({ status: 'CANCELLED' }).where(eq(tickets.id, a.id)).run();
    release();
    await processing;
    expect(f.w.tasks.ticket(a.id).status).toBe('CANCELLED');
    expect(record(f, requested.id).status).toBe('FAILED');
    expect(
      await git(f.repositoryPath, ['show-ref', '--verify', requested.ref]).catch(() => ''),
    ).toBe('');
  } finally {
    release();
    spy?.mockRestore();
    await f.close();
  }
});
