import { it, expect } from 'vitest';
import { fixture, until } from './helpers.js';
import { reviewSite } from './deployment-review-helpers.js';
import {
  projects,
  actions,
  deployments,
  ticketAcceptances,
  ticketResults,
} from '@workbench/database';
import { git } from '../apps/server/src/infrastructure/git.js';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';

it('publishes at three while queued, flushes the tail, isolates exclusions and accepts exactly the deployed combination', async () => {
  const log: string[] = [];
  const f = await fixture(async (options) => {
    if (options.role !== 'DEVELOPER') return;
    if (options.prompt.includes('验证补测：仅运行检查')) {
      log.push('batch');
      return;
    }
    const name = options.prompt.match(/feature-[1-9]/)?.[0]!;
    log.push(name);
    await writeFile(join(options.cwd, name), name);
  });
  const site = await reviewSite(f.repositoryPath, f.root);
  try {
    const db = f.store.db,
      p = f.project.id;
    db.update(projects).set({ deploymentMode: 'AUTO' }).run();
    const create = (n: number) =>
      f.w.tasks.createTicket(p, {
        title: 'feature-' + n,
        description: 'feature-' + n,
        executionAuthorization: 'AUTHORIZED',
      });
    const ts = [1, 2, 3, 4].map(create);
    const batches = () =>
      db
        .select()
        .from(actions)
        .all()
        .filter((a) => a.reviewBatch);
    const wait = async (n: number) => {
      await until(
        () => batches().length === n && ['FAILED', 'COMPLETED'].includes(batches().at(-1)!.status),
        20000,
      );
      const a = batches().at(-1)!;
      expect(f.w.snapshot(p).jobs.find((j) => j.targetId === a.id)?.error).toBeFalsy();
      expect(a.status).toBe('COMPLETED');
      return a.reviewBatch!;
    };
    const original = await git(f.repositoryPath, ['rev-parse', 'HEAD']);
    const first = await wait(1);
    expect(Object.keys(first.inputs)).toHaveLength(3);
    const second = await wait(2);
    expect(Object.keys(second.inputs)).toHaveLength(4);
    expect(log.indexOf('batch')).toBe(3);
    expect(await readFile(site.builds, 'utf8')).toBe('2');
    expect(await git(f.repositoryPath, ['rev-parse', 'HEAD'])).toBe(original);
    const service = f.w.scheduler.batches;
    const project = () => f.w.projects.get(p);
    const old = project().currentDeploymentId!;
    service.lock(p, old, true);
    const last = create(5);
    await until(() => f.w.tasks.ticket(last.id).status === 'REVIEW');
    await f.w.scheduler.pump(p);
    expect(batches()).toHaveLength(2);
    const selected = { ...second.inputs };
    delete selected[ts[1]!.id];
    service.request(p, selected, 'NONE');
    const partial = await wait(3);
    expect(project().reviewLockId).toBe(project().currentDeploymentId);
    await expect(service.accept(p, old)).rejects.toThrow();
    await service.accept(p, project().currentDeploymentId!);
    expect(await git(f.repositoryPath, ['rev-parse', 'HEAD'])).toBe(partial.commit);
    expect(await git(f.repositoryPath, ['ls-files', 'feature-*'])).toBe(
      'feature-1\nfeature-3\nfeature-4',
    );
    expect(f.w.tasks.ticket(ts[1]!.id).status).toBe('REVIEW');
    expect(f.w.tasks.ticket(last.id).status).toBe('REVIEW');
    expect(
      db
        .select()
        .from(ticketAcceptances)
        .all()
        .filter((a) => a.status === 'COMPLETED'),
    ).toHaveLength(3);
    for (const [key, rid] of Object.entries(selected))
      expect(f.w.tasks.ticket(key)).toMatchObject({ status: 'DONE', currentResultId: rid });
    expect(
      db
        .select()
        .from(deployments)
        .all()
        .filter((d) => d.status === 'READY').length,
    ).toBeGreaterThanOrEqual(3);
  } finally {
    await f.close();
    await site.close();
  }
}, 60000);

it('rejects missing dependencies and stale main, reports conflicts without overwriting the live site', async () => {
  const f = await fixture(async (o) => {
    if (o.role === 'DEVELOPER' && !o.prompt.includes('验证补测：仅运行检查'))
      await writeFile(
        join(o.cwd, 'README.md'),
        o.prompt.includes('conflicting-edit') ? 'B\n' : 'A\n',
      );
  });
  const site = await reviewSite(f.repositoryPath, f.root);
  try {
    const p = f.project.id,
      db = f.store.db,
      service = f.w.scheduler.batches;
    db.update(projects).set({ deploymentMode: 'AUTO', reviewBatchSize: 0 }).run();
    const create = async (title: string, dependsOn: string[] = []) => {
      const t = f.w.tasks.createTicket(p, {
        title,
        description: title,
        executionAuthorization: 'AUTHORIZED',
        dependsOn,
      });
      await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW', 10000);
      return f.w.tasks.ticket(t.id);
    };
    const a = await create('first');
    const b = await create('conflicting-edit');
    const child = await create('dependent', [a.id]);
    expect(() => service.request(p, { [child.id]: child.currentResultId! }, 'MINIMAL')).toThrow(
      '需要同时选择',
    );
    const live = f.w.projects.get(p).currentDeploymentId;
    const conflict = service.request(
      p,
      { [a.id]: a.currentResultId!, [b.id]: b.currentResultId! },
      'MINIMAL',
    );
    await until(() => f.w.tasks.action(conflict.id).status === 'FAILED');
    expect(f.w.snapshot(p).jobs.find((j) => j.targetId === conflict.id)?.error).toContain(
      'README.md',
    );
    expect(f.w.projects.get(p).currentDeploymentId).toBe(live);
    const base = await git(f.repositoryPath, ['rev-parse', 'HEAD']);
    const commits = [a, b].map(
      (t) =>
        db
          .select()
          .from(ticketResults)
          .all()
          .find((r) => r.id === t.currentResultId)!.commit,
    );
    await expect(service.retryResolved(p, conflict.id, commits[0]!)).rejects.toThrow(
      '全部固定成果',
    );
    const resolved = await git(f.repositoryPath, [
      'commit-tree',
      commits[0] + '^{tree}',
      '-p',
      base,
      '-p',
      commits[0]!,
      '-p',
      commits[1]!,
      '-m',
      'Resolve the two edits using the first text',
    ]);
    const fixed = await service.retryResolved(p, conflict.id, resolved, 'Verify combined changes');
    expect(fixed.description).toContain('Verify combined changes');
    await until(() => f.w.tasks.action(fixed.id).status === 'COMPLETED', 15000);
    const fixedProject = f.w.projects.get(p);
    expect(f.w.tasks.action(fixed.id).reviewBatch?.commit).toBe(resolved);
    expect(await git(f.repositoryPath, ['rev-parse', 'HEAD'])).toBe(base);
    expect(fixedProject.reviewLockId).toBe(fixedProject.currentDeploymentId);
    await expect(service.retryResolved(p, conflict.id, resolved)).rejects.toThrow('解除验收锁定');
    service.lock(p, fixedProject.currentDeploymentId!, false);
    const retry = service.request(
      p,
      { [a.id]: a.currentResultId!, [child.id]: child.currentResultId! },
      'MINIMAL',
    );
    await until(() => f.w.tasks.action(retry.id).status === 'COMPLETED');
    const deployed = f.w.projects.get(p).currentDeploymentId!;
    await git(f.repositoryPath, ['commit', '--allow-empty', '-m', 'external update']);
    await expect(service.accept(p, deployed)).rejects.toThrow('主分支');
    expect(f.w.tasks.ticket(a.id).status).toBe('REVIEW');
    expect(db.select().from(ticketAcceptances).all()).toHaveLength(0);
  } finally {
    await f.close();
    await site.close();
  }
}, 45000);
