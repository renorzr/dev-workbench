import Fastify from 'fastify';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { fixture, until } from './helpers.js';
import { registerRoutes } from '../apps/server/src/routes.js';
import { ticketDiscussion } from '../apps/server/src/modules/discussion.js';

async function delivered(f: Awaited<ReturnType<typeof fixture>>) {
  const ticket = f.w.tasks.createTicket(f.project.id, {
    title: 'Delivered feature',
    description: 'Deliver a reviewable version.',
    executionAuthorization: 'AUTHORIZED',
    testScope: 'MINIMAL',
  });
  await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
  return f.w.tasks.ticket(ticket.id);
}

function feedbackId(f: Awaited<ReturnType<typeof fixture>>, ticketId: string) {
  return ticketDiscussion(f.store.db, ticketId).findLast(
    (item) => item.kind === 'CHANGES_REQUESTED' && item.status !== 'WITHDRAWN',
  )!.id;
}

it('restores the delivered plan, result and scope, cancelling the paused revision while retaining edits', async () => {
  const f = await fixture();
  const app = Fastify();
  registerRoutes(app, f.w);
  try {
    const t = await delivered(f);
    f.w.tasks.onQueued = undefined;
    f.w.tasks.requestChanges(t.id, 'change the delivered version', 'FULL');
    await until(() => f.w.tasks.ticket(t.id).status === 'QUEUED');
    const { jobs, workspaces } = f.w.snapshot(f.project.id);
    const revision = jobs.find((job) => job.targetId === t.id && job.status === 'PENDING')!;
    await f.w.scheduler.pause(f.project.id, revision.id);
    const path = join(workspaces.find((w) => w.ticketId === t.id)!.path, 'partial.txt');
    await writeFile(path, 'preserved');
    const req = {
      method: 'POST' as const,
      url: '/api/tickets/' + t.id + '/withdraw-changes',
      payload: { feedbackId: feedbackId(f, t.id) },
    };
    const response = await app.inject(req);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'REVIEW',
      currentPlanId: t.currentPlanId,
      currentResultId: t.currentResultId,
      testScope: 'MINIMAL',
    });
    expect(f.w.tasks.job(revision.id)).toMatchObject({ status: 'CANCELLED', activeKey: null });
    expect(await readFile(path, 'utf8')).toBe('preserved');
    expect(ticketDiscussion(f.store.db, t.id)).toContainEqual(
      expect.objectContaining({
        id: req.payload.feedbackId,
        status: 'WITHDRAWN',
        body: 'change the delivered version',
      }),
    );
    expect((await app.inject(req)).json()).toMatchObject({ status: 'REVIEW' });
    await expect(f.w.scheduler.resume(f.project.id, revision.id)).rejects.toMatchObject({
      code: 'NOT_RESUMABLE',
    });
  } finally {
    await app.close();
    await f.close();
  }
});

it('invalidates stale feedback clicks and withdraws all pending feedback after the same delivered result', async () => {
  const f = await fixture();
  try {
    const t = await delivered(f);
    f.w.tasks.onTicketCreated = undefined;
    f.w.tasks.requestChanges(t.id, 'first revision');
    const first = feedbackId(f, t.id);
    f.w.agents.analyze(t.id);
    f.w.tasks.onQueued = undefined;
    await until(() => f.w.tasks.ticket(t.id).status === 'QUEUED');
    f.w.tasks.requestChanges(t.id, 'second revision');
    const second = feedbackId(f, t.id);
    expect(() => f.w.tasks.withdrawChanges(t.id, first)).toThrow('修改意见或固定成果已变化');
    expect(f.w.tasks.withdrawChanges(t.id, second).status).toBe('REVIEW');
    expect(
      ticketDiscussion(f.store.db, t.id).filter((item) => item.status === 'WITHDRAWN'),
    ).toHaveLength(2);
  } finally {
    await f.close();
  }
});
