import { it, expect, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { projects, tickets, projectClaims, runs, executionEvents } from '@workbench/database';
import { repo, fixture, until, TestRuntime } from './helpers.js';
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
it('isolates pause, releases only one slot, and admits the next Docker ticket', async () => {
  const f = await fixture();
  const { w, project, store } = f;
  try {
    store.db.update(projects).set({ developerMode: 'DOCKER', parallelTickets: 2 }).run();
    const workers = new Map<string, TestRuntime>();
    vi.spyOn(w.runtimes.docker, 'collect').mockResolvedValue(undefined);
    vi.spyOn(w.runtimes.docker, 'start').mockImplementation(async (input) => {
      const runtime = new TestRuntime();
      workers.set(input.job, runtime);
      return runtime;
    });
    vi.spyOn(w.runtimes.docker, 'stop').mockImplementation(async (id) => {
      await workers.get(id)?.stop();
    });
    const a = await queued(f, 'WAIT first'),
      b = await queued(f, 'WAIT second');
    await w.scheduler.pump(project.id);
    await until(() => !!workers.get(a.job.id)?.active.size && !!workers.get(b.job.id)?.active.size);
    const c = await queued(f, 'next');
    await w.scheduler.pump(project.id);
    expect(w.tasks.job(c.job.id).status).toBe('PENDING');
    expect(store.db.select().from(projectClaims).all()).toHaveLength(2);
    await w.scheduler.pause(project.id, a.job.id);
    await until(() => w.tasks.job(a.job.id).status === 'PAUSED');
    await w.scheduler.pump(project.id);
    await until(() => w.tasks.ticket(c.ticket.id).status === 'REVIEW');
    expect(w.tasks.job(b.job.id).status).toBe('RUNNING');
    expect(f.instances[0].alive).toBe(true);
    await w.scheduler.pause(project.id, b.job.id);
    await until(() => w.tasks.job(b.job.id).status === 'PAUSED');
  } finally {
    await f.close();
  }
});
it('enforces a global cap across projects while preserving exclusive maintenance', async () => {
  const f = await fixture();
  try {
    const { w, store, project } = f;
    const second = await w.projects.create({
      name: 'Other',
      repositoryPath: await repo(f.root, 'other'),
      deploymentMode: 'NONE',
    });
    store.db.update(projects).set({ developerMode: 'DOCKER' }).run();
    for (const title of ['first', 'second']) await queued(f, title);
    expect(w.scheduler.claim(project.id)?.job.jobType).toBe('TICKET');
    expect(w.scheduler.claim(project.id)?.job.jobType).toBe('TICKET');
    w.tasks.createAction(project.id, { description: 'maintenance' });
    expect(w.scheduler.claim(project.id)).toBeNull();
    for (const title of ['third', 'fourth']) await queued({ ...f, project: second }, title);
    expect(w.scheduler.claim(second.id)?.job.jobType).toBe('TICKET');
    expect(w.scheduler.claim(second.id)).toBeNull();
    expect(store.db.select().from(projectClaims).all()).toHaveLength(3);
  } finally {
    await f.close();
  }
});
it.each([0, 3])('keeps auto-deploy exclusive for batch size %i', async (reviewBatchSize) => {
  const f = await fixture();
  try {
    const { w, store, project } = f;
    store.db
      .update(projects)
      .set({ developerMode: 'DOCKER', deploymentMode: 'AUTO', reviewBatchSize })
      .run();
    const a = await queued(f, 'first');
    await queued(f, 'second');
    expect(w.scheduler.claim(project.id)?.job.jobType).toBe('TICKET');
    expect(!!w.scheduler.claim(project.id)).toBe(reviewBatchSize > 0);
    expect(w.scheduler.batches.defer(project.id, a.ticket.id)).toBe(reviewBatchSize > 0);
  } finally {
    await f.close();
  }
});

it('routes resource alerts to the active Docker turn and records OOM for recovery', async () => {
  const f = await fixture();
  const { w, store, project } = f;
  try {
    store.db.update(projects).set({ developerMode: 'DOCKER' }).run();
    const worker = Object.assign(new TestRuntime(), { steer: vi.fn(async () => {}) });
    vi.spyOn(w.runtimes.docker, 'collect').mockResolvedValue(undefined);
    vi.spyOn(w.runtimes.docker, 'start').mockResolvedValue(worker);
    vi.spyOn(w.runtimes.docker, 'stop').mockImplementation(async () => worker.stop());
    const listen = vi.spyOn(w.runtimes.docker.resources, 'listen');
    const { job } = await queued(f, 'WAIT for notification');
    await w.scheduler.pump(project.id);
    await until(() => worker.active.size > 0);
    const [thread, turn] = [...worker.active][0]!;
    expect(turn.options.prompt).toContain('workbench_resources');
    const [target, signal] = listen.mock.calls[0]!;
    expect(target).toBe(job.id);
    expect(turn.options.prompt).toContain('yield');
    signal('rotation', '轮转测试');
    expect(worker.steer).toHaveBeenCalledWith(
      thread,
      turn.turnId,
      expect.stringContaining('轮转测试'),
    );
    expect(
      store.db
        .select()
        .from(executionEvents)
        .where(eq(executionEvents.type, 'resource.rotation'))
        .get()?.runId,
    ).toBe(store.db.select().from(runs).where(eq(runs.jobId, job.id)).get()!.id);
    signal('oom', 'OOM 测试');
    expect(worker.steer).toHaveBeenCalledWith(
      thread,
      turn.turnId,
      expect.stringContaining('OOM 测试'),
    );
    const run = store.db.select().from(runs).where(eq(runs.jobId, job.id)).get()!;
    expect(run.resumeContext?.resourceWarning).toBe('OOM 测试');
    expect(
      store.db.select().from(executionEvents).where(eq(executionEvents.type, 'resource.oom')).get()
        ?.runId,
    ).toBe(run.id);
    await w.scheduler.pause(project.id, job.id);
    await until(() => w.tasks.job(job.id).status === 'PAUSED');
  } finally {
    await f.close();
  }
});
