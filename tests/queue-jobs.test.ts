import { it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { jobs, runs, events } from '@workbench/database';
import { id } from '@workbench/core';
import Fastify from 'fastify';
import { fixture, until } from './helpers.js';
import { registerRoutes } from '../apps/server/src/routes.js';

it('queue timestamps use lifecycle history beyond the latest 100 events and ignore priority/metadata edits', async () => {
  const f = await fixture();
  try {
    f.w.tasks.onQueued = undefined;
    const base = 1700000000000;
    const make = (
      status: 'RUNNING' | 'PENDING' | 'PAUSED' | 'BLOCKED' | 'FAILED' | 'COMPLETED' | 'CANCELLED',
      type?: string,
      at?: number,
    ) => {
      const action = f.w.tasks.createAction(f.project.id, {
        description: status,
        type: 'MAINTENANCE',
      });
      const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === action.id)!;
      f.store.db
        .update(jobs)
        .set({ status, createdAt: base, updatedAt: base + 999999 })
        .where(eq(jobs.id, job.id))
        .run();
      if (type)
        f.store.db
          .insert(events)
          .values({
            id: id(),
            projectId: f.project.id,
            type,
            payload: { jobId: job.id },
            createdAt: at!,
            updatedAt: at!,
          })
          .run();
      return job;
    };
    const running = make('RUNNING', 'job.started', base + 1000);
    for (const offset of [1000, 9000])
      f.store.db
        .insert(runs)
        .values({
          id: id(),
          projectId: f.project.id,
          jobId: running.id,
          role: 'DEVELOPER',
          status: 'COMPLETED',
          startedAt: base + offset,
          finishedAt: base + offset + 200,
          createdAt: base + offset,
          updatedAt: base + offset,
        })
        .run();
    const queued = make('PENDING', 'job.resumed', base + 2000);
    const paused = make('PAUSED', 'job.paused', base + 3000);
    const blocked = make('BLOCKED', 'job.blocked', base + 4000);
    const failed = make('FAILED', 'job.failed', base + 5000);
    const completed = make('COMPLETED', 'job.completed', base + 6000);
    const cancelled = make('CANCELLED', 'job.cancelled', base + 7000);
    for (let i = 0; i < 110; i++)
      f.store.db
        .insert(events)
        .values({
          id: id(),
          projectId: f.project.id,
          type: 'unrelated',
          payload: {},
          createdAt: base + 100000 + i,
          updatedAt: base + 100000 + i,
        })
        .run();
    const snapshot = f.w.snapshot(f.project.id);
    expect(snapshot.events).toHaveLength(100);
    const find = (job: { id: string }) => snapshot.jobs.find((j) => j.id === job.id)!;
    expect(find(running).startedAt).toBe(base + 1000);
    expect(find(queued).queuedAt).toBe(base + 2000);
    expect(find(paused).statusChangedAt).toBe(base + 3000);
    expect(find(blocked).statusChangedAt).toBe(base + 4000);
    expect(find(failed).statusChangedAt).toBe(base + 5000);
    expect(find(completed).finishedAt).toBe(base + 6000);
    expect(find(cancelled).finishedAt).toBe(base + 7000);
    const app = Fastify();
    registerRoutes(app, f.w);
    try {
      const result = await app.inject(`/api/projects/${f.project.id}/queue`);
      expect(result.statusCode).toBe(200);
      expect(result.json().find((j: { id: string }) => j.id === paused.id).statusChangedAt).toBe(
        base + 3000,
      );
    } finally {
      await app.close();
    }
  } finally {
    await f.close();
  }
});

it.each(['ACTION', 'TICKET'] as const)(
  'cancels a stopped failed %s through the API while preserving its workspace and another active writer',
  async (kind) => {
    const f = await fixture();
    const app = Fastify();
    registerRoutes(app, f.w);
    try {
      const failed =
        kind === 'ACTION'
          ? f.w.tasks.createAction(f.project.id, {
              type: 'COMMAND',
              executionMode: 'ISOLATED_WRITE',
              description: 'FAIL_TEST failed action',
            })
          : f.w.tasks.createTicket(f.project.id, {
              title: 'FAIL_TEST failed ticket',
              description: 'FAIL_TEST failed ticket',
              executionAuthorization: 'AUTHORIZED',
            });
      const target = () =>
        kind === 'ACTION' ? f.w.tasks.action(failed.id) : f.w.tasks.ticket(failed.id);
      await until(() => target().status === 'FAILED');
      const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === failed.id)!;
      const workspace = f.w
        .snapshot(f.project.id)
        .workspaces.find((w) => w.id === job.workspaceId)!;
      const writer = f.w.tasks.createAction(f.project.id, {
        type: 'COMMAND',
        executionMode: 'ISOLATED_WRITE',
        description: 'WAIT_ONCE unrelated writer',
      });
      await until(() => f.w.tasks.action(writer.id).status === 'RUNNING');
      await until(() => f.instances.some((runtime) => runtime.active.size > 0));
      const runtime = f.instances.find((runtime) => runtime.active.size > 0)!;
      const response = await app.inject({
        method: 'POST',
        url: `/api/projects/${f.project.id}/jobs/${job.id}/cancel`,
        payload: {},
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().status).toBe('CANCELLED');
      expect(target().status).toBe('CANCELLED');
      expect(f.w.tasks.action(writer.id).status).toBe('RUNNING');
      expect(runtime.alive).toBe(true);
      expect(
        f.w.snapshot(f.project.id).workspaces.find((w) => w.id === workspace.id)?.resourceStatus,
      ).toBe('ACTIVE');
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/projects/${f.project.id}/jobs/${job.id}/cancel`,
            payload: {},
          })
        ).json().status,
      ).toBe('CANCELLED');
    } finally {
      await app.close();
      await f.close();
    }
  },
);

it('cancelling an older failed job does not cancel a newer job or its target', async () => {
  const f = await fixture();
  try {
    f.w.tasks.onQueued = undefined;
    const action = f.w.tasks.createAction(f.project.id, { description: 'Newer pending action' });
    const current = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === action.id)!;
    const older = {
      ...current,
      id: id(),
      status: 'FAILED' as const,
      activeKey: null,
      createdAt: current.createdAt - 1000,
    };
    f.store.db.insert(jobs).values(older).run();
    await f.w.scheduler.cancel(f.project.id, older.id);
    expect(f.w.tasks.job(older.id).status).toBe('CANCELLED');
    expect(f.w.tasks.job(current.id).status).toBe('PENDING');
    expect(f.w.tasks.action(action.id).status).toBe('PENDING');
  } finally {
    await f.close();
  }
});
