import { it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import Fastify from 'fastify';
import { projects, deployments, workspaces } from '@workbench/database';
import { fixture, until } from './helpers.js';
import { reviewSite } from './deployment-review-helpers.js';
import { deploymentReview } from '../apps/server/src/modules/deployment-review.js';
import { registerRoutes } from '../apps/server/src/routes.js';
import { Preparations } from '../apps/server/src/modules/preparations.js';
import { git } from '../apps/server/src/infrastructure/git.js';
async function setup() {
  let calls = 0;
  const f = await fixture(async (o) => {
    if (o.role === 'DEVELOPER') calls++;
  });
  const site = await reviewSite(f.repositoryPath, f.root);
  f.store.db
    .update(projects)
    .set({ deploymentMode: 'AUTO', reviewBatchSize: 0 })
    .where(eq(projects.id, f.project.id))
    .run();
  const create = async (title: string) => {
    const t = f.w.tasks.createTicket(f.project.id, {
      title,
      description: title,
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW', 10000);
    return f.w.tasks.ticket(t.id);
  };
  const first = await create('First feature'),
    second = await create('Second feature');
  const app = Fastify();
  registerRoutes(app, f.w);
  return {
    ...f,
    ...site,
    first,
    second,
    app,
    calls: () => calls,
    async close() {
      await app.close();
      await f.close();
      await site.close();
    },
  };
}
it('shows only the actual published owner and switches retained exact-result artifacts without rebuilding or replaying development', async () => {
  const f = await setup();
  try {
    const before = deploymentReview(f.store.db, f.project.id);
    expect(before.current?.ticketId).toBe(f.second.id);
    const candidate = before.candidates.find((t) => t.ticketId === f.first.id)!;
    expect(candidate.mode).toBe('ARTIFACT');
    const builds = await readFile(f.builds, 'utf8'),
      calls = f.calls();
    f.w.tasks.onQueued = undefined;
    const request = () =>
      f.app.inject({
        method: 'POST',
        url: `/api/tickets/${f.first.id}/switch-deployment`,
        payload: {
          resultId: candidate.resultId,
          mode: candidate.mode,
          artifactId: candidate.artifactId,
        },
      });
    const a = (await request()).json().action,
      b = (await request()).json().action;
    expect(a.id).toBe(b.id);
    expect(deploymentReview(f.store.db, f.project.id).current?.ticketId).toBe(f.second.id);
    expect(
      deploymentReview(f.store.db, f.project.id).candidates.find((t) => t.ticketId === f.first.id)
        ?.pending?.actionId,
    ).toBe(a.id);
    await f.w.scheduler.pump(f.project.id);
    await until(() => f.w.tasks.action(a.id).status === 'COMPLETED', 10000);
    const after = deploymentReview(f.store.db, f.project.id);
    expect(after.current?.ticketId).toBe(f.first.id);
    expect(after.current?.resultId).toBe(f.first.currentResultId);
    expect(await readFile(f.builds, 'utf8')).toBe(builds);
    expect(f.calls()).toBe(calls);
    expect(f.w.tasks.ticket(f.first.id).status).toBe('REVIEW');
    expect(f.w.tasks.ticket(f.second.id).status).toBe('REVIEW');
    expect(
      JSON.parse(await readFile(join(f.site, './.workbench-deployment.json'), 'utf8')).deploymentId,
    ).toBe(after.current?.id);
  } finally {
    await f.close();
  }
});
it('offers independent revalidation from fixed source after artifact/workspace cleanup, and rejects stale selections', async () => {
  const f = await setup();
  try {
    const candidate = deploymentReview(f.store.db, f.project.id).candidates.find(
      (t) => t.ticketId === f.first.id,
    )!;
    const wrongResult = await f.app.inject({
      method: 'POST',
      url: `/api/tickets/${f.first.id}/switch-deployment`,
      payload: {
        resultId: f.second.currentResultId,
        mode: 'ARTIFACT',
        artifactId: candidate.artifactId,
      },
    });
    expect(wrongResult.statusCode).toBe(409);
    expect(f.w.snapshot(f.project.id).actions).toHaveLength(0);
    f.store.db
      .update(deployments)
      .set({ artifactStatus: 'CLEANED' })
      .where(eq(deployments.id, candidate.artifactId!))
      .run();
    const stale = await f.app.inject({
      method: 'POST',
      url: `/api/tickets/${f.first.id}/switch-deployment`,
      payload: { resultId: candidate.resultId, mode: 'ARTIFACT', artifactId: candidate.artifactId },
    });
    expect(stale.statusCode).toBe(409);
    const next = deploymentReview(f.store.db, f.project.id).candidates.find(
      (t) => t.ticketId === f.first.id,
    )!;
    expect(next.mode).toBe('PREPARE');
    const source = f.w.snapshot(f.project.id).workspaces.find((w) => w.ticketId === f.first.id)!;
    await git(f.repositoryPath, ['worktree', 'remove', '--force', source.path]);
    f.store.db
      .update(workspaces)
      .set({ resourceStatus: 'CLEANED' })
      .where(eq(workspaces.id, source.id))
      .run();
    f.w.tasks.onQueued = undefined;
    const response = await f.app.inject({
      method: 'POST',
      url: `/api/tickets/${f.first.id}/switch-deployment`,
      payload: { resultId: next.resultId, mode: 'PREPARE', artifactId: null },
    });
    expect(response.statusCode).toBe(200);
    const a = response.json().action;
    expect(a.integrationContext).toMatchObject({
      resultId: f.first.currentResultId,
      includeChanges: false,
    });
    expect(a.testScope).toBe('TARGETED');
    expect(deploymentReview(f.store.db, f.project.id).current?.ticketId).toBe(f.second.id);
    await f.w.scheduler.pump(f.project.id);
    await until(() => f.w.tasks.action(a.id).status === 'COMPLETED', 10000);
    expect(deploymentReview(f.store.db, f.project.id).current?.ticketId).toBe(f.first.id);
    expect(
      f.w
        .snapshot(f.project.id)
        .workspaces.find((w) => w.ticketId === f.first.id && w.resourceStatus === 'ACTIVE')?.id,
    ).not.toBe(source.id);
  } finally {
    await f.close();
  }
});
it('does not mistake an older result of the same Ticket for the latest deployable result and omits raw snapshots from polling responses', async () => {
  const f = await setup();
  try {
    const current = deploymentReview(f.store.db, f.project.id).current!;
    const preparation = await new Preparations(f.store.db, f.root, f.w.tasks).request(f.second.id, {
      resultId: f.second.currentResultId!,
      includeChanges: false,
    });
    await until(() => f.w.tasks.action(preparation.id).status === 'COMPLETED', 10000);
    const restore = f.w.tasks.createDeploymentAction(
      f.project.id,
      f.second.id,
      undefined,
      current.id,
    );
    await until(() => f.w.tasks.action(restore.id).status === 'COMPLETED', 10000);
    f.store.db
      .update(deployments)
      .set({ snapshot: { diff: 'PRIVATE_SNAPSHOT'.repeat(100000) } })
      .where(eq(deployments.id, current.id))
      .run();
    const response = await f.app.inject(`/api/projects/${f.project.id}/deployment-review`);
    expect(response.statusCode).toBe(200);
    expect(response.json().current.latestResult).toBe(false);
    expect(
      response.json().candidates.find((t: { ticketId: string }) => t.ticketId === f.second.id).mode,
    ).not.toBe('CURRENT');
    expect(response.body.length).toBeLessThan(10000);
    expect(response.body).not.toContain('PRIVATE_SNAPSHOT');
    expect(response.body).not.toContain('config');
  } finally {
    await f.close();
  }
});
it('keeps the previous owner live when a requested switch fails real site verification', async () => {
  const f = await setup();
  try {
    const before = deploymentReview(f.store.db, f.project.id).current!;
    const candidate = deploymentReview(f.store.db, f.project.id).candidates.find(
      (t) => t.ticketId === f.first.id,
    )!;
    await writeFile(f.fail, 'fail verification');
    const response = await f.app.inject({
      method: 'POST',
      url: `/api/tickets/${f.first.id}/switch-deployment`,
      payload: { resultId: candidate.resultId, mode: 'ARTIFACT', artifactId: candidate.artifactId },
    });
    const action = response.json().action;
    await until(() => f.w.tasks.action(action.id).status === 'FAILED', 10000);
    expect(deploymentReview(f.store.db, f.project.id).current?.id).toBe(before.id);
    expect(
      JSON.parse(await readFile(join(f.site, '.workbench-deployment.json'), 'utf8')).deploymentId,
    ).toBe(before.id);
    await rm(f.fail);
  } finally {
    await f.close();
  }
});
