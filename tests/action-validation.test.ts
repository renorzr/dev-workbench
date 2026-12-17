import { it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { actions, runs, jobs, projectClaims } from '@workbench/database';
import { fixture, until } from './helpers.js';
import { ActionValidation } from '../apps/server/src/modules/action-validation.js';
import { git } from '../apps/server/src/infrastructure/git.js';
import {
  validateActionReport,
  actionTestInstructions,
} from '../apps/server/src/modules/execution-policy.js';
import type { RunOptions } from '@workbench/runtime-adapter';
import type { TestScope } from '@workbench/shared';

const report = (scope: TestScope) => ({
  outcome: 'COMPLETED' as const,
  summary: '检查完成',
  tests: [{ command: 'targeted-check', result: 'PASSED' as const, details: 'ran now' }],
  remaining: [],
  diagnostics: [],
  coverage: {
    scope,
    reason: '按本次范围选择检查',
    covered: ['目标模块'],
    omitted: [{ check: '额外长途实飞', reason: '未纳入本轮范围', required: false }],
    references: [] as { runId: string; reason: string }[],
  },
});

it('defaults maintenance to targeted, investigations and explicit commands to minimal, without granting full read-only tests', async () => {
  const f = await fixture();
  try {
    f.w.tasks.onQueued = undefined;
    expect(f.w.tasks.createAction(f.project.id, { description: 'maintenance' }).testScope).toBe(
      'TARGETED',
    );
    expect(
      f.w.tasks.createAction(f.project.id, {
        description: 'investigate',
        type: 'INVESTIGATION',
        executionMode: 'READ_ONLY',
      }).testScope,
    ).toBe('MINIMAL');
    expect(
      f.w.tasks.createAction(f.project.id, { description: 'specific command', type: 'COMMAND' })
        .testScope,
    ).toBe('MINIMAL');
    expect(
      f.w.tasks.createAction(f.project.id, {
        description: 'quick syntax check',
        testScope: 'MINIMAL',
      }).testScope,
    ).toBe('MINIMAL');
    expect(
      f.w.tasks.createAction(f.project.id, { description: 'full regression', testScope: 'FULL' })
        .testScope,
    ).toBe('FULL');
    expect(() =>
      f.w.tasks.createAction(f.project.id, {
        description: 'invalid',
        executionMode: 'READ_ONLY',
        testScope: 'FULL',
      }),
    ).toThrow('只读调查');
    expect(() =>
      f.w.tasks.createAction(f.project.id, { description: 'invalid', testScope: 'INVALID' }),
    ).toThrow();
  } finally {
    await f.close();
  }
});

it('distinguishes optional omitted checks from missing required full coverage and does not count historical references as executed tests', () => {
  const targeted = report('TARGETED');
  expect(validateActionReport(targeted, 'TARGETED', false).outcome).toBe('COMPLETED');
  const full = report('FULL');
  expect(validateActionReport(full, 'FULL', true).outcome).toBe('COMPLETED');
  expect(validateActionReport({ ...full, coverage: undefined }, 'FULL', true).outcome).toBe(
    'FAILED',
  );
  expect(validateActionReport(targeted, 'FULL', false).outcome).toBe('FAILED');
  expect(
    validateActionReport(
      {
        ...full,
        tests: [],
        coverage: { ...full.coverage, references: [{ runId: 'past', reason: 'old pass' }] },
      },
      'FULL',
      true,
    ).outcome,
  ).toBe('FAILED');
  expect(
    validateActionReport(
      {
        ...full,
        coverage: {
          ...full.coverage,
          omitted: [{ check: 'required regression', reason: 'not run', required: true }],
        },
      },
      'FULL',
      true,
    ).outcome,
  ).toBe('FAILED');
  expect(
    validateActionReport(
      { ...full, tests: [{ command: 'full', result: 'NOT_RUN', details: 'missing' }] },
      'FULL',
      true,
    ).outcome,
  ).toBe('FAILED');
  expect(validateActionReport({ ...full, coverage: undefined }, null, false).outcome).toBe(
    'COMPLETED',
  );
});

it('scopes prompts and freezes scope in Run metadata while preserving legacy Action requirements', async () => {
  const seen: RunOptions[] = [];
  const f = await fixture(async (o) => {
    if (o.role !== 'MONITOR') seen.push(o);
  });
  try {
    const a = f.w.tasks.createAction(f.project.id, {
      description: 'only inspect config',
      testScope: 'MINIMAL',
    });
    await until(() => f.w.tasks.action(a.id).status === 'COMPLETED');
    expect(seen[0]!.prompt).toContain('本次验证范围：MINIMAL');
    expect(seen[0]!.prompt).toContain('本 Action 没有自动部署要求');
    expect(seen[0]!.prompt).not.toContain('返回 COMPLETED 后工作台会自动构建');
    expect(seen[0]!.prompt).not.toContain('交付要求：当前独立工作区必须包含项目最新默认分支');
    const r = f.w
      .snapshot(f.project.id)
      .runs.find(
        (r) => r.jobId === f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === a.id)!.id,
      )!;
    expect(r.resumeContext?.testPolicy).toMatchObject({ scope: 'MINIMAL', willDeploy: false });
    expect(r.report?.coverage).toMatchObject({ scope: 'MINIMAL' });
    f.w.tasks.onQueued = undefined;
    const legacy = f.w.tasks.createAction(f.project.id, { description: 'legacy request' });
    f.store.db.update(actions).set({ testScope: null }).where(eq(actions.id, legacy.id)).run();
    await f.w.scheduler.pump(f.project.id);
    await until(() => f.w.tasks.action(legacy.id).status === 'COMPLETED');
    expect(seen.at(-1)!.prompt).not.toContain('本次验证范围：');
    expect(seen.at(-1)!.prompt).toContain('返回 COMPLETED 后工作台会自动构建');
  } finally {
    await f.close();
  }
});

it('separates backend-required deployment checks from model-selected tests and keeps explicit commands bounded', () => {
  const common = {
    scope: 'TARGETED' as const,
    type: 'MAINTENANCE',
    readOnly: false,
    validationOnly: false,
    willDeploy: true,
  };
  const prompt = actionTestInstructions(common);
  expect(prompt).toContain('不要为交付流程预先重复');
  expect(prompt).toContain('不绕过部署配方');
  expect(
    actionTestInstructions({ ...common, scope: 'MINIMAL', type: 'COMMAND', willDeploy: false }),
  ).toContain('指定命令 Action');
  expect(actionTestInstructions({ ...common, scope: 'MINIMAL', readOnly: true })).toContain(
    'tests 可为空',
  );
});

async function completed(f: Awaited<ReturnType<typeof fixture>>) {
  const a = f.w.tasks.createAction(f.project.id, {
    description: 'ORIGINAL_OPERATION_MUST_NOT_REPEAT',
  });
  await until(() => f.w.tasks.action(a.id).status === 'COMPLETED');
  return a;
}

it('previews the exact source version, deduplicates queued full supplements and never repeats the original operation', async () => {
  const seen: RunOptions[] = [];
  const f = await fixture(async (o) => {
    if (o.role === 'DEVELOPER') seen.push(o);
  });
  try {
    const source = await completed(f);
    f.w.tasks.onQueued = undefined;
    const validation = new ActionValidation(f.store.db, f.w.tasks);
    const preview = await validation.preview(source.id);
    expect(preview.sourceChanged).toBe(false);
    const [a, b] = await Promise.all([
      validation.request(source.id, { workspaceHash: preview.workspaceHash }),
      validation.request(source.id, { workspaceHash: preview.workspaceHash }),
    ]);
    expect(a.id).toBe(b.id);
    expect(a).toMatchObject({
      testScope: 'FULL',
      validationOnly: true,
      validationSourceActionId: source.id,
    });
    expect(a.description).not.toContain('ORIGINAL_OPERATION_MUST_NOT_REPEAT');
    expect(a.deploymentTicketId).toBeNull();
    expect(a.integrationContext).toBeNull();
    await f.w.scheduler.pump(f.project.id);
    await until(() => f.w.tasks.action(a.id).status === 'COMPLETED');
    expect(seen).toHaveLength(2);
    expect(seen[1]!.prompt).toContain('验证补测：仅运行检查');
    expect(seen[1]!.prompt).toContain('不得同步或合并其他分支');
    expect(seen[1]!.prompt).not.toContain('必要时只在当前工作区合并默认分支提交');
    expect(seen[1]!.prompt).toContain('本次验证范围：FULL');
    expect((await validation.preview(source.id)).workspaceHash).toBe(preview.workspaceHash);
    const run = f.w
      .snapshot(f.project.id)
      .runs.find(
        (r) => r.jobId === f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === a.id)!.id,
      )!;
    expect(run.resumeContext?.validationSnapshot).toMatchObject({
      hash: preview.workspaceHash,
      sourceChanged: false,
    });
  } finally {
    await f.close();
  }
});

it('makes changed source explicit in preview and rejects stale previews without creating another job', async () => {
  const f = await fixture();
  try {
    const source = await completed(f);
    f.w.tasks.onQueued = undefined;
    const validation = new ActionValidation(f.store.db, f.w.tasks);
    const preview = await validation.preview(source.id);
    await writeFile(join(f.repositoryPath, 'later.txt'), 'user change');
    const count = f.w.snapshot(f.project.id).actions.length;
    await expect(
      validation.request(source.id, { workspaceHash: preview.workspaceHash }),
    ).rejects.toThrow('重新预览');
    expect(f.w.snapshot(f.project.id).actions).toHaveLength(count);
    const changed = await validation.preview(source.id);
    expect(changed.sourceChanged).toBe(true);
    const next = await validation.request(source.id, { workspaceHash: changed.workspaceHash });
    expect(next.validationSnapshot?.sourceChanged).toBe(true);
    await expect(
      validation.request(source.id, {
        workspaceHash: changed.workspaceHash,
        workspaceId: 'another-project',
      }),
    ).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it('does not invoke a runtime if the queued preview version changes', async () => {
  let count = 0;
  const f = await fixture(async (o) => {
    if (o.role === 'DEVELOPER') count++;
  });
  try {
    const source = await completed(f);
    f.w.tasks.onQueued = undefined;
    const validation = new ActionValidation(f.store.db, f.w.tasks);
    const preview = await validation.preview(source.id);
    const a = await validation.request(source.id, { workspaceHash: preview.workspaceHash });
    await writeFile(join(f.repositoryPath, 'later.txt'), 'newer user change');
    await f.w.scheduler.pump(f.project.id);
    await until(() => f.w.tasks.action(a.id).status === 'FAILED');
    expect(count).toBe(1);
    expect(f.store.db.select().from(projectClaims).get()).toBeUndefined();
    expect(await readFile(join(f.repositoryPath, 'later.txt'), 'utf8')).toBe('newer user change');
  } finally {
    await f.close();
  }
});

it.each(['content', 'branch'])(
  'fails an invalidated validation version (%s) without fixing or discarding changes or rerunning tests',
  async (change) => {
    let count = 0;
    const f = await fixture(async (o) => {
      if (o.prompt.includes('验证补测：仅运行检查')) {
        count++;
        if (change === 'content') await writeFile(join(o.cwd, 'README.md'), 'changed during tests');
        else await git(o.cwd, ['checkout', '-b', 'validation-drift']);
      }
    });
    try {
      const source = await completed(f);
      f.w.tasks.onQueued = undefined;
      const validation = new ActionValidation(f.store.db, f.w.tasks);
      const preview = await validation.preview(source.id);
      const a = await validation.request(source.id, { workspaceHash: preview.workspaceHash });
      await f.w.scheduler.pump(f.project.id);
      await until(() => f.w.tasks.action(a.id).status === 'FAILED');
      expect(count).toBe(1);
      if (change === 'content')
        expect(await readFile(join(f.repositoryPath, 'README.md'), 'utf8')).toBe(
          'changed during tests',
        );
      else
        expect(await git(f.repositoryPath, ['symbolic-ref', '--short', 'HEAD'])).toBe(
          'validation-drift',
        );
      const run = f.w
        .snapshot(f.project.id)
        .runs.find(
          (r) => r.jobId === f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === a.id)!.id,
        )!;
      expect(run.report?.summary).toContain('验证期间源码发生变化');
    } finally {
      await f.close();
    }
  },
);

it('keeps full scope through diagnostic continuations when the model reports reduced coverage', async () => {
  const f = await fixture();
  try {
    const runtime = await f.w.runtimes.start(f.project.id);
    const original = runtime.run.bind(runtime);
    let count = 0;
    runtime.run = async (options) => {
      if (options.role === 'MONITOR') return original(options);
      count++;
      expect(options.preferHigh).toBe(true);
      if (options.prompt.startsWith('独立只读失败复核')) {
        expect(options.prompt).toContain('FULL');
        expect(options.sandbox).toBe('read-only');
        return original(options);
      }
      expect(options.prompt).toContain('本次验证范围：FULL');
      const threadId = options.threadId ?? randomUUID(),
        turnId = randomUUID();
      options.onThread(threadId);
      options.onTurn(turnId);
      return {
        threadId,
        turnId,
        status: 'completed',
        text: JSON.stringify(report('TARGETED')),
        error: null,
      };
    };
    const a = f.w.tasks.createAction(f.project.id, {
      description: 'full checks',
      testScope: 'FULL',
    });
    await until(() => f.w.tasks.action(a.id).status === 'FAILED');
    expect(count).toBe(4);
    expect(
      f.w.snapshot(f.project.id).runs.filter((r) => r.resumeContext?.independentReview),
    ).toHaveLength(1);
    for (const r of f.w.snapshot(f.project.id).runs)
      expect(r.resumeContext?.testPolicy).toMatchObject({ scope: 'FULL' });
  } finally {
    await f.close();
  }
});

it('ends an unsupported blocked supplement as failed without replaying checks or retaining an active key', async () => {
  const f = await fixture();
  try {
    const source = await completed(f);
    f.w.tasks.onQueued = undefined;
    const runtime = await f.w.runtimes.start(f.project.id);
    let count = 0;
    runtime.run = async (options) => {
      count++;
      const threadId = randomUUID(),
        turnId = randomUUID();
      options.onThread(threadId);
      options.onTurn(turnId);
      return {
        threadId,
        turnId,
        status: 'completed',
        text: JSON.stringify({
          outcome: 'BLOCKED',
          summary: 'test setup failed',
          tests: [{ command: 'full check', result: 'NOT_RUN', details: 'not started' }],
          remaining: [],
          diagnostics: [],
        }),
        error: null,
      };
    };
    const validation = new ActionValidation(f.store.db, f.w.tasks);
    const preview = await validation.preview(source.id);
    const a = await validation.request(source.id, { workspaceHash: preview.workspaceHash });
    await f.w.scheduler.pump(f.project.id);
    await until(() => f.w.tasks.action(a.id).status === 'FAILED');
    expect(count).toBe(1);
    expect(f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === a.id)?.activeKey).toBeNull();
  } finally {
    await f.close();
  }
});

it('does not enqueue a supplement while cleanup owns the source project', async () => {
  const f = await fixture();
  try {
    const source = await completed(f);
    f.w.tasks.onQueued = undefined;
    const validation = new ActionValidation(f.store.db, f.w.tasks);
    const preview = await validation.preview(source.id);
    const { resourceCleanupClaims } = await import('@workbench/database');
    f.store.db
      .insert(resourceCleanupClaims)
      .values({ projectId: f.project.id, startedAt: Date.now() })
      .run();
    await expect(
      validation.request(source.id, { workspaceHash: preview.workspaceHash }),
    ).rejects.toThrow('正在维护资源');
    expect(f.w.snapshot(f.project.id).actions).toHaveLength(1);
    f.store.db
      .delete(resourceCleanupClaims)
      .where(eq(resourceCleanupClaims.projectId, f.project.id))
      .run();
  } finally {
    await f.close();
  }
});

it('exposes exact-version preview and supplemental validation through API routes', async () => {
  const f = await fixture();
  const { default: Fastify } = await import('fastify');
  const app = Fastify();
  const { registerRoutes } = await import('../apps/server/src/routes.js');
  registerRoutes(app, f.w);
  try {
    const source = await completed(f);
    f.w.tasks.onQueued = undefined;
    const response = await app.inject(`/api/actions/${source.id}/validation-preview`);
    expect(response.statusCode).toBe(200);
    const preview = response.json();
    const bad = await app.inject({
      method: 'POST',
      url: `/api/actions/${source.id}/full-validation`,
      payload: { workspaceHash: 'stale' },
    });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    const next = await app.inject({
      method: 'POST',
      url: `/api/actions/${source.id}/full-validation`,
      payload: { workspaceHash: preview.workspaceHash },
    });
    expect(next.statusCode).toBe(200);
    expect(next.json()).toMatchObject({
      testScope: 'FULL',
      validationOnly: true,
      validationSourceActionId: source.id,
    });
  } finally {
    await app.close();
    await f.close();
  }
});
