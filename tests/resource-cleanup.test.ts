import { privateGitRoot } from '../apps/server/src/modules/docker-git.js';
import { expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { mkdir, readFile, writeFile, lstat, rename, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import Fastify from 'fastify';
import {
  actions,
  projects,
  workspaces,
  deployments,
  resourceCleanupClaims,
  ticketResults,
  runs,
  jobs,
  ticketAcceptances,
} from '@workbench/database';
import { id, stamp } from '@workbench/core';
import { fixture, until } from './helpers.js';
import * as gitOps from '../apps/server/src/infrastructure/git.js';
import { registerRoutes } from '../apps/server/src/routes.js';
import { Preparations } from '../apps/server/src/modules/preparations.js';
import { snapshotHash, gitSnapshot } from '../apps/server/src/infrastructure/git.js';
import { registerPublishedResources } from '../apps/server/src/infrastructure/published-resources.js';
const { git } = gitOps;
type Fixture = Awaited<ReturnType<typeof fixture>>;
const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  );
async function setup() {
  const f = await fixture();
  f.store.db
    .update(projects)
    .set({ autoCleanupEnabled: false })
    .where(eq(projects.id, f.project.id))
    .run();
  f.w.cleanup.onQueued = undefined;
  f.w.acceptances.onQueued = undefined;
  return f;
}
async function completed(f: Fixture, merge = true) {
  const ticket = f.w.tasks.createTicket(f.project.id, {
    title: 'Resource cleanup',
    description: 'Implement',
    executionAuthorization: 'AUTHORIZED',
  });
  await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
  const result = f.store.db
    .select()
    .from(ticketResults)
    .where(eq(ticketResults.id, f.w.tasks.ticket(ticket.id).currentResultId!))
    .get()!;
  const workspace = (await f.w.scheduler.diff(ticket.id)).workspace!;
  const oldMain = await git(f.repositoryPath, ['rev-parse', 'HEAD']);
  await f.w.acceptances.request(ticket.id, result.id, null);
  await f.w.acceptances.process(f.project.id);
  if (merge) await git(f.repositoryPath, ['merge', '--no-ff', '--no-edit', result.commit]);
  else await git(f.repositoryPath, ['reset', '--hard', oldMain]); // simulate a historical acceptance predating automatic integration
  return { ticket, result, workspace };
}
async function collect(f: Fixture) {
  f.w.cleanup.request(f.project.id);
  await f.w.cleanup.process(f.project.id);
}
const source = (f: Fixture, workspaceId: string) =>
  f.store.db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).get()!;
async function artifact(
  f: Fixture,
  entry: Awaited<ReturnType<typeof completed>>,
  previousDeploymentId: string | null = null,
  age = 8,
) {
  const deploymentId = id();
  const path = join(f.root, 'artifacts/deployments', deploymentId);
  await mkdir(join(path, 'release'), { recursive: true });
  await mkdir(join(path, 'scripts'));
  await writeFile(join(path, 'release/index.html'), 'built application');
  await writeFile(join(path, 'scripts/deploy.mjs'), '// frozen script');
  await writeFile(join(path, 'manifest.json'), JSON.stringify({ deploymentId }));
  await writeFile(join(path, 'deployment.log'), 'real deployment history');
  const run = f.w.snapshot(f.project.id).runs.find((r) => r.id === entry.result.runId)!;
  const record = {
    id: deploymentId,
    projectId: f.project.id,
    ticketId: entry.ticket.id,
    workspaceId: entry.workspace.id,
    jobId: run.jobId!,
    runId: run.id,
    resultId: entry.result.id,
    artifactPath: path,
    status: 'READY',
    phase: 'READY',
    previousDeploymentId,
    stopConfirmed: true,
    finishedAt: Date.now() - age * 86400000,
    ...stamp(),
  };
  f.store.db.insert(deployments).values(record).run();
  return f.w.deployments.get(deploymentId);
}

it('removes only an accepted merged worktree, retains branch/result/history and serves its immutable Diff', async () => {
  const f = await setup();
  const app = Fastify();
  registerRoutes(app, f.w);
  try {
    const entry = await completed(f);
    const privateRepo = privateGitRoot(f.root, entry.workspace.path);
    await mkdir(privateRepo, { recursive: true });
    const originalMain = await git(f.repositoryPath, ['rev-parse', 'HEAD']);
    await collect(f);
    expect(source(f, entry.workspace.id)).toMatchObject({
      resourceStatus: 'CLEANED',
      cleanupResultId: entry.result.id,
    });
    expect(await exists(privateRepo)).toBe(false);
    expect(await exists(entry.workspace.path)).toBe(false);
    expect(await git(f.repositoryPath, ['worktree', 'list', '--porcelain'])).not.toContain(
      entry.workspace.path,
    );
    expect(await git(f.repositoryPath, ['rev-parse', entry.workspace.branch])).toBeTypeOf('string');
    expect(
      await git(f.repositoryPath, ['rev-parse', `refs/workbench/results/${entry.result.id}`]),
    ).toBe(entry.result.commit);
    expect(await git(f.repositoryPath, ['rev-parse', 'HEAD'])).toBe(originalMain);
    expect(await f.w.scheduler.diff(entry.ticket.id)).toMatchObject({ source: 'FIXED_RESULT' });
    const diff = await app.inject(`/api/tickets/${entry.ticket.id}/diff`);
    expect(diff.statusCode).toBe(200);
    expect(diff.json().diff).toContain('+implemented');
    expect(f.w.tasks.ticket(entry.ticket.id).status).toBe('DONE');
    expect(() =>
      f.w.tasks.createAction(f.project.id, {
        description: 'write',
        workspaceId: entry.workspace.id,
      }),
    ).toThrow('已回收');
    expect(() => f.w.tasks.createDeploymentAction(f.project.id, entry.ticket.id)).toThrow(
      '工作区已回收',
    );
    await collect(f);
    expect(
      f.w.cleanup.detail(f.project.id).workspaces.filter((w) => w.resourceStatus === 'CLEANED'),
    ).toHaveLength(1);
  } finally {
    await app.close();
    await f.close();
  }
});

it('can collect a fixed historical result after an explicit backfill without fabricating its old acceptance', async () => {
  const f = await setup();
  try {
    const entry = await completed(f, false);
    f.store.db
      .delete(ticketAcceptances)
      .where(eq(ticketAcceptances.ticketId, entry.ticket.id))
      .run();
    const main = await git(f.repositoryPath, ['rev-parse', 'main']);
    f.w.mainline.onQueued = undefined;
    await f.w.mainline.requestBackfills(f.project.id, main, [
      { ticketId: entry.ticket.id, resultId: entry.result.id },
    ]);
    await f.w.mainline.process(f.project.id);
    await collect(f);
    expect(source(f, entry.workspace.id).resourceStatus).toBe('CLEANED');
    expect(f.store.db.select().from(ticketAcceptances).all()).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('retains a source worktree referenced by a queued isolated revalidation before it is frozen', async () => {
  const f = await setup();
  try {
    const entry = await completed(f);
    f.w.tasks.onQueued = undefined;
    await new Preparations(f.store.db, f.root, f.w.tasks).request(entry.ticket.id, {
      resultId: entry.result.id,
      includeChanges: true,
      workspaceHash: snapshotHash(await gitSnapshot(entry.workspace.path)),
    });
    await collect(f);
    expect(source(f, entry.workspace.id).resourceStatus).toBe('ACTIVE');
    expect(source(f, entry.workspace.id).cleanupReason).toContain('排队');
  } finally {
    await f.close();
  }
});

it('retains accepted but unmerged and squash-merged worktrees', async () => {
  const f = await setup();
  try {
    const entry = await completed(f, false);
    await collect(f);
    expect(source(f, entry.workspace.id).cleanupReason).toContain('尚未合并');
    await git(f.repositoryPath, ['merge', '--squash', entry.result.commit]);
    await git(f.repositoryPath, ['commit', '-m', 'Squashed feature']);
    await collect(f);
    expect(await exists(entry.workspace.path)).toBe(true);
    expect(source(f, entry.workspace.id).resourceStatus).toBe('ACTIVE');
  } finally {
    await f.close();
  }
});

it('keeps later untracked edits and staged-only changes even if the worktree still matches the accepted result', async () => {
  const f = await setup();
  try {
    const entry = await completed(f);
    await writeFile(join(entry.workspace.path, 'later.txt'), 'not accepted');
    await collect(f);
    expect(source(f, entry.workspace.id).cleanupReason).toContain('未保存');
    await git(entry.workspace.path, ['add', 'later.txt']);
    // Restore the accepted working tree while retaining different data in the index.
    await writeFile(join(entry.workspace.path, 'README.md'), 'staged only');
    await git(entry.workspace.path, ['add', 'README.md']);
    await writeFile(join(entry.workspace.path, 'README.md'), 'initial\n');
    const { rm } = await import('node:fs/promises');
    await rm(join(entry.workspace.path, 'later.txt'));
    await collect(f);
    expect(source(f, entry.workspace.id).cleanupReason).toContain('暂存区');
    expect(await git(entry.workspace.path, ['show', ':README.md'])).toBe('staged only');
  } finally {
    await f.close();
  }
});

it('reclaims ignored directories at any depth but protects standalone local files', async () => {
  const f = await setup();
  try {
    await writeFile(
      join(f.repositoryPath, '.gitignore'),
      '.env\n*.log\n*.tsbuildinfo\nnode_modules/\nqa/\n/game/.asset-public/\n/public/assets/cities\n',
    );
    await git(f.repositoryPath, ['add', '.gitignore']);
    await git(f.repositoryPath, ['commit', '-m', 'Ignore generated files and local config']);
    const entry = await completed(f);
    await writeFile(join(entry.workspace.path, '.env'), 'LOCAL_DATA=preserve');
    await collect(f);
    expect(source(f, entry.workspace.id).cleanupReason).toContain('忽略文件');
    const { rm } = await import('node:fs/promises');
    await rm(join(entry.workspace.path, '.env'));
    for (const directory of ['qa/runs', 'game/qa', 'game/.asset-public', 'public/assets/cities']) {
      const output = join(entry.workspace.path, directory);
      await mkdir(output, { recursive: true });
      await writeFile(join(output, 'generated'), 'temporary output');
    }
    await writeFile(join(entry.workspace.path, 'qa-install.log'), 'install');
    await writeFile(join(entry.workspace.path, 'tsconfig.tsbuildinfo'), 'cache');
    const external = join(f.root, 'shared-asset');
    await writeFile(external, 'shared');
    await symlink(external, join(entry.workspace.path, 'public/assets/cities/link'));
    await mkdir(join(entry.workspace.path, 'node_modules'));
    await writeFile(join(entry.workspace.path, 'node_modules/cache'), 'reproducible');
    await collect(f);
    expect(source(f, entry.workspace.id).resourceStatus).toBe('CLEANED');
    expect(await exists(entry.workspace.path)).toBe(false);
    expect(await readFile(external, 'utf8')).toBe('shared');
  } finally {
    await f.close();
  }
});

it('protects worktrees referenced by pending maintenance and permits downstream development after upstream cleanup', async () => {
  const f = await setup();
  try {
    const entry = await completed(f);
    f.w.tasks.onQueued = undefined;
    const action = f.w.tasks.createAction(f.project.id, {
      description: 'pending read',
      executionMode: 'READ_ONLY',
      workspaceId: entry.workspace.id,
    });
    await collect(f);
    expect(source(f, entry.workspace.id).cleanupReason).toContain('任务引用');
    const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === action.id)!;
    f.w.tasks.cancelPending(job.id);
    await collect(f);
    expect(source(f, entry.workspace.id).resourceStatus).toBe('CLEANED');
    f.w.tasks.onQueued = (projectId) => queueMicrotask(() => f.w.scheduler.pump(projectId));
    const downstream = f.w.tasks.createTicket(f.project.id, {
      title: 'Unaccepted downstream',
      description: 'Use fixed upstream',
      dependsOn: [entry.ticket.id],
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => f.w.tasks.ticket(downstream.id).status === 'REVIEW');
    expect(
      await readFile(
        join((await f.w.scheduler.diff(downstream.id)).workspace!.path, 'result.txt'),
        'utf8',
      ),
    ).toBe('implemented\n');
    await collect(f);
    expect((await f.w.scheduler.diff(downstream.id)).workspace!.resourceStatus).toBe('ACTIVE');
  } finally {
    await f.close();
  }
});

it('preserves a live process cwd and refuses resources redirected outside their owned directory', async () => {
  const f = await setup();
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const entry = await completed(f);
    child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      cwd: entry.workspace.path,
      stdio: 'ignore',
    });
    await once(child, 'spawn');
    await collect(f);
    expect(source(f, entry.workspace.id).cleanupReason).toContain('进程');
    const ended = once(child, 'exit');
    child.kill('SIGTERM');
    await ended;
    const original = entry.workspace.path + '-preserved';
    await rename(entry.workspace.path, original);
    const outside = join(f.root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'keep'), 'preserve');
    await symlink(outside, entry.workspace.path);
    await collect(f);
    expect(source(f, entry.workspace.id).cleanupReason).toContain('符号链接');
    expect(await readFile(join(outside, 'keep'), 'utf8')).toBe('preserve');
  } finally {
    child?.kill('SIGTERM');
    await f.close();
  }
});

it('cleans non-current deployment payloads immediately while preserving current, rollback and audit files', async () => {
  const f = await setup();
  try {
    const entry = await completed(f);
    const old = await artifact(f, entry);
    const young = await artifact(f, entry, old.id, 1);
    const rollback = await artifact(f, entry, young.id);
    const current = await artifact(f, entry, rollback.id);
    f.store.db
      .update(projects)
      .set({ currentDeploymentId: current.id })
      .where(eq(projects.id, f.project.id))
      .run();
    await collect(f);
    expect(f.w.deployments.get(old.id).artifactStatus).toBe('CLEANED');
    expect(await exists(join(old.artifactPath, 'release'))).toBe(false);
    expect(await readFile(join(old.artifactPath, 'deployment.log'), 'utf8')).toBe(
      'real deployment history',
    );
    expect(await exists(join(old.artifactPath, 'scripts/deploy.mjs'))).toBe(true);
    expect(await exists(join(old.artifactPath, 'manifest.json'))).toBe(true);
    for (const record of [rollback, current])
      expect(f.w.deployments.get(record.id).artifactStatus).toBe('ACTIVE');
    expect(f.w.deployments.get(young.id).artifactStatus).toBe('CLEANED');
    expect(source(f, entry.workspace.id).resourceStatus).toBe('ACTIVE');
    expect(source(f, entry.workspace.id).cleanupReason).toContain('部署产物');
    expect(() =>
      f.w.tasks.createDeploymentAction(f.project.id, entry.ticket.id, undefined, old.id),
    ).toThrow('历史产物');
  } finally {
    await f.close();
  }
});

it('protects old artifacts still published at another live verification URL', async () => {
  const f = await setup();
  const server = createServer((_request, response) =>
    response.end(JSON.stringify({ deploymentId: marker })),
  );
  let marker = '';
  try {
    const entry = await completed(f);
    const old = await artifact(f, entry);
    const rollback = await artifact(f, entry, old.id);
    const current = await artifact(f, entry, rollback.id);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    f.store.db
      .update(deployments)
      .set({ url: `http://127.0.0.1:${port}` })
      .where(eq(deployments.id, old.id))
      .run();
    f.store.db
      .update(projects)
      .set({ currentDeploymentId: current.id })
      .where(eq(projects.id, f.project.id))
      .run();
    marker = old.id;
    await collect(f);
    expect(f.w.deployments.get(old.id).artifactCleanupReason).toContain('仍在使用');
    marker = current.id;
    await collect(f);
    expect(f.w.deployments.get(old.id).artifactStatus).toBe('CLEANED');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.close();
  }
});

it('never cleans successful artifacts when the current deployment is unknown', async () => {
  const f = await setup();
  try {
    const entry = await completed(f);
    const old = await artifact(f, entry);
    await collect(f);
    expect(f.w.deployments.get(old.id).artifactStatus).toBe('ACTIVE');
  } finally {
    await f.close();
  }
});

it('shares the project writer barrier with normal jobs and retains failed removal for an explicit retry', async () => {
  const f = await setup();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let spy: { mockRestore(): void } | undefined;
  try {
    const entry = await completed(f);
    spy = vi.spyOn(gitOps, 'git').mockImplementation(async (...args) => {
      if (args[1][0] === 'worktree' && args[1][1] === 'remove') {
        await gate;
        throw new Error('simulated removal failure');
      }
      return git(...args);
    });
    f.w.cleanup.request(f.project.id);
    const operation = f.w.cleanup.process(f.project.id);
    await until(() => source(f, entry.workspace.id).resourceStatus === 'CLEANING');
    f.w.tasks.onQueued = undefined;
    f.w.tasks.createAction(f.project.id, {
      description: 'next write',
      executionMode: 'WORKSPACE_WRITE',
    });
    expect(f.w.scheduler.claim(f.project.id)).toBeNull();
    release();
    await operation;
    expect(source(f, entry.workspace.id).resourceStatus).toBe('CLEANUP_FAILED');
    expect(await exists(entry.workspace.path)).toBe(true);
    spy.mockRestore();
    spy = undefined;
    // Cancel the queued action, then retry the same durable resource row.
    const queued = f.w.snapshot(f.project.id).jobs.find((j) => j.jobType === 'ACTION')!;
    f.w.tasks.cancelPending(queued.id);
    await collect(f);
    expect(source(f, entry.workspace.id).resourceStatus).toBe('CLEANED');
  } finally {
    release();
    spy?.mockRestore();
    await f.close();
  }
});

it('reconciles a completed filesystem removal after restart without deleting historical rows', async () => {
  const f = await setup();
  try {
    const entry = await completed(f);
    f.store.db
      .update(workspaces)
      .set({ resourceStatus: 'CLEANING', cleanupResultId: entry.result.id })
      .where(eq(workspaces.id, entry.workspace.id))
      .run();
    f.store.db
      .insert(resourceCleanupClaims)
      .values({ projectId: f.project.id, startedAt: Date.now() })
      .run();
    await git(f.repositoryPath, ['worktree', 'remove', '--force', entry.workspace.path]);
    await f.w.cleanup.recover();
    expect(source(f, entry.workspace.id).resourceStatus).toBe('CLEANED');
    expect(f.w.cleanup.busy(f.project.id)).toBe(false);
    expect((await f.w.scheduler.diff(entry.ticket.id)).diff).toContain('implemented');
    expect(f.w.tasks.ticket(entry.ticket.id).status).toBe('DONE');
  } finally {
    await f.close();
  }
});

it('automatic collection runs through the idle scheduler, while an active read-only Run defers a queued request', async () => {
  const f = await setup();
  try {
    const entry = await completed(f);
    const runningId = id();
    f.store.db
      .insert(runs)
      .values({
        id: runningId,
        projectId: f.project.id,
        workspaceId: entry.workspace.id,
        role: 'DEVELOPER',
        status: 'RUNNING',
        startedAt: Date.now(),
        ...stamp(),
      })
      .run();
    f.w.cleanup.request(f.project.id);
    await f.w.cleanup.process(f.project.id);
    expect(source(f, entry.workspace.id).resourceStatus).toBe('ACTIVE');
    expect(f.w.cleanup.detail(f.project.id).queued).toBe(true);
    f.store.db
      .update(runs)
      .set({ status: 'COMPLETED', finishedAt: Date.now() })
      .where(eq(runs.id, runningId))
      .run();
    f.store.db
      .update(projects)
      .set({ autoCleanupEnabled: true })
      .where(eq(projects.id, f.project.id))
      .run();
    await until(async () => {
      await f.w.scheduler.pump(f.project.id);
      return source(f, entry.workspace.id).resourceStatus === 'CLEANED';
    });
    expect(f.w.cleanup.detail(f.project.id).queued).toBe(false);
  } finally {
    await f.close();
  }
});

it('releases a failed deployment and workspace only when a later acceptance supersedes the action', async () => {
  const f = await setup();
  try {
    const entry = await completed(f);
    const old = await artifact(f, entry);
    const previous = await artifact(f, entry, old.id);
    const current = await artifact(f, entry, previous.id);
    const db = f.store.db;
    db.update(projects).set({ currentDeploymentId: current.id }).run();
    for (const d of [previous, current])
      db.update(deployments)
        .set({ config: { artifactExecution: true } })
        .where(eq(deployments.id, d.id))
        .run();
    f.w.tasks.onQueued = undefined;
    const action = f.w.tasks.createAction(f.project.id, {
      description: 'deploy ticket changes',
      type: 'MAINTENANCE',
      executionMode: 'WORKSPACE_WRITE',
      workspaceId: entry.workspace.id,
      deployAfterTicketId: entry.ticket.id,
    });
    const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === action.id)!;
    db.update(actions).set({ status: 'FAILED' }).where(eq(actions.id, action.id)).run();
    db.update(jobs).set({ status: 'FAILED', activeKey: null }).where(eq(jobs.id, job.id)).run();
    db.update(deployments)
      .set({ jobId: job.id, status: 'FAILED' })
      .where(eq(deployments.id, old.id))
      .run();
    await collect(f);
    expect(source(f, entry.workspace.id).cleanupReason).toContain('任务引用');
    expect(f.w.deployments.get(old.id).artifactStatus).toBe('ACTIVE');
    db.update(ticketAcceptances)
      .set({ finishedAt: Date.now() + 1 })
      .where(eq(ticketAcceptances.resultId, entry.result.id))
      .run();
    await collect(f);
    expect(source(f, entry.workspace.id).resourceStatus).toBe('CLEANED');
    expect(f.w.deployments.get(old.id).artifactStatus).toBe('CLEANED');
    expect(f.w.deployments.get(previous.id).artifactStatus).toBe('ACTIVE');
    expect(f.w.deployments.get(current.id).artifactStatus).toBe('ACTIVE');
    expect(f.w.tasks.action(action.id).status).toBe('FAILED');
    await expect(f.w.scheduler.resume(f.project.id, job.id)).rejects.toThrow('旧任务已失效');
  } finally {
    await f.close();
  }
});

it('retains an expired deployment whose own failed maintenance Job can still be resumed', async () => {
  const f = await setup();
  try {
    const entry = await completed(f);
    const old = await artifact(f, entry);
    const previous = await artifact(f, entry, old.id);
    const current = await artifact(f, entry, previous.id);
    f.store.db
      .update(projects)
      .set({ currentDeploymentId: current.id })
      .where(eq(projects.id, f.project.id))
      .run();
    f.w.tasks.onQueued = undefined;
    const action = f.w.tasks.createAction(f.project.id, {
      description: 'resumable deployment',
      workspaceId: entry.workspace.id,
    });
    const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === action.id)!;
    f.store.db.update(jobs).set({ status: 'FAILED' }).where(eq(jobs.id, job.id)).run();
    f.store.db
      .update(deployments)
      .set({ jobId: job.id, status: 'FAILED' })
      .where(eq(deployments.id, old.id))
      .run();
    await collect(f);
    expect(f.w.deployments.get(old.id).artifactStatus).toBe('ACTIVE');
    expect(f.w.deployments.get(old.id).artifactCleanupReason).toContain('任务引用');
  } finally {
    await f.close();
  }
});

it('retains an unresolved cleanup reservation when the repository is unavailable, without failing server recovery', async () => {
  const f = await setup();
  try {
    const entry = await completed(f);
    f.store.db
      .update(workspaces)
      .set({ resourceStatus: 'CLEANING', cleanupResultId: entry.result.id })
      .where(eq(workspaces.id, entry.workspace.id))
      .run();
    f.store.db
      .update(projects)
      .set({ repositoryPath: join(f.root, 'unavailable-repository') })
      .where(eq(projects.id, f.project.id))
      .run();
    await expect(f.w.cleanup.recover()).resolves.toBeUndefined();
    expect(f.w.cleanup.busy(f.project.id)).toBe(true);
    expect(source(f, entry.workspace.id).cleanupReason).toContain('恢复核验失败');
    expect(await exists(entry.workspace.path)).toBe(true);
  } finally {
    await f.close();
  }
});

it('retains only current and previous published versions, and collects obsolete versions even after source reclamation', async () => {
  const f = await setup();
  try {
    expect(f.w.projects.get(f.project.id)).not.toHaveProperty('artifactRetentionDays');
    const entry = await completed(f);
    const old = await artifact(f, entry, null, 0);
    const young = await artifact(f, entry, old.id, 0);
    const rollback = await artifact(f, entry, young.id, 9);
    const current = await artifact(f, entry, rollback.id, 9);
    const root = join(f.root, 'published');
    for (const d of [old, young, rollback, current]) {
      const release = join(root, d.id);
      await mkdir(release, { recursive: true });
      await writeFile(join(release, 'version.json'), JSON.stringify({ deploymentId: d.id }));
      await registerPublishedResources(d.id, d.artifactPath, {
        directoryRoots: [root],
        directoryVersionPath: 'version.json',
      });
      f.store.db
        .update(deployments)
        .set({
          config: {
            artifactExecution: true,
            publishedResources: { directoryRoots: [root] },
          },
        })
        .where(eq(deployments.id, d.id))
        .run();
    }
    f.store.db
      .update(projects)
      .set({ currentDeploymentId: current.id })
      .where(eq(projects.id, f.project.id))
      .run();
    await collect(f);
    expect(source(f, entry.workspace.id).resourceStatus).toBe('CLEANED');
    expect(f.w.deployments.get(old.id).artifactStatus).toBe('CLEANED');
    expect(await exists(join(root, old.id))).toBe(false);
    for (const d of [rollback, current]) {
      expect(f.w.deployments.get(d.id).artifactStatus).toBe('ACTIVE');
      expect(await exists(join(root, d.id, 'version.json'))).toBe(true);
    }
    // A later Ticket replaces the current site. The former rollback loses
    // protection immediately, even though the original source is already gone.
    const later = await completed(f);
    const next = await artifact(f, later, current.id, 0);
    f.store.db
      .update(projects)
      .set({ currentDeploymentId: next.id })
      .where(eq(projects.id, f.project.id))
      .run();
    await collect(f);
    expect(f.w.deployments.get(rollback.id).artifactStatus).toBe('CLEANED');
    expect(await exists(join(root, rollback.id))).toBe(false);
    expect(f.w.deployments.get(current.id).artifactStatus).toBe('ACTIVE');
    expect(f.w.deployments.get(next.id).artifactStatus).toBe('ACTIVE');
  } finally {
    await f.close();
  }
});

it.each(['wrong owner', 'outside root', 'running process'])(
  'preserves published resources with %s',
  async (reason) => {
    const f = await setup();
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const entry = await completed(f);
      const old = await artifact(f, entry);
      const previous = await artifact(f, entry, old.id);
      const current = await artifact(f, entry, previous.id);
      f.store.db
        .update(projects)
        .set({ currentDeploymentId: current.id })
        .where(eq(projects.id, f.project.id))
        .run();
      const root = join(f.root, 'published');
      const release = join(root, old.id);
      await mkdir(release, { recursive: true });
      await writeFile(
        join(release, 'version.json'),
        JSON.stringify({ deploymentId: reason === 'wrong owner' ? current.id : old.id }),
      );
      await writeFile(
        join(old.artifactPath, 'published-resources.json'),
        JSON.stringify({ directories: [{ path: release, versionPath: 'version.json' }] }),
      );
      f.store.db
        .update(deployments)
        .set({
          config: {
            publishedResources: { directoryRoots: reason === 'outside root' ? [] : [root] },
          },
        })
        .where(eq(deployments.id, old.id))
        .run();
      if (reason === 'running process') {
        child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
          cwd: release,
          stdio: 'ignore',
        });
        await once(child, 'spawn');
      }
      await collect(f);
      expect(
        f.w.deployments.get(old.id).artifactStatus,
        f.w.deployments.get(old.id).artifactCleanupReason ?? '',
      ).toBe('CLEANUP_FAILED');
      expect(await exists(join(release, 'version.json'))).toBe(true);
      expect(await exists(join(old.artifactPath, 'release'))).toBe(true);
    } finally {
      if (child) {
        const ended = once(child, 'exit');
        child.kill('SIGTERM');
        await ended;
      }
      await f.close();
    }
  },
);

it('ignores an exited unreaped child which no longer holds its former workspace directory', async () => {
  const f = await setup();
  let parent: ReturnType<typeof spawn> | undefined;
  try {
    const entry = await completed(f);
    parent = spawn(
      'python3',
      [
        '-c',
        `import os,sys
pid=os.fork()
if pid==0:
 os.chdir(os.environ['TASK_RESOURCE_PATH'])
 os._exit(0)
print(pid,flush=True)
sys.stdin.read(1)
os.waitpid(pid,0)
`,
      ],
      {
        cwd: f.root,
        env: { ...process.env, TASK_RESOURCE_PATH: entry.workspace.path },
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    const [part] = await once(parent.stdout!, 'data');
    const pid = Number(String(part).trim());
    await until(async () => /^State:\s+Z\b/m.test(await readFile(`/proc/${pid}/status`, 'utf8')));
    await collect(f);
    expect(
      source(f, entry.workspace.id).resourceStatus,
      source(f, entry.workspace.id).cleanupReason ?? '',
    ).toBe('CLEANED');
  } finally {
    if (parent) {
      const ended = once(parent, 'exit');
      parent.stdin!.end('x');
      await ended;
    }
    await f.close();
  }
});
