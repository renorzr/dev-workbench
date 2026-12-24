import { it, expect } from 'vitest';
import { createApp } from '../apps/server/src/app.js';
import {
  projects,
  runtimeConfigs,
  tickets,
  runs,
  jobs,
  executionEvents,
} from '@workbench/database';
import { emit, stamp } from '@workbench/core';
import { eq } from 'drizzle-orm';

it('periodic snapshots omit large Git recovery payloads while full Run and database records retain them', async () => {
  const {
    app,
    workbench: w,
    store,
  } = await createApp({ databasePath: ':memory:', scheduling: false });
  try {
    store.db
      .insert(projects)
      .values({
        id: 'compact-p',
        name: 'Compact',
        repositoryPath: '/tmp/compact-p',
        repositoryKey: '/tmp/compact-p/.git',
        defaultBranch: 'main',
        ...stamp(),
      })
      .run();
    store.db.insert(runtimeConfigs).values({ projectId: 'compact-p', updatedAt: Date.now() }).run();
    const snapshot = { head: 'base', diff: 'binary patch\n'.repeat(50000) };
    const report = {
      summary: 'Keep visible summary',
      tests: [{ command: 'test', result: 'PASSED' }],
      git: snapshot,
    };
    const resumeContext = {
      snapshot,
      startSnapshot: snapshot,
      confirmedSnapshot: snapshot,
      runtimeRecovery: { state: 'PENDING' },
      automaticRecoveryAttempts: 1,
    };
    store.db
      .insert(runs)
      .values({
        id: 'compact-r',
        projectId: 'compact-p',
        role: 'DEVELOPER',
        status: 'COMPLETED',
        report,
        resumeContext,
        output: 'Keep output',
        startedAt: Date.now(),
        ...stamp(),
      })
      .run();
    const ticketUrl = '/api/projects/compact-p/snapshot?view=tickets';
    const initial = await app.inject(ticketUrl);
    expect(initial.json()).toMatchObject({ runs: [], events: [], runCount: 1 });
    const cached = () =>
      app.inject({ url: ticketUrl, headers: { 'if-none-match': initial.headers.etag! } });
    expect((await cached()).statusCode).toBe(304);
    store.db.update(projects).set({ name: 'Updated' }).where(eq(projects.id, 'compact-p')).run();
    expect((await cached()).json().project.name).toBe('Updated');
    const response = await app.inject('/api/projects/compact-p/snapshot');
    expect(response.statusCode).toBe(200);
    expect(response.body.length).toBeLessThan(10000);
    expect(response.json().runs[0]).toMatchObject({
      snapshotDetailsOmitted: true,
      output: 'Keep output',
      report: { summary: report.summary, tests: report.tests },
      resumeContext: { runtimeRecovery: { state: 'PENDING' }, automaticRecoveryAttempts: 1 },
    });
    expect(response.json().runs[0].report.git).toBeUndefined();
    expect(response.json().runs[0].resumeContext.snapshot).toBeUndefined();
    const detailed = await app.inject('/api/runs/compact-r');
    expect(detailed.json().resumeContext).toEqual(resumeContext);
    expect(detailed.json().report).toEqual(report);
    expect(
      store.db.select().from(runs).where(eq(runs.id, 'compact-r')).get()?.resumeContext,
    ).toEqual(resumeContext);
    expect(w.snapshot('compact-p').runs[0].resumeContext).toEqual(resumeContext);
    // The project snapshot stays bounded. Older pages use the same compact fields and tie-breaker.
    const createdAt = Date.now() + 1000;
    for (let i = 0; i < 100; i++) {
      store.db
        .insert(runs)
        .values({
          id: 'new-' + String(i).padStart(3, '0'),
          projectId: 'compact-p',
          role: 'MONITOR',
          status: 'COMPLETED',
          startedAt: createdAt,
          ...stamp(),
          createdAt,
        })
        .run();
    }
    const recent = (await app.inject('/api/projects/compact-p/snapshot')).json();
    expect(recent.runCount).toBe(101);
    expect(recent.runs).toHaveLength(100);
    expect(recent.runs.at(-1).id).toBe('new-000');
    const path = '/api/projects/compact-p/runs';
    const older = (await app.inject(path + '?offset=99&size=2')).json();
    expect(older).toEqual([recent.runs.at(-1), response.json().runs[0]]);
    expect((await app.inject(path + '?offset=-1')).statusCode).toBe(400);
    expect((await app.inject(path + '?size=51')).statusCode).toBe(400);
    expect((await app.inject('/api/runs/missing')).statusCode).toBe(404);
  } finally {
    await app.close();
  }
});

it('Ticket history includes every associated Run and lifecycle event beyond the project snapshot, without stream noise or unrelated activity', async () => {
  const {
    app,
    workbench: w,
    store,
  } = await createApp({ databasePath: ':memory:', scheduling: false });
  try {
    for (const id of ['p', 'other-project'])
      store.db
        .insert(projects)
        .values({
          id,
          name: id,
          repositoryPath: `/tmp/${id}`,
          repositoryKey: `/tmp/${id}/.git`,
          defaultBranch: 'main',
          ...stamp(),
        })
        .run();
    store.db.insert(runtimeConfigs).values({ projectId: 'p', updatedAt: Date.now() }).run();
    w.tasks.onTicketCreated = undefined;
    const ticket = w.tasks.createTicket('p', { title: 'Old', description: 'Keep history' });
    const other = w.tasks.createTicket('p', { title: 'Other', description: 'Exclude history' });
    store.db
      .insert(jobs)
      .values({
        id: 'old-job',
        projectId: 'p',
        jobType: 'TICKET',
        targetId: ticket.id,
        executionMode: 'ISOLATED_WRITE',
        status: 'COMPLETED',
        ...stamp(),
      })
      .run();
    for (let i = 0; i < 105; i++)
      store.db
        .insert(runs)
        .values({
          id: `old-run-${i}`,
          projectId: 'p',
          ticketId: ticket.id,
          jobId: 'old-job',
          role: 'DEVELOPER',
          status: 'COMPLETED',
          startedAt: 1000 + i,
          createdAt: 1000 + i,
          updatedAt: 1000 + i,
        })
        .run();
    // Older jobs/runs must remain associated even when an event doesn't carry ticketId.
    const start = emit(store.db, 'p', 'job.started', { jobId: 'old-job', runId: 'old-run-0' });
    const finish = emit(store.db, 'p', 'run.updated', { runId: 'old-run-0', status: 'COMPLETED' });
    emit(store.db, 'p', 'run.updated', {
      runId: 'old-run-0',
      method: 'item/commandExecution/outputDelta',
    });
    emit(store.db, 'other-project', 'ticket.updated', { ticketId: ticket.id, status: 'FAILED' });
    for (let i = 0; i < 120; i++) {
      store.db
        .insert(runs)
        .values({
          id: `new-run-${i}`,
          projectId: 'p',
          ticketId: other.id,
          role: 'MONITOR',
          status: 'COMPLETED',
          startedAt: Date.now(),
          ...stamp(),
        })
        .run();
      emit(store.db, 'p', 'ticket.updated', { ticketId: other.id, index: i });
    }
    expect(w.snapshot('p').runs.some((r) => r.ticketId === ticket.id)).toBe(false);
    expect(w.snapshot('p').events.some((e) => e.id === start.id)).toBe(false);
    const allRuns = (await app.inject(`/api/tickets/${ticket.id}/runs`)).json();
    expect(allRuns).toHaveLength(105);
    expect(allRuns[0].id).toBe('old-run-104');
    expect(allRuns.at(-1).id).toBe('old-run-0');
    const timeline = (await app.inject(`/api/tickets/${ticket.id}/timeline`)).json();
    expect(timeline.map((e: { id: string }) => e.id)).toEqual([
      expect.any(String),
      start.id,
      finish.id,
    ]);
    expect(timeline[0].type).toBe('ticket.created');
    expect((await app.inject('/api/tickets/missing/timeline')).statusCode).toBe(404);
    expect((await app.inject('/api/tickets/missing/runs')).statusCode).toBe(404);
  } finally {
    await app.close();
  }
});

it('incremental logs preserve append order across tied/backdated timestamps, page boundaries, idle periods', async () => {
  const {
    app,
    workbench: w,
    store,
  } = await createApp({ databasePath: ':memory:', scheduling: false });
  try {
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
    w.tasks.onTicketCreated = undefined;
    for (const id of ['r', 'other'])
      store.db
        .insert(runs)
        .values({
          id,
          projectId: 'p',
          role: 'DEVELOPER',
          status: 'RUNNING',
          startedAt: 100,
          ...stamp(),
        })
        .run();
    const append = (id: string, runId = 'r', createdAt = 100) =>
      store.db
        .insert(executionEvents)
        .values({
          id,
          runId,
          projectId: 'p',
          type: 'item/commandExecution/outputDelta',
          payload: { itemId: 'cmd', delta: id },
          createdAt,
          updatedAt: createdAt,
        })
        .run();
    append('z-first');
    append('a-second');
    append('unrelated', 'other');
    append('third');
    const first = (await app.inject('/api/runs/r/logs?limit=2')).json();
    expect(first.events.map((e: { id: string }) => e.id)).toEqual(['z-first', 'a-second']);
    expect(first.hasMore).toBe(true);
    const second = (await app.inject(`/api/runs/r/logs?after=${first.nextCursor}&limit=2`)).json();
    expect(second.events.map((e: { id: string }) => e.id)).toEqual(['third']);
    expect(second.hasMore).toBe(false);
    const idle = (await app.inject(`/api/runs/r/logs?after=${second.nextCursor}`)).json();
    expect(idle.events).toEqual([]);
    expect(idle.nextCursor).toBe(second.nextCursor);
    append('late-but-backdated', 'r', 1);
    const late = (await app.inject(`/api/runs/r/logs?after=${idle.nextCursor}`)).json();
    expect(late.events.map((e: { id: string }) => e.id)).toEqual(['late-but-backdated']);
    const complete = (await app.inject('/api/runs/r/logs')).json();
    expect(complete.events.map((e: { id: string }) => e.id)).toEqual([
      'z-first',
      'a-second',
      'third',
      'late-but-backdated',
    ]);
    const tail = (await app.inject('/api/runs/r/logs?before=latest&limit=2')).json();
    expect(tail.events).toEqual(complete.events.slice(2));
    expect(tail.hasMore).toBe(true);
    const earlier = (
      await app.inject('/api/runs/r/logs?before=' + tail.events[0].sequence + '&limit=2')
    ).json();
    expect(earlier.events).toEqual(complete.events.slice(0, 2));
    expect(earlier.hasMore).toBe(false);
    append('newest');
    const newer = (await app.inject('/api/runs/r/logs?after=' + tail.nextCursor)).json();
    expect(newer.events.map((e: { id: string }) => e.id)).toEqual(['newest']);
    expect((await app.inject('/api/runs/missing/logs')).statusCode).toBe(404);
    for (const query of [
      'before=0',
      'before=latest&after=1',
      'after=-1',
      'after=1.5',
      'after=not-a-cursor',
      'limit=0',
      'limit=501',
      'after=9007199254740992',
    ])
      expect((await app.inject(`/api/runs/r/logs?${query}`)).statusCode).toBe(400);
  } finally {
    await app.close();
  }
});

it('interaction Ticket history includes the source Action execution', async () => {
  const {
    app,
    store,
    workbench: w,
  } = await createApp({ databasePath: ':memory:', scheduling: false });
  try {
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
    w.tasks.onTicketCreated = undefined;
    const ticket = w.tasks.createTicket('p', {
      title: 'Question',
      description: 'Action interaction',
    });
    store.db
      .insert((await import('@workbench/database')).actions)
      .values({
        id: 'a',
        projectId: 'p',
        description: 'Action',
        type: 'MAINTENANCE',
        executionMode: 'WORKSPACE_WRITE',
        ...stamp(),
      })
      .run();
    store.sqlite.prepare('update tickets set source_action_id=? where id=?').run('a', ticket.id);
    store.db
      .insert(jobs)
      .values({
        id: 'j',
        projectId: 'p',
        jobType: 'ACTION',
        targetId: 'a',
        executionMode: 'WORKSPACE_WRITE',
        ...stamp(),
      })
      .run();
    store.db
      .insert(runs)
      .values({
        id: 'r',
        projectId: 'p',
        jobId: 'j',
        role: 'DEVELOPER',
        status: 'RUNNING',
        startedAt: 100,
        ...stamp(),
      })
      .run();
    const event = emit(store.db, 'p', 'job.started', { jobId: 'j', runId: 'r' });
    expect(
      (await app.inject(`/api/tickets/${ticket.id}/runs`)).json().map((r: { id: string }) => r.id),
    ).toEqual(['r']);
    expect(
      (await app.inject(`/api/tickets/${ticket.id}/timeline`))
        .json()
        .map((e: { id: string }) => e.id),
    ).toContain(event.id);
  } finally {
    await app.close();
  }
});

it('a log cursor remains valid after the Backend reopens the persisted database', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'workbench-log-reopen-'));
  const databasePath = join(root, 'workbench.db');
  let context = await createApp({ databasePath, scheduling: false });
  try {
    context.store.db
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
    context.store.db
      .insert(runs)
      .values({
        id: 'r',
        projectId: 'p',
        role: 'DEVELOPER',
        status: 'COMPLETED',
        startedAt: 1,
        ...stamp(),
      })
      .run();
    context.store.db
      .insert(executionEvents)
      .values({
        id: 'before',
        projectId: 'p',
        runId: 'r',
        type: 'item/started',
        payload: {},
        ...stamp(),
      })
      .run();
    const first = (await context.app.inject('/api/runs/r/logs')).json();
    await context.app.close();
    context = await createApp({ databasePath, scheduling: false });
    context.store.db
      .insert(executionEvents)
      .values({
        id: 'after',
        projectId: 'p',
        runId: 'r',
        type: 'item/completed',
        payload: {},
        ...stamp(),
      })
      .run();
    expect(
      (await context.app.inject(`/api/runs/r/logs?after=${first.nextCursor}`))
        .json()
        .events.map((e: { id: string }) => e.id),
    ).toEqual(['after']);
  } finally {
    await context.app.close();
    await rm(root, { recursive: true, force: true });
  }
});
