import { it, expect, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { projects, jobs } from '@workbench/database';
import { fixture, until, repo } from './helpers.js';

it('starts active project Runtimes automatically, restores an exited Runtime, and leaves uncertain work blocked', async () => {
  const f = await fixture();
  const realNow = Date.now;
  try {
    f.w.tasks.onQueued = undefined;
    const paused = await f.w.projects.create({
      name: 'Paused',
      repositoryPath: await repo(f.root, 'paused'),
    });
    f.store.db.update(projects).set({ status: 'PAUSED' }).where(eq(projects.id, paused.id)).run();
    f.w.runtimes.maintain();
    await until(() => f.w.runtimes.config(f.project.id).runtimeStatus === 'RUNNING');
    expect(f.w.runtimes.instances.has(paused.id)).toBe(false);
    const a = f.w.tasks.createAction(f.project.id, { description: 'do not replay uncertain work' });
    const claim = f.w.scheduler.claim(f.project.id)!;
    f.instances[0]!.onExit?.(new Error('simulated Runtime crash'));
    expect(f.w.tasks.job(claim.job.id).status).toBe('BLOCKED');
    expect(f.w.runtimes.config(f.project.id).runtimeStatus).toBe('RECOVERING');
    f.w.runtimes.maintain();
    expect(f.instances).toHaveLength(1);
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 30000);
    f.w.runtimes.maintain();
    await until(
      () =>
        f.instances.length === 2 && f.w.runtimes.config(f.project.id).runtimeStatus === 'RUNNING',
    );
    expect(f.w.tasks.job(claim.job.id).status).toBe('BLOCKED');
    expect(f.store.db.select().from(jobs).all()).toHaveLength(1);
    await f.w.runtimes.close();
    f.w.runtimes.maintain();
    expect(f.instances).toHaveLength(2);
  } finally {
    vi.restoreAllMocks();
    await f.close();
  }
});
