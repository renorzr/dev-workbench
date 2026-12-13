import { it, expect, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { jobs, runs, tickets } from '@workbench/database';
import { fixture, until, TestRuntime } from './helpers.js';
import { createApp } from '../apps/server/src/app.js';

async function queued(f: Awaited<ReturnType<typeof fixture>>, description = 'queued development') {
  f.w.tasks.onTicketCreated = undefined;
  f.w.tasks.onQueued = undefined;
  const ticket = f.w.tasks.createTicket(f.project.id, { title: description, description });
  f.store.db.update(tickets).set({ status: 'ANALYZING' }).where(eq(tickets.id, ticket.id)).run();
  const plan = f.w.tasks.savePlan(ticket.id, {
    summary: 'plan',
    steps: ['implement'],
    risks: [],
    affectedFiles: ['result.txt'],
  });
  const job = f.w.tasks.approve(ticket.id, plan.id);
  return { ticket, job };
}
it('pauses a queued development task without starting a Run or revoking authorization, and resumes the same Job', async () => {
  const f = await fixture();
  try {
    const { ticket, job } = await queued(f);
    await f.w.scheduler.pause(f.project.id, job.id);
    await f.w.scheduler.pause(f.project.id, job.id);
    await f.w.scheduler.pump(f.project.id);
    expect(f.w.tasks.ticket(ticket.id)).toMatchObject({
      status: 'PAUSED',
      executionAuthorization: 'AUTHORIZED',
    });
    expect(f.w.tasks.job(job.id).activeKey).toBe(`TICKET:${ticket.id}`);
    expect(f.store.db.select().from(runs).all()).toHaveLength(0);
    await f.w.scheduler.resume(f.project.id, job.id);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
    expect(f.w.snapshot(f.project.id).jobs).toHaveLength(1);
    expect(
      f.w.snapshot(f.project.id).workspaces.filter((w) => w.ticketId === ticket.id),
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
});
it('requeues a never-started task behind a running writer without stopping its Runtime', async () => {
  const f = await fixture();
  try {
    const first = await queued(f, 'WAIT_ONCE first');
    await f.w.scheduler.pump(f.project.id);
    await until(() => (f.instances[0]?.active.size ?? 0) > 0);
    const next = await queued(f, 'second task');
    await f.w.scheduler.pause(f.project.id, next.job.id);
    const stop = vi.spyOn(f.w.runtimes, 'stop');
    await f.w.scheduler.resume(f.project.id, next.job.id);
    expect(stop).not.toHaveBeenCalled();
    expect(f.w.tasks.job(first.job.id).status).toBe('RUNNING');
    expect(f.w.tasks.job(next.job.id).status).toBe('PENDING');
    await f.w.scheduler.pause(f.project.id, first.job.id);
    await until(() => f.w.tasks.job(first.job.id).status === 'PAUSED');
  } finally {
    await f.close();
  }
});
it('preserves partial edits and authorization, rejects changed-source resume, and respects explicit pause over automatic continuation', async () => {
  const f = await fixture();
  try {
    const { ticket, job } = await queued(f, 'WAIT_ONCE developer');
    await f.w.scheduler.pump(f.project.id);
    await until(() => (f.instances[0]?.active.size ?? 0) > 0);
    const workspace = f.w.snapshot(f.project.id).workspaces.find((w) => w.ticketId === ticket.id)!;
    await writeFile(join(workspace.path, 'partial.txt'), 'preserved');
    await f.w.scheduler.pause(f.project.id, job.id);
    await until(() => f.w.tasks.job(job.id).status === 'PAUSED');
    expect(f.w.tasks.ticket(ticket.id).executionAuthorization).toBe('AUTHORIZED');
    expect(await readFile(join(workspace.path, 'partial.txt'), 'utf8')).toBe('preserved');
    f.store.db
      .update(jobs)
      .set({ interruptedByJobId: 'maintenance' })
      .where(eq(jobs.id, job.id))
      .run();
    await f.w.scheduler.pause(f.project.id, job.id);
    expect(f.w.tasks.job(job.id).interruptedByJobId).toBeNull();
    await writeFile(join(workspace.path, 'partial.txt'), 'later user change');
    await expect(f.w.scheduler.resume(f.project.id, job.id)).rejects.toThrow(
      '工作区在暂停后发生变化',
    );
    expect(f.w.tasks.job(job.id).status).toBe('PAUSED');
    await f.w.scheduler.resume(f.project.id, job.id, true);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
    expect(await readFile(join(workspace.path, 'partial.txt'), 'utf8')).toBe('later user change');
    expect(f.w.snapshot(f.project.id).jobs).toHaveLength(1);
  } finally {
    await f.close();
  }
});
it('keeps cancellation distinct from pause and respects non-interruptible execution', async () => {
  const f = await fixture();
  try {
    const { job } = await queued(f, 'WAIT_ONCE guarded');
    await f.w.scheduler.pump(f.project.id);
    await until(() => (f.instances[0]?.active.size ?? 0) > 0);
    f.store.db.update(jobs).set({ interruptible: false }).where(eq(jobs.id, job.id)).run();
    await expect(f.w.scheduler.pause(f.project.id, job.id)).rejects.toThrow('不可安全中断');
    expect(f.w.tasks.job(job.id).status).toBe('RUNNING');
    f.store.db.update(jobs).set({ interruptible: true }).where(eq(jobs.id, job.id)).run();
    await f.w.scheduler.pause(f.project.id, job.id);
    await until(() => f.w.tasks.job(job.id).status === 'PAUSED');
    await f.w.scheduler.cancel(f.project.id, job.id);
    expect(f.w.tasks.job(job.id).status).toBe('CANCELLED');
    await expect(f.w.scheduler.resume(f.project.id, job.id)).rejects.toThrow('只有暂停');
  } finally {
    await f.close();
  }
});
it('exposes Ticket pause/continue routes and refuses unrelated terminal Tickets', async () => {
  const f = await fixture();
  const { app } = await createApp({
    databasePath: ':memory:',
    scheduling: false,
    runtimeFactory: () => new TestRuntime(),
  });
  // Use the registered application routes with a real test repository and no scheduler timer.
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'pause API', repositoryPath: f.repositoryPath, deploymentMode: 'NONE' },
    });
    const project = res.json();
    const ticket = (
      await app.inject({
        method: 'POST',
        url: `/api/projects/${project.id}/tickets`,
        payload: {
          title: 'WAIT_ONCE api',
          description: 'WAIT_ONCE api',
          executionAuthorization: 'AUTHORIZED',
        },
      })
    ).json();
    await until(
      async () => (await app.inject(`/api/tickets/${ticket.id}`)).json().status === 'IN_PROGRESS',
    );
    expect(
      (await app.inject({ method: 'POST', url: `/api/tickets/${ticket.id}/pause`, payload: {} }))
        .statusCode,
    ).toBe(200);
    await until(
      async () => (await app.inject(`/api/tickets/${ticket.id}`)).json().status === 'PAUSED',
    );
    expect(
      (await app.inject({ method: 'POST', url: `/api/tickets/${ticket.id}/resume`, payload: {} }))
        .statusCode,
    ).toBe(200);
    await until(
      async () => (await app.inject(`/api/tickets/${ticket.id}`)).json().status === 'REVIEW',
    );
    expect(
      (await app.inject({ method: 'POST', url: `/api/tickets/${ticket.id}/pause`, payload: {} }))
        .statusCode,
    ).toBe(409);
  } finally {
    await app.close();
    await f.close();
  }
});

it('lets the Assistant pause a queued Job through its typed control tool', async () => {
  let jobId = '';
  const f = await fixture(async (options) => {
    if (options.role !== 'ASSISTANT') return;
    const tool = options.tools?.find((t) => t.name === 'workbench_control_job');
    expect(JSON.stringify(tool?.inputSchema)).toContain('pause');
    await options.onRequest({
      id: 4,
      method: 'item/tool/call',
      params: {
        tool: 'workbench_control_job',
        callId: 'pause-job',
        arguments: { jobId, operation: 'pause' },
      },
    });
  });
  try {
    const source = await queued(f);
    jobId = source.job.id;
    await f.w.agents.chat(f.w.snapshot(f.project.id).conversations[0]!.id, '暂停这个开发任务');
    await until(() => f.w.tasks.job(jobId).status === 'PAUSED');
    expect(f.w.tasks.ticket(source.ticket.id).executionAuthorization).toBe('AUTHORIZED');
  } finally {
    await f.close();
  }
});
