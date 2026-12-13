import { it, expect, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { writeFile, readFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import Fastify from 'fastify';
import { projects, deployments, tickets, ticketAcceptances } from '@workbench/database';
import { fixture, until } from './helpers.js';
import { reviewSite } from './deployment-review-helpers.js';
import { registerRoutes } from '../apps/server/src/routes.js';
import * as gitOps from '../apps/server/src/infrastructure/git.js';
const { git } = gitOps;
async function feature(
  f: Awaited<ReturnType<typeof fixture>>,
  title: string,
  dependsOn: string[] = [],
) {
  const t = f.w.tasks.createTicket(f.project.id, {
    title,
    description: title,
    dependsOn,
    executionAuthorization: 'AUTHORIZED',
  });
  await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW', 10000);
  f.w.acceptances.onQueued = undefined;
  return f.w.tasks.ticket(t.id);
}
it('finishes acceptance inside the API call while another isolated developer remains running, without invoking AI', async () => {
  const f = await fixture();
  const app = Fastify();
  registerRoutes(app, f.w);
  try {
    const a = await feature(f, 'Ready result');
    const busy = f.w.tasks.createTicket(f.project.id, {
      title: 'Other developer',
      description: 'WAIT',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() =>
      f.w
        .snapshot(f.project.id)
        .runs.some((r) => r.ticketId === busy.id && r.role === 'DEVELOPER' && r.turnId !== null),
    );
    const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === busy.id)!;
    const invoke = vi.spyOn(f.w.agents, 'invoke');
    const r = await app.inject({
      method: 'PATCH',
      url: `/api/tickets/${a.id}`,
      payload: { status: 'DONE', resultId: a.currentResultId, deploymentId: null },
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().status).toBe('DONE');
    expect(r.json().acceptance.status).toBe('COMPLETED');
    expect(f.w.tasks.job(job.id).status).toBe('RUNNING');
    expect(invoke).not.toHaveBeenCalled();
    await f.w.scheduler.pause(f.project.id, job.id);
    await until(() => f.w.tasks.job(job.id).status === 'PAUSED');
  } finally {
    await app.close();
    await f.close();
  }
});
it('accepts the explicitly verified deployment after the shared site changes and its artifact is cleaned', async () => {
  const f = await fixture();
  const site = await reviewSite(f.repositoryPath, f.root);
  try {
    f.store.db
      .update(projects)
      .set({ deploymentMode: 'AUTO' })
      .where(eq(projects.id, f.project.id))
      .run();
    const a = await feature(f, 'A preview');
    const selected = f.w.deployments.list(a.id)[0]!;
    const bad = await feature(f, 'B preview');
    const replacement = f.w.deployments.list(bad.id)[0]!;
    await expect(
      f.w.acceptances.request(a.id, a.currentResultId!, replacement.id),
    ).rejects.toMatchObject({ code: 'DEPLOYMENT_REQUIRED' });
    f.store.db
      .update(deployments)
      .set({ artifactStatus: 'CLEANED' })
      .where(eq(deployments.id, selected.id))
      .run();
    const network = vi
      .spyOn(f.w.deployments, 'assertCurrent')
      .mockRejectedValue(new Error('must not recheck the shared site'));
    const record = await f.w.acceptances.complete(a.id, a.currentResultId!, selected.id);
    expect(record.status).toBe('COMPLETED');
    expect(record.deploymentId).toBe(selected.id);
    expect(network).not.toHaveBeenCalled();
    expect(f.w.projects.get(f.project.id).currentDeploymentId).toBe(replacement.id);
    expect(
      JSON.parse(await readFile(join(site.site, '.workbench-deployment.json'), 'utf8'))
        .deploymentId,
    ).toBe(replacement.id);
    expect(f.w.tasks.ticket(bad.id).status).toBe('REVIEW');
  } finally {
    await f.close();
    await site.close();
  }
});
it('recovers an already-queued confirmation against its bound deployment rather than the replacement site', async () => {
  const f = await fixture();
  const site = await reviewSite(f.repositoryPath, f.root);
  try {
    f.store.db
      .update(projects)
      .set({ deploymentMode: 'AUTO' })
      .where(eq(projects.id, f.project.id))
      .run();
    const a = await feature(f, 'Queued A'),
      selected = f.w.deployments.list(a.id)[0]!;
    const pending = await f.w.acceptances.request(a.id, a.currentResultId!, selected.id);
    const blockedWorker = vi.spyOn(f.w.acceptances, 'process').mockResolvedValue();
    const b = await feature(f, 'Published B');
    expect(
      f.store.db.select().from(ticketAcceptances).where(eq(ticketAcceptances.id, pending.id)).get()
        ?.status,
    ).toBe('PENDING');
    blockedWorker.mockRestore();
    await f.w.acceptances.process(f.project.id);
    expect(
      f.store.db.select().from(ticketAcceptances).where(eq(ticketAcceptances.id, pending.id)).get()
        ?.status,
    ).toBe('COMPLETED');
    expect(f.w.tasks.ticket(b.id).status).toBe('REVIEW');
  } finally {
    await f.close();
    await site.close();
  }
});
it('returns immediate actionable errors for a primary-workspace writer or changed main without stopping that task', async () => {
  const f = await fixture();
  const app = Fastify();
  registerRoutes(app, f.w);
  try {
    const a = await feature(f, 'Frozen result');
    const primary = f.w.snapshot(f.project.id).workspaces.find((w) => w.kind === 'PRIMARY')!;
    const writer = f.w.tasks.createAction(f.project.id, {
      description: 'WAIT on primary',
      workspaceId: primary.id,
      executionMode: 'WORKSPACE_WRITE',
    });
    await until(() =>
      f.w
        .snapshot(f.project.id)
        .runs.some(
          (r) =>
            r.jobId === f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === writer.id)?.id &&
            r.turnId !== null,
        ),
    );
    const head = await git(f.repositoryPath, ['rev-parse', 'HEAD']);
    const url = `/api/tickets/${a.id}`,
      payload = { status: 'DONE', resultId: a.currentResultId, deploymentId: null };
    const blocked = await app.inject({ method: 'PATCH', url, payload });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().message).toContain('直接操作主分支');
    expect(f.w.tasks.action(writer.id).status).toBe('RUNNING');
    expect(await git(f.repositoryPath, ['rev-parse', 'HEAD'])).toBe(head);
    const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === writer.id)!;
    await f.w.scheduler.pause(f.project.id, job.id);
    await until(() => f.w.tasks.job(job.id).status === 'PAUSED');
    await writeFile(join(f.repositoryPath, 'new-main.txt'), 'new default-branch work');
    await git(f.repositoryPath, ['add', '.']);
    await git(f.repositoryPath, ['commit', '-m', 'Advance main']);
    const before = await gitOps.gitSnapshot(f.repositoryPath);
    const stale = await app.inject({ method: 'PATCH', url, payload });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().message).toContain('分叉');
    expect(await gitOps.gitSnapshot(f.repositoryPath)).toEqual(before);
    expect(f.w.tasks.ticket(a.id).status).toBe('REVIEW');
  } finally {
    await app.close();
    await f.close();
  }
});
it('does not run project Git hooks while registering and fast-forwarding an accepted result', async () => {
  const f = await fixture();
  try {
    const a = await feature(f, 'No hook replay');
    const sentinel = join(f.root, 'hook-ran');
    for (const name of ['post-merge', 'reference-transaction'])
      await writeFile(
        join(f.repositoryPath, '.git/hooks', name),
        `#!/bin/sh\ntouch '${sentinel}'\n`,
        { mode: 0o755 },
      );
    const record = await f.w.acceptances.complete(a.id, a.currentResultId!, null);
    expect(record.status).toBe('COMPLETED');
    expect(
      await access(sentinel).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  } finally {
    await f.close();
  }
});
it('serializes acceptance with a short in-flight backfill Git operation instead of reporting a spurious failure', async () => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let spy: { mockRestore(): void } | undefined;
  let entered!: () => void;
  const reached = new Promise<void>((r) => (entered = r));
  try {
    const a = await feature(f, 'Historical upstream');
    f.store.db.update(tickets).set({ status: 'DONE' }).where(eq(tickets.id, a.id)).run();
    const b = await feature(f, 'Downstream result', [a.id]);
    const integration = f.w.mainline.enqueue(a.id, a.currentResultId!, 'BACKFILL');
    spy = vi.spyOn(gitOps, 'git').mockImplementation(async (...args) => {
      if (args[1].includes('merge') && args[1].includes(integration.resultCommit)) {
        entered();
        await gate;
      }
      return git(...args);
    });
    const backfill = f.w.mainline.process(f.project.id);
    await reached;
    const acceptance = f.w.acceptances.complete(b.id, b.currentResultId!, null);
    await until(() =>
      f.store.db
        .select()
        .from(ticketAcceptances)
        .all()
        .some((a) => a.ticketId === b.id && a.status === 'PENDING'),
    );
    expect(f.w.tasks.ticket(b.id).status).toBe('REVIEW');
    release();
    await backfill;
    expect((await acceptance).status).toBe('COMPLETED');
    expect(await git(f.repositoryPath, ['rev-parse', 'HEAD'])).toBe(
      (await f.w.acceptances.detail(b.id)).commit,
    );
  } finally {
    release();
    spy?.mockRestore();
    await f.close();
  }
});

it('returns a retryable failure during resource maintenance instead of silently leaving confirmation queued', async () => {
  const f = await fixture();
  const { resourceCleanupClaims } = await import('@workbench/database');
  try {
    const a = await feature(f, 'Ready before cleanup');
    f.store.db
      .insert(resourceCleanupClaims)
      .values({ projectId: f.project.id, startedAt: Date.now() })
      .run();
    await expect(f.w.acceptances.complete(a.id, a.currentResultId!, null)).rejects.toThrow(
      '资源维护',
    );
    const failed = f.store.db.select().from(ticketAcceptances).get()!;
    expect(failed.status).toBe('FAILED');
    expect(
      f.w.snapshot(f.project.id).events.filter((e) => e.type === 'ticket.acceptance_failed'),
    ).toHaveLength(1);
    f.store.db
      .delete(resourceCleanupClaims)
      .where(eq(resourceCleanupClaims.projectId, f.project.id))
      .run();
    expect((await f.w.acceptances.complete(a.id, a.currentResultId!, null)).status).toBe(
      'COMPLETED',
    );
  } finally {
    await f.close();
  }
});
