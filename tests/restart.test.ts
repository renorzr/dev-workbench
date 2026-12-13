import { it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, projectClaims, messages, agentThreads, jobs } from '@workbench/database';
import { id, stamp } from '@workbench/core';
import { Workbench } from '../apps/server/src/workbench.js';
import { repo, TestRuntime } from './helpers.js';
it('M6 a reopened SQLite database restores messages, threads, pending work and uncertain claims without replay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-restart-'));
  const dbPath = join(root, 'workbench.db');
  let store = openDatabase(dbPath);
  try {
    const w = new Workbench(
      store.db,
      root,
      () => {},
      () => new TestRuntime(),
    );
    w.tasks.onQueued = undefined;
    const p = await w.projects.create({ name: 'Persistent', repositoryPath: await repo(root) }),
      conversation = w.snapshot(p.id).conversations[0]!;
    store.db
      .insert(messages)
      .values({
        id: id(),
        projectId: p.id,
        conversationId: conversation.id,
        role: 'user',
        content: 'persist this',
        ...stamp(),
      })
      .run();
    store.db
      .insert(agentThreads)
      .values({
        id: id(),
        projectId: p.id,
        role: 'ASSISTANT',
        threadId: 'persistent-thread',
        ...stamp(),
      })
      .run();
    const action = w.tasks.createAction(p.id, { description: 'uncertain external operation' });
    store.db
      .insert(messages)
      .values({
        id: id(),
        projectId: p.id,
        conversationId: conversation.id,
        role: 'assistant',
        content: 'partial response',
        status: 'RUNNING',
        ...stamp(),
      })
      .run();
    const claim = w.scheduler.claim(p.id)!;
    w.tasks.createAction(p.id, { description: 'next' });
    store.close();
    store = openDatabase(dbPath);
    const restarted = new Workbench(
      store.db,
      root,
      () => {},
      () => new TestRuntime(),
    );
    await restarted.runtimes.recover();
    expect(restarted.tasks.job(claim.job.id).status).toBe('BLOCKED');
    expect(store.db.select().from(messages).get()?.content).toBe('persist this');
    expect(
      store.db
        .select()
        .from(messages)
        .all()
        .find((m) => m.role === 'assistant'),
    ).toMatchObject({ status: 'FAILED', content: expect.stringContaining('partial response') });
    expect(store.db.select().from(agentThreads).get()?.threadId).toBe('persistent-thread');
    expect(store.db.select().from(projectClaims).get()?.jobId).toBe(claim.job.id);
    expect(restarted.scheduler.claim(p.id)).toBeNull();
    expect(store.db.select().from(jobs).all()).toHaveLength(2);
    await restarted.close();
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
