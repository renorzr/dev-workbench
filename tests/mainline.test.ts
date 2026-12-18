import { expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Fastify from 'fastify';
import {
  tickets,
  ticketResults,
  ticketAcceptances,
  ticketIntegrations,
  actions,
  openDatabase,
} from '@workbench/database';
import { fixture, until } from './helpers.js';
import { git, gitSnapshot, snapshotHash } from '../apps/server/src/infrastructure/git.js';
import { Preparations } from '../apps/server/src/modules/preparations.js';
import { registerRoutes } from '../apps/server/src/routes.js';
import { Workbench } from '../apps/server/src/workbench.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function feature(f: Fixture, title = 'Feature') {
  const ticket = f.w.tasks.createTicket(f.project.id, {
    title,
    description: title,
    executionAuthorization: 'AUTHORIZED',
  });
  await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
  f.w.acceptances.onQueued = undefined;
  f.w.mainline.onQueued = undefined;
  const current = f.w.tasks.ticket(ticket.id);
  const result = f.store.db
    .select()
    .from(ticketResults)
    .where(eq(ticketResults.id, current.currentResultId!))
    .get()!;
  return { ticket: current, result, workspace: (await f.w.scheduler.diff(ticket.id)).workspace! };
}
async function advance(f: Fixture) {
  await writeFile(join(f.repositoryPath, 'main-change.txt'), 'new main feature\n');
  await git(f.repositoryPath, ['add', 'main-change.txt']);
  await git(f.repositoryPath, ['commit', '-m', 'Main advanced']);
  return git(f.repositoryPath, ['rev-parse', 'HEAD']);
}
async function historical(f: Fixture) {
  const entry = await feature(f);
  f.store.db.update(tickets).set({ status: 'DONE' }).where(eq(tickets.id, entry.ticket.id)).run();
  return entry;
}

it('refuses dirty checked-out main without changing its index and retries after the user clears the changes', async () => {
  const f = await fixture();
  try {
    const a = await feature(f);
    await writeFile(join(f.repositoryPath, 'personal.txt'), 'keep me');
    await git(f.repositoryPath, ['add', 'personal.txt']);
    const before = await gitSnapshot(f.repositoryPath),
      index = await git(f.repositoryPath, ['diff', '--cached']);
    const requested = await f.w.acceptances.request(a.ticket.id, a.result.id, null);
    await f.w.acceptances.process(f.project.id);
    expect(f.w.tasks.ticket(a.ticket.id).status).toBe('REVIEW');
    expect((await f.w.acceptances.detail(a.ticket.id)).acceptance?.error).toContain('未提交修改');
    expect(await gitSnapshot(f.repositoryPath)).toEqual(before);
    expect(await git(f.repositoryPath, ['diff', '--cached'])).toBe(index);
    await git(f.repositoryPath, ['reset', '--', 'personal.txt']);
    await rm(join(f.repositoryPath, 'personal.txt'));
    expect((await f.w.acceptances.request(a.ticket.id, a.result.id, null)).id).toBe(requested.id);
    await f.w.acceptances.process(f.project.id);
    expect(f.w.tasks.ticket(a.ticket.id).status).toBe('DONE');
    expect(await git(f.repositoryPath, ['rev-parse', 'main'])).toBe(a.result.commit);
  } finally {
    await f.close();
  }
});

it('backfills historical DONE results with no acceptance ledger and deduplicates active requests', async () => {
  const f = await fixture();
  try {
    const a = await historical(f),
      main = await git(f.repositoryPath, ['rev-parse', 'main']);
    const selection = [{ ticketId: a.ticket.id, resultId: a.result.id }];
    const [first] = await f.w.mainline.requestBackfills(f.project.id, main, selection);
    const [duplicate] = await f.w.mainline.requestBackfills(f.project.id, main, selection);
    expect(duplicate.id).toBe(first.id);
    await f.w.mainline.process(f.project.id);
    expect(await git(f.repositoryPath, ['rev-parse', 'main'])).toBe(a.result.commit);
    expect(f.w.tasks.ticket(a.ticket.id).status).toBe('DONE');
    expect(f.store.db.select().from(ticketAcceptances).all()).toHaveLength(0);
    const detail = await f.w.acceptances.detail(a.ticket.id);
    expect(detail.includedInDefaultBranch).toBe(true);
    expect(detail.mainline.integration?.status).toBe('COMPLETED');
  } finally {
    await f.close();
  }
});

it('rejects stale batch previews and cross-project/result substitutions before enqueueing any item', async () => {
  const f = await fixture();
  try {
    const a = await historical(f),
      main = await git(f.repositoryPath, ['rev-parse', 'main']);
    await expect(
      f.w.mainline.requestBackfills(f.project.id, 'old', [
        { ticketId: a.ticket.id, resultId: a.result.id },
      ]),
    ).rejects.toMatchObject({ code: 'MAINLINE_CHANGED' });
    await expect(
      f.w.mainline.requestBackfills(f.project.id, main, [
        { ticketId: a.ticket.id, resultId: a.result.id },
        { ticketId: 'missing', resultId: a.result.id },
      ]),
    ).rejects.toMatchObject({ code: 'RESULT_CHANGED' });
    expect(f.store.db.select().from(ticketIntegrations).all()).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('updates the actual default-branch checkout and preserves a different branch in the primary directory', async () => {
  const f = await fixture();
  try {
    const a = await feature(f);
    await git(f.repositoryPath, ['switch', '-c', 'personal-branch']);
    const path = join(f.root, 'main checkout');
    await git(f.repositoryPath, ['worktree', 'add', path, 'main']);
    const primary = await gitSnapshot(f.repositoryPath);
    await f.w.acceptances.request(a.ticket.id, a.result.id, null);
    await f.w.acceptances.process(f.project.id);
    expect(f.w.tasks.ticket(a.ticket.id).status).toBe('DONE');
    expect(await readFile(join(path, 'result.txt'), 'utf8')).toBe('implemented\n');
    expect(await gitSnapshot(f.repositoryPath)).toEqual(primary);
  } finally {
    await f.close();
  }
});

it('atomically updates an un-checked-out default branch without switching the user branch', async () => {
  const f = await fixture();
  try {
    const a = await feature(f);
    await git(f.repositoryPath, ['switch', '-c', 'personal-branch']);
    const primary = await gitSnapshot(f.repositoryPath);
    await f.w.acceptances.request(a.ticket.id, a.result.id, null);
    await f.w.acceptances.process(f.project.id);
    expect(await git(f.repositoryPath, ['rev-parse', 'main'])).toBe(a.result.commit);
    expect(await gitSnapshot(f.repositoryPath)).toEqual(primary);
  } finally {
    await f.close();
  }
});

it('recovers a backfill after Git advanced but before its completed record was saved', async () => {
  const f = await fixture();
  try {
    const a = await historical(f),
      main = await git(f.repositoryPath, ['rev-parse', 'main']);
    const [op] = await f.w.mainline.requestBackfills(f.project.id, main, [
      { ticketId: a.ticket.id, resultId: a.result.id },
    ]);
    f.store.db
      .update(ticketIntegrations)
      .set({ status: 'RUNNING', beforeCommit: main })
      .where(eq(ticketIntegrations.id, op.id))
      .run();
    await git(f.repositoryPath, ['merge', '--ff-only', a.result.commit]);
    const path = join(f.root, 'recover.db');
    await f.store.sqlite.backup(path);
    const store = openDatabase(path),
      w = new Workbench(store.db, f.root, () => {});
    try {
      w.mainline.recover();
      await w.mainline.process(f.project.id);
      expect(store.db.select().from(ticketIntegrations).all()).toMatchObject([
        { id: op.id, status: 'COMPLETED', beforeCommit: main, mergedCommit: a.result.commit },
      ]);
      expect(await git(f.repositoryPath, ['rev-parse', 'main'])).toBe(a.result.commit);
    } finally {
      await w.close();
      store.close();
    }
  } finally {
    await f.close();
  }
});

it('creates a separately tested integrated result while preserving later changes in the old worktree', async () => {
  const f = await fixture();
  try {
    const a = await feature(f),
      main = await advance(f);
    await writeFile(join(a.workspace.path, 'later.txt'), 'not part of this preparation');
    const old = await gitSnapshot(a.workspace.path);
    const requested = await f.w.acceptances.request(a.ticket.id, a.result.id, null);
    await f.w.acceptances.process(f.project.id);
    expect((await f.w.acceptances.detail(a.ticket.id)).acceptance?.status).toBe('FAILED');
    expect(await git(f.repositoryPath, ['rev-parse', 'main'])).toBe(main);
    const action = await new Preparations(f.store.db, f.root, f.w.tasks).request(a.ticket.id, {
      resultId: a.result.id,
      includeChanges: false,
    });
    await until(() => f.w.tasks.action(action.id).status === 'COMPLETED', 12000);
    const updated = f.w.tasks.ticket(a.ticket.id);
    expect(updated.status).toBe('REVIEW');
    expect(updated.currentResultId).not.toBe(a.result.id);
    const result = f.store.db
      .select()
      .from(ticketResults)
      .where(eq(ticketResults.id, updated.currentResultId!))
      .get()!;
    expect(
      await git(f.repositoryPath, ['rev-list', '--count', '--merges', main + '..' + result.commit]),
    ).toBe('0');
    expect(await git(f.repositoryPath, ['rev-parse', result.commit + '^'])).toBe(main);
    expect(await git(f.repositoryPath, ['show', `${result.commit}:main-change.txt`])).toBe(
      'new main feature',
    );
    await expect(
      git(f.repositoryPath, ['show', `${result.commit}:later.txt`]),
    ).rejects.toBeTruthy();
    expect(await gitSnapshot(a.workspace.path)).toEqual(old);
    await f.w.acceptances.request(a.ticket.id, result.id, null);
    await f.w.acceptances.process(f.project.id);
    expect(f.w.tasks.ticket(a.ticket.id).status).toBe('DONE');
    expect(await git(f.repositoryPath, ['rev-parse', 'main'])).toBe(result.commit);
    expect(
      f.store.db
        .select()
        .from(ticketAcceptances)
        .all()
        .find((row) => row.id === requested.id)?.status,
    ).toBe('FAILED');
  } finally {
    await f.close();
  }
});

it('includes exactly the previewed staged/untracked changes in a new result and retains the original worktree/index', async () => {
  const f = await fixture();
  try {
    const a = await feature(f);
    await writeFile(join(a.workspace.path, 'new.txt'), 'selected new change');
    await git(a.workspace.path, ['add', 'new.txt']);
    const old = await gitSnapshot(a.workspace.path),
      index = await git(a.workspace.path, ['diff', '--cached']);
    const action = await new Preparations(f.store.db, f.root, f.w.tasks).request(a.ticket.id, {
      resultId: a.result.id,
      includeChanges: true,
      workspaceHash: snapshotHash(old),
    });
    await until(() => f.w.tasks.action(action.id).status === 'COMPLETED', 12000);
    const updated = f.w.tasks.ticket(a.ticket.id),
      result = f.store.db
        .select()
        .from(ticketResults)
        .where(eq(ticketResults.id, updated.currentResultId!))
        .get()!;
    expect(result.id).not.toBe(a.result.id);
    expect(await git(f.repositoryPath, ['show', `${result.commit}:new.txt`])).toBe(
      'selected new change',
    );
    expect(await gitSnapshot(a.workspace.path)).toEqual(old);
    expect(await git(a.workspace.path, ['diff', '--cached'])).toBe(index);
  } finally {
    await f.close();
  }
});

it('rejects later edits both at preview submission and before queued preparation runs', async () => {
  const f = await fixture();
  try {
    const a = await feature(f),
      prepare = new Preparations(f.store.db, f.root, f.w.tasks);
    await writeFile(join(a.workspace.path, 'later.txt'), 'v1');
    const hash = snapshotHash(await gitSnapshot(a.workspace.path));
    await expect(
      prepare.request(a.ticket.id, {
        resultId: a.result.id,
        includeChanges: true,
        workspaceHash: 'stale',
      }),
    ).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' });
    f.w.tasks.onQueued = undefined;
    const action = await prepare.request(a.ticket.id, {
      resultId: a.result.id,
      includeChanges: true,
      workspaceHash: hash,
    });
    await writeFile(join(a.workspace.path, 'later.txt'), 'v2');
    await f.w.scheduler.pump(f.project.id);
    await until(() => f.w.tasks.action(action.id).status === 'FAILED');
    expect(f.w.tasks.ticket(a.ticket.id).currentResultId).toBe(a.result.id);
    expect(await readFile(join(a.workspace.path, 'later.txt'), 'utf8')).toBe('v2');
  } finally {
    await f.close();
  }
});

it('exposes exact new-file differences and legacy recovery without inventing an old acceptance', async () => {
  const f = await fixture(),
    app = Fastify();
  registerRoutes(app, f.w);
  try {
    const a = await feature(f);
    f.store.db
      .update(tickets)
      .set({ currentResultId: null, status: 'DONE' })
      .where(eq(tickets.id, a.ticket.id))
      .run();
    await writeFile(join(a.workspace.path, 'new.txt'), 'new changes');
    const diff = await app.inject(`/api/tickets/${a.ticket.id}/acceptance/workspace-diff`);
    expect(diff.statusCode).toBe(200);
    expect(diff.json().diff).toContain('+new changes');
    const response = await app.inject({
      method: 'POST',
      url: `/api/tickets/${a.ticket.id}/prepare-acceptance`,
      payload: { resultId: null, includeChanges: true, workspaceHash: diff.json().hash },
    });
    expect(response.statusCode).toBe(202);
    await until(() => f.w.tasks.action(response.json().id).status === 'COMPLETED', 12000);
    expect(f.w.tasks.ticket(a.ticket.id)).toMatchObject({ status: 'REVIEW' });
    expect(f.w.tasks.ticket(a.ticket.id).currentResultId).toBeTruthy();
    expect(f.store.db.select().from(ticketAcceptances).all()).toHaveLength(0);
  } finally {
    await app.close();
    await f.close();
  }
});

it('preserves an unresolved conflict and allows the same preparation task to resume after resolution', async () => {
  let resolveConflict = false;
  const f = await fixture(async (options) => {
    if (options.role !== 'DEVELOPER') return;
    if (options.prompt.includes('为 T-')) {
      if (resolveConflict) {
        await writeFile(join(options.cwd, 'README.md'), 'A plus B\n');
        await git(options.cwd, ['add', 'README.md']);
        await git(options.cwd, [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.test',
          'commit',
          '-m',
          'Resolve both features',
        ]);
      }
    } else await writeFile(join(options.cwd, 'README.md'), 'A\n');
  });
  try {
    const a = await feature(f);
    await writeFile(join(f.repositoryPath, 'README.md'), 'B\n');
    await git(f.repositoryPath, ['add', 'README.md']);
    await git(f.repositoryPath, ['commit', '-m', 'Other feature']);
    const main = await git(f.repositoryPath, ['rev-parse', 'main']);
    const action = await new Preparations(f.store.db, f.root, f.w.tasks).request(a.ticket.id, {
      resultId: a.result.id,
      includeChanges: false,
    });
    await until(() => f.w.tasks.action(action.id).status === 'FAILED', 12000);
    expect(await git(f.repositoryPath, ['rev-parse', 'main'])).toBe(main);
    expect(f.w.tasks.ticket(a.ticket.id).currentResultId).toBe(a.result.id);
    const target = f.w.tasks.action(action.id),
      job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === target.id)!;
    expect(
      await git(
        f.w.snapshot(f.project.id).workspaces.find((w) => w.id === target.workspaceId)!.path,
        ['ls-files', '--unmerged'],
      ),
    ).toContain('README.md');
    resolveConflict = true;
    await f.w.scheduler.resume(f.project.id, job.id);
    await until(() => f.w.tasks.action(action.id).status === 'COMPLETED', 12000);
    const result = f.store.db
      .select()
      .from(ticketResults)
      .where(eq(ticketResults.id, f.w.tasks.ticket(a.ticket.id).currentResultId!))
      .get()!;
    expect(await git(f.repositoryPath, ['show', `${result.commit}:README.md`])).toBe('A plus B');
  } finally {
    await f.close();
  }
});

it('offers a bound maintenance task for reviewed main-workspace changes and rejects a changed preview', async () => {
  const f = await fixture(async (options) => {
    if (options.role === 'DEVELOPER' && options.prompt.includes('处理用户已预览的')) {
      await git(options.cwd, ['add', 'main-local.txt', 'result.txt']);
      await git(options.cwd, ['commit', '-m', 'Validate reviewed main edits']);
    }
  });
  try {
    await writeFile(join(f.repositoryPath, 'main-local.txt'), 'local main work');
    const preview = await f.w.mainline.workspaceChanges(f.project.id);
    expect(preview.diff).toContain('+local main work');
    await expect(f.w.mainline.requestWorkspaceTask(f.project.id, 'stale')).rejects.toMatchObject({
      code: 'WORKSPACE_CHANGED',
    });
    f.w.mainline.onQueued = undefined;
    const action = await f.w.mainline.requestWorkspaceTask(f.project.id, preview.hash);
    const same = await f.w.mainline.requestWorkspaceTask(f.project.id, preview.hash);
    expect(same.id).toBe(action.id);
    await f.w.scheduler.pump(f.project.id);
    await until(() => f.w.tasks.action(action.id).status === 'COMPLETED', 12000);
    expect(await git(f.repositoryPath, ['show', 'main:main-local.txt'])).toBe('local main work');
    expect(await git(f.repositoryPath, ['status', '--porcelain'])).toBe('');
  } finally {
    await f.close();
  }
});

it('does not run a queued main-workspace task after the reviewed modifications change', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.repositoryPath, 'main-local.txt'), 'reviewed');
    const preview = await f.w.mainline.workspaceChanges(f.project.id);
    f.w.mainline.onQueued = undefined;
    const action = await f.w.mainline.requestWorkspaceTask(f.project.id, preview.hash);
    await writeFile(join(f.repositoryPath, 'main-local.txt'), 'new user edit');
    const before = await gitSnapshot(f.repositoryPath);
    await f.w.scheduler.pump(f.project.id);
    await until(() => f.w.tasks.action(action.id).status === 'FAILED');
    expect(await gitSnapshot(f.repositoryPath)).toEqual(before);
    expect(await git(f.repositoryPath, ['rev-parse', 'main'])).toBe(preview.head);
  } finally {
    await f.close();
  }
});

it('distinguishes an already-merged older result from a result that includes the latest main', async () => {
  const f = await fixture();
  try {
    const a = await feature(f);
    await f.w.acceptances.request(a.ticket.id, a.result.id, null);
    await f.w.acceptances.process(f.project.id);
    await advance(f);
    const detail = await f.w.acceptances.detail(a.ticket.id);
    expect(detail.mainline.state).toBe('INCLUDED');
    expect(detail.mainline.containsMain).toBe(false);
    const action = await new Preparations(f.store.db, f.root, f.w.tasks).request(a.ticket.id, {
      resultId: a.result.id,
      includeChanges: false,
    });
    await until(() => f.w.tasks.action(action.id).status === 'COMPLETED', 12000);
    const updated = await f.w.acceptances.detail(a.ticket.id);
    expect(updated.mainline.containsMain).toBe(true);
    expect(f.w.tasks.ticket(a.ticket.id).status).toBe('REVIEW');
  } finally {
    await f.close();
  }
});
