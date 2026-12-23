import { it, expect } from 'vitest';
import { batchVerificationContext } from '../apps/server/src/modules/batch-verification.js';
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
    const workspace = { path: f.repositoryPath, projectId: p };
    const evidence = await batchVerificationContext(db, first, workspace, 'TARGETED');
    const pinned = db
      .select()
      .from(ticketResults)
      .all()
      .filter((r) => Object.values(first.inputs).includes(r.id));
    expect(pinned).toHaveLength(3);
    for (const r of pinned) expect(evidence).toContain(r.runId);
    // The runtime writes result.txt in every Ticket alongside its feature file.
    expect(evidence).toContain('"changedCount":4');
    expect(evidence).toContain('"sharedCount":1');
    expect(evidence).toContain('"shared":[["result.txt"');
    expect(evidence).toContain('避免跑完代表后再跑其余全部实例');
    for (const scope of ['FULL', 'NONE', 'MINIMAL'] as const)
      expect(await batchVerificationContext(db, first, workspace, scope)).toBe('');
    const wrong = await batchVerificationContext(
      db,
      { ...first, inputs: { [pinned[0]!.ticketId]: pinned[1]!.id } },
      workspace,
      'TARGETED',
    );
    expect(wrong).toContain('无可引用的单项通过报告');
    expect(wrong).not.toContain(pinned[1]!.runId);
    expect(
      await batchVerificationContext(
        db,
        { ...first, step: { kind: 'REGENERATE' } },
        workspace,
        'TARGETED',
      ),
    ).toBe('');
    const missing = await batchVerificationContext(
      db,
      { ...first, base: '0'.repeat(40) },
      workspace,
      'TARGETED',
    );
    expect(missing).toContain('不能据此缩减必测项');
    expect(Object.keys(first.rebased ?? {})).toHaveLength(2);
    expect(
      await git(f.repositoryPath, [
        'rev-list',
        '--count',
        '--merges',
        original + '..' + first.commit,
      ]),
    ).toBe('0');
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
    for (const tid of Object.keys(selected)) {
      expect((await f.w.acceptances.detail(tid)).includedInDefaultBranch).toBe(true);
    }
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
    const locked = fixedProject.currentDeploymentId!;
    const refresh = service.request(
      p,
      { [a.id]: a.currentResultId!, [b.id]: b.currentResultId! },
      'MINIMAL',
      false,
      undefined,
      '',
      locked,
    );
    await until(() => f.w.tasks.action(refresh.id).status === 'FAILED', 15000);
    const recovered = await service.retryResolved(p, refresh.id, resolved);
    expect(f.w.tasks.action(recovered.id).reviewBatch?.refreshOf).toBe(locked);
    await until(() => f.w.tasks.action(recovered.id).status === 'COMPLETED', 15000);
    const replacement = f.w.projects.get(p).currentDeploymentId!;
    expect(replacement).not.toBe(locked);
    expect(f.w.projects.get(p).reviewLockId).toBe(replacement);
    await expect(service.retryResolved(p, refresh.id, resolved)).rejects.toThrow('解除验收锁定');
    service.lock(p, replacement, false);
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

it('resolves consecutive conflicts in the private batch before one regeneration and scoped validation', async () => {
  const phases: string[] = [];
  const f = await fixture(async (o) => {
    if (o.role !== 'DEVELOPER') return;
    const file = join(o.cwd, 'README.md');
    if (o.cwd.includes('/batch-')) expect(o.threadId).toBeUndefined();
    if (o.prompt.includes('解决合并冲突：')) {
      expect(o.prompt).toContain('README.md');
      expect(o.prompt).not.toContain('不得修改业务源码');
      expect(await git(o.cwd, ['ls-files', '-u'])).toContain('README.md');
      const ours = await git(o.cwd, ['show', ':2:README.md']);
      const theirs = await git(o.cwd, ['show', ':3:README.md']);
      await writeFile(file, ours + '\n' + theirs + '\n');
      await git(o.cwd, ['add', 'README.md']);
      phases.push('resolve');
    } else if (o.prompt.includes('所有固定成果已合并')) {
      expect(o.prompt).toContain('README.md');
      phases.push('generate');
      await writeFile(join(o.cwd, 'gallery'), await readFile(file));
      await git(o.cwd, ['add', 'gallery']);
    } else if (o.prompt.includes('验证补测：仅运行检查')) {
      phases.push('validate');
      expect(o.prompt).toContain('本次验证范围：MINIMAL');
      expect(o.prompt).not.toContain('组合验证按风险选样');
      expect(o.prompt).toContain('流式计算 SHA-256');
      expect(o.prompt).toContain('禁止对大对象直接 assert.deepEqual');
      expect(o.prompt).toContain('与对应来源单独核验');
      expect(await readFile(join(o.cwd, 'gallery'), 'utf8')).toBe('edition1\nedition2\nedition3\n');
    } else await writeFile(file, o.prompt.match(/edition[123]/)![0] + '\n');
  });
  const site = await reviewSite(f.repositoryPath, f.root);
  try {
    const p = f.project.id;
    f.store.db.update(projects).set({ deploymentMode: 'AUTO' }).run();
    const base = await git(f.repositoryPath, ['rev-parse', 'HEAD']);
    const ts = [1, 2, 3].map((i) =>
      f.w.tasks.createTicket(p, {
        title: 'edition' + i,
        description: 'edition' + i,
        testScope: 'MINIMAL',
        executionAuthorization: 'AUTHORIZED',
      }),
    );
    const latest = () =>
      f.store.db
        .select()
        .from(actions)
        .all()
        .find((a) => a.reviewBatch);
    await until(() => ['FAILED', 'COMPLETED'].includes(latest()?.status ?? ''), 30000);
    expect(f.w.snapshot(p).jobs.find((j) => j.targetId === latest()?.id)?.error).toBeFalsy();
    expect(phases).toEqual(['resolve', 'resolve', 'generate', 'validate']);
    expect(latest()?.reviewBatch?.resolvedFiles).toEqual(['README.md']);
    expect(await readFile(site.builds, 'utf8')).toBe('1');
    expect(await git(f.repositoryPath, ['rev-parse', 'HEAD'])).toBe(base);
    for (const t of ts) expect(f.w.tasks.ticket(t.id).status).toBe('REVIEW');
    await f.w.scheduler.batches.accept(p, f.w.projects.get(p).currentDeploymentId!);
    expect(await readFile(join(f.repositoryPath, 'gallery'), 'utf8')).toBe(
      'edition1\nedition2\nedition3\n',
    );
    for (const t of ts) expect(f.w.tasks.ticket(t.id).status).toBe('DONE');
  } finally {
    await f.close();
    await site.close();
  }
}, 45000);

it.each([1, 2, 'cache', 'noop'] as const)(
  'revalidates after build repair (%s) and bounds attempts without Git changes',
  async (mode) => {
    const count = typeof mode === 'number' ? mode : 1;
    const phases: string[] = [];
    const f = await fixture(async (o) => {
      if (o.role !== 'DEVELOPER') return;
      if (o.prompt.includes('组合验证或构建失败')) {
        phases.push('repair');
        expect(o.prompt).toContain('gallery mismatch');
        if (mode === 'noop') return;
        if (mode === 'cache') return writeFile(join(o.cwd, 'gallery'), 'cached');
        const name =
          phases.filter((p) => p === 'repair').length === 1 ? 'gallery' : 'gallery-index';
        await writeFile(join(o.cwd, name), 'refreshed');
        await git(o.cwd, ['add', name]);
      } else if (o.prompt.includes('验证补测：仅运行检查')) phases.push('check');
    });
    const site = await reviewSite(f.repositoryPath, f.root);
    try {
      const p = f.project.id;
      const script = join(f.repositoryPath, '.workbench/local.mjs');
      await writeFile(
        script,
        (await readFile(script, 'utf8')).replace(
          "if(phase==='build'){",
          "if(phase==='build'){if(!await access('gallery').then(()=>true,()=>false))throw Error('gallery mismatch');" +
            (count === 2
              ? "if(!await access('gallery-index').then(()=>true,()=>false))throw Error('gallery mismatch index');"
              : ''),
        ),
      );
      if (mode === 'cache') {
        await writeFile(join(f.repositoryPath, '.gitignore'), '\ngallery\n', { flag: 'a' });
        await git(f.repositoryPath, ['add', '.gitignore']);
      }
      await git(f.repositoryPath, ['commit', '-am', 'Require gallery']);
      f.store.db.update(projects).set({ deploymentMode: 'AUTO' }).run();
      for (const title of ['one', 'two'])
        f.w.tasks.createTicket(p, {
          title,
          description: title,
          executionAuthorization: 'AUTHORIZED',
        });
      const latest = () =>
        f.store.db
          .select()
          .from(actions)
          .all()
          .find((a) => a.reviewBatch);
      await until(() => ['FAILED', 'COMPLETED'].includes(latest()?.status ?? ''), 30000);
      const error = f.w.snapshot(p).jobs.find((j) => j.targetId === latest()?.id)?.error;
      if (mode === 'noop') {
        expect(error).toContain('没有可用的修复');
        expect(phases).toEqual(['check', 'repair', 'check', 'repair']);
        expect(
          f.store.db
            .select()
            .from(deployments)
            .all()
            .map((d) => d.status),
        ).toEqual(['FAILED', 'FAILED']);
        return;
      }
      expect(error).toBeFalsy();
      expect(phases).toEqual(['check', ...Array(count).fill(['repair', 'check']).flat()]);
      const attempts = f.store.db.select().from(deployments).all();
      expect(attempts.map((d) => d.status)).toEqual([...Array(count).fill('FAILED'), 'READY']);
      expect(attempts[1]?.resultId).not.toBe(attempts[0]?.resultId);
      if (mode === 'cache') {
        expect(latest()?.reviewBatch?.retriedWithoutChanges).toBe(true);
        const results = f.store.db.select().from(ticketResults).all();
        const commits = attempts.map((d) => results.find((r) => r.id === d.resultId)!.commit);
        expect(commits[1]).toBe(commits[0]);
        return;
      }
      expect(
        await git(f.repositoryPath, ['show', latest()!.reviewBatch!.commit + ':gallery']),
      ).toBe('refreshed');
    } finally {
      await f.close();
      await site.close();
    }
  },
  45000,
);

it.each(['markers', 'unrelated'])(
  'does not publish an unsafe conflict resolution (%s)',
  async (mode) => {
    const f = await fixture(async (o) => {
      if (o.role !== 'DEVELOPER') return;
      if (o.prompt.includes('解决合并冲突：')) {
        if (mode === 'unrelated') {
          await writeFile(join(o.cwd, 'README.md'), 'both\n');
          await writeFile(join(o.cwd, 'extra'), 'unrelated');
          await git(o.cwd, ['add', 'extra']);
        }
        await git(o.cwd, ['add', 'README.md']);
      } else if (!o.prompt.includes('验证补测：仅运行检查')) {
        await writeFile(join(o.cwd, 'README.md'), o.prompt.includes('change-a') ? 'a\n' : 'b\n');
      }
    });
    const site = await reviewSite(f.repositoryPath, f.root);
    try {
      const p = f.project.id;
      f.store.db.update(projects).set({ deploymentMode: 'AUTO' }).run();
      const base = await git(f.repositoryPath, ['rev-parse', 'HEAD']);
      for (const title of ['change-a', 'change-b'])
        f.w.tasks.createTicket(p, {
          title,
          description: title,
          executionAuthorization: 'AUTHORIZED',
        });
      const latest = () =>
        f.store.db
          .select()
          .from(actions)
          .all()
          .find((a) => a.reviewBatch);
      await until(() => ['FAILED', 'COMPLETED'].includes(latest()?.status ?? ''), 25000);
      expect(f.w.snapshot(p).jobs.find((j) => j.targetId === latest()?.id)?.error).toContain(
        mode === 'markers' ? '冲突标记' : '冲突范围',
      );
      expect(f.store.db.select().from(deployments).all()).toHaveLength(0);
      expect(await git(f.repositoryPath, ['rev-parse', 'HEAD'])).toBe(base);
    } finally {
      await f.close();
      await site.close();
    }
  },
  35000,
);

it('extends the locked preview with only a revised ticket and rechecks a failed probe once', async () => {
  let revised = false;
  const f = await fixture(async (o) => {
    if (o.role === 'DEVELOPER' && !o.prompt.includes('验证补测：仅运行检查')) {
      const name = o.prompt.includes('camera-edit') ? 'camera' : 'translation';
      await writeFile(join(o.cwd, name), revised ? 'revision' : name);
    }
  });
  const site = await reviewSite(f.repositoryPath, f.root);
  try {
    const p = f.project.id,
      service = f.w.scheduler.batches;
    const create = (title: string) =>
      f.w.tasks.createTicket(p, {
        title,
        description: title,
        executionAuthorization: 'AUTHORIZED',
      });
    const a = create('camera-edit'),
      b = create('translation-edit');
    const inputs = () =>
      Object.fromEntries([a, b].map((t) => [t.id, f.w.tasks.ticket(t.id).currentResultId!]));
    await until(() => [a, b].every((t) => f.w.tasks.ticket(t.id).status === 'REVIEW'));
    f.store.db.update(projects).set({ deploymentMode: 'AUTO' }).run();
    const first = service.request(p, inputs(), 'TARGETED');
    await until(() => f.w.tasks.action(first.id).status === 'COMPLETED', 15000);
    const previous = f.w.tasks.action(first.id).reviewBatch!;
    const current = f.w.projects.get(p).currentDeploymentId!;
    if (!f.w.projects.get(p).reviewLockId) service.lock(p, current, true);
    const runtime = await f.w.runtimes.start(p),
      original = runtime.run.bind(runtime);
    const prompts: string[] = [];
    runtime.run = async (o) => {
      const result = await original(o);
      if (o.role === 'DEVELOPER' && o.prompt.includes('验证补测：仅运行检查')) {
        prompts.push(o.prompt);
        if (prompts.length === 1) {
          const report = JSON.parse(result.text);
          report.tests = [
            { command: 'test', result: 'FAILED', details: 'temporary assertion was incorrect' },
          ];
          result.text = JSON.stringify(report);
        }
      }
      return result;
    };
    revised = true;
    f.w.tasks.requestChanges(a.id, 'revise camera');
    await until(
      () => f.w.tasks.ticket(a.id).status === 'REVIEW' && inputs()[a.id] !== previous.inputs[a.id],
    );
    const refresh = () =>
      f.store.db
        .select()
        .from(actions)
        .all()
        .find((row) => row.reviewBatch?.refreshOf === current);
    await until(() => !!refresh());
    const next = refresh()!;
    await until(() => ['COMPLETED', 'FAILED'].includes(f.w.tasks.action(next.id).status), 15000);
    const done = f.w.tasks.action(next.id);
    expect(done.status).toBe('COMPLETED');
    expect(done.reviewBatch?.incremental).toMatchObject({
      actionId: first.id,
      commit: previous.commit,
      changed: [a.id],
      reuseChecks: true,
    });
    expect(
      await git(f.repositoryPath, [
        'diff',
        '--name-only',
        previous.commit!,
        done.reviewBatch!.commit!,
      ]),
    ).toBe('camera');
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('组合验证按风险选样');
    expect(prompts[0]).not.toContain('涉及核心逻辑或冲突解决时，扩大到相关模块');
    expect(prompts[0]).toContain('上一批组合 {"runId"');
    expect(prompts[0]).toContain('"changedCount":1');
    expect(prompts[0]).toContain('"changed":["camera"]');
    expect(prompts[1]).toContain('仅补验以下');
    expect(prompts[1]).not.toContain('组合验证按风险选样');
    expect(done.reviewBatch?.repaired).toBeFalsy();
    expect(done.reviewBatch?.manual).toBe(false);
    expect(f.w.projects.get(p).reviewLockId).toBe(f.w.projects.get(p).currentDeploymentId);
    expect(f.w.projects.get(p).reviewLockId).not.toBe(current);
  } finally {
    await f.close();
    await site.close();
  }
}, 40000);

it('coalesces locked revisions across the queue even at threshold, excluding unrelated results', async () => {
  let revised = false;
  const f = await fixture(async (o) => {
    if (o.role !== 'DEVELOPER' || o.prompt.includes('验证补测：仅运行检查')) return;
    const name = o.prompt.match(/member-[abc]/)?.[0] ?? 'outsider';
    await writeFile(join(o.cwd, name), revised ? 'new' : 'old');
  });
  const site = await reviewSite(f.repositoryPath, f.root);
  try {
    const p = f.project.id,
      service = f.w.scheduler.batches,
      db = f.store.db;
    const create = (title: string) =>
      f.w.tasks.createTicket(p, {
        title,
        description: title,
        executionAuthorization: 'AUTHORIZED',
      });
    const members = ['member-a', 'member-b', 'member-c'].map(create);
    const inputs = () =>
      Object.fromEntries(members.map((t) => [t.id, f.w.tasks.ticket(t.id).currentResultId!]));
    const batches = () =>
      db
        .select()
        .from(actions)
        .all()
        .filter((a) => a.reviewBatch);
    await until(() => members.every((t) => f.w.tasks.ticket(t.id).status === 'REVIEW'), 12000);
    db.update(projects).set({ deploymentMode: 'AUTO', reviewBatchSize: 1 }).run();
    const old = inputs();
    const first = service.request(p, old, 'TARGETED');
    await until(() => f.w.tasks.action(first.id).status === 'COMPLETED', 15000);
    const lock = f.w.projects.get(p).reviewLockId!;
    const extra = create('unrelated');
    await until(() => f.w.tasks.ticket(extra.id).status === 'REVIEW');
    expect(f.w.tasks.ticket(extra.id).needsBatch).toBe(true);
    revised = true;
    const [a, b] = members;
    // Hold the second revision in planning while the first finishes.
    const analyze = f.w.tasks.onTicketCreated!;
    f.w.tasks.onTicketCreated = (id) => {
      if (id !== b!.id) analyze(id);
    };
    f.w.tasks.requestChanges(b!.id, 'second');
    f.w.tasks.requestChanges(a!.id, 'first');
    await until(
      () => f.w.tasks.ticket(a!.id).status === 'REVIEW' && inputs()[a!.id] !== old[a!.id],
    );
    service.schedule(p);
    expect(batches()).toHaveLength(1);
    expect(f.w.projects.get(p).reviewLockId).toBe(lock);
    const pump = f.w.tasks.onQueued;
    f.w.tasks.onQueued = undefined;
    analyze(b!.id);
    await until(() => f.w.tasks.ticket(b!.id).status === 'QUEUED');
    service.schedule(p);
    expect(batches()).toHaveLength(1);
    expect(f.w.projects.get(p).reviewLockId).toBe(lock);
    f.w.tasks.onQueued = pump;
    await f.w.scheduler.pump(p);
    await until(
      () =>
        batches().some((row) => row.reviewBatch?.refreshOf === lock && row.status === 'COMPLETED'),
      20000,
    );
    service.schedule(p);
    expect(batches()).toHaveLength(2);
    const refresh = batches().find((row) => row.id !== first.id)!;
    expect(refresh.reviewBatch?.inputs).toEqual(inputs());
    expect(
      await git(f.repositoryPath, [
        'rev-list',
        '--count',
        '--merges',
        refresh.reviewBatch!.base + '..' + refresh.reviewBatch!.commit,
      ]),
    ).toBe('0');
    expect(new Set(refresh.reviewBatch?.incremental?.changed)).toEqual(new Set([a!.id, b!.id]));
    expect(f.w.tasks.ticket(extra.id).needsBatch).toBe(true);
    expect(f.w.projects.get(p).reviewLockId).not.toBe(lock);
    expect(f.w.projects.get(p).reviewLockId).toBe(f.w.projects.get(p).currentDeploymentId);
    expect(await readFile(site.builds, 'utf8')).toBe('2');
  } finally {
    await f.close();
    await site.close();
  }
}, 50000);
