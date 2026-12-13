import { it, expect } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, until } from './helpers.js';
import { Preparations } from '../apps/server/src/modules/preparations.js';
import { git, gitSnapshot } from '../apps/server/src/infrastructure/git.js';
import {
  validateActionReport,
  actionTestInstructions,
} from '../apps/server/src/modules/execution-policy.js';
import type { RunOptions } from '@workbench/runtime-adapter';
import { preparationInput, type TestScope } from '@workbench/shared';
async function ready(f: Awaited<ReturnType<typeof fixture>>) {
  const t = f.w.tasks.createTicket(f.project.id, {
    title: 'Fixed feature',
    description: 'fixed feature',
    executionAuthorization: 'AUTHORIZED',
  });
  await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW');
  f.w.tasks.onQueued = undefined;
  return f.w.tasks.ticket(t.id);
}
it.each(['NONE', 'MINIMAL', 'TARGETED', 'FULL'] as const)(
  'freezes %s through synchronization, execution policy and report without changing the source workspace',
  async (scope) => {
    const seen: RunOptions[] = [];
    const f = await fixture(async (o) => {
      if (o.role === 'DEVELOPER') seen.push(o);
    });
    try {
      const t = await ready(f),
        source = f.w.snapshot(f.project.id).workspaces.find((w) => w.ticketId === t.id)!;
      const before = await gitSnapshot(source.path);
      await writeFile(join(f.repositoryPath, 'main-only.txt'), 'latest main');
      await git(f.repositoryPath, ['add', 'main-only.txt']);
      await git(f.repositoryPath, ['commit', '-m', 'Advance main']);
      const main = await git(f.repositoryPath, ['rev-parse', 'HEAD']);
      const a = await new Preparations(f.store.db, f.root, f.w.tasks).request(t.id, {
        resultId: t.currentResultId!,
        includeChanges: false,
        testScope: scope,
      });
      expect(a.testScope).toBe(scope);
      expect(a.description).toContain(`（${scope}）`);
      await f.w.scheduler.pump(f.project.id);
      await until(() => f.w.tasks.action(a.id).status === 'COMPLETED');
      const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === a.id)!;
      const run = f.w.snapshot(f.project.id).runs.find((r) => r.jobId === job.id)!;
      expect(run.resumeContext?.testPolicy).toMatchObject({ scope, integration: true });
      expect(run.report?.coverage).toMatchObject({ scope });
      expect(seen.at(-1)!.prompt).toContain(`本次验证范围：${scope}`);
      expect(await gitSnapshot(source.path)).toEqual(before);
      expect(await git(f.repositoryPath, ['rev-parse', 'HEAD'])).toBe(main);
      expect((await f.w.acceptances.detail(t.id)).preparation?.testScope).toBe(scope);
      if (scope === 'NONE') {
        expect(run.report?.tests).toEqual([]);
        expect(run.report?.summary).toContain('未运行回归');
        expect(seen.at(-1)!.prompt).toContain('NONE 不执行回归测试');
        expect(seen.at(-1)!.prompt).not.toContain('解决冲突后测试整合版本');
      }
    } finally {
      await f.close();
    }
  },
);
it('defaults omitted scope to TARGETED and refuses to silently change a queued synchronization scope', async () => {
  const f = await fixture();
  try {
    const t = await ready(f),
      p = new Preparations(f.store.db, f.root, f.w.tasks);
    const body = { resultId: t.currentResultId!, includeChanges: false };
    const a = await p.request(t.id, body);
    expect(a.testScope).toBe('TARGETED');
    expect((await p.request(t.id, body)).id).toBe(a.id);
    await expect(p.request(t.id, { ...body, testScope: 'NONE' })).rejects.toThrow('回归范围已锁定');
    expect(f.w.tasks.action(a.id).testScope).toBe('TARGETED');
    expect(() => preparationInput.parse({ ...body, testScope: 'SKIP' })).toThrow();
    expect(f.w.snapshot(f.project.id).actions).toHaveLength(1);
  } finally {
    await f.close();
  }
});
it('allows an explicit no-regression report without tests and never masks failed required checks or falsely reported coverage', () => {
  const none = {
    outcome: 'COMPLETED' as const,
    summary: 'Git checked, regression not run',
    tests: [],
    remaining: [],
    diagnostics: [],
    coverage: {
      scope: 'NONE' as TestScope,
      reason: 'User chose no regression',
      covered: ['Git integration'],
      omitted: [{ check: 'Regression', reason: 'User chose NONE', required: false }],
      references: [],
    },
  };
  expect(validateActionReport(none, 'NONE', false).outcome).toBe('COMPLETED');
  expect(validateActionReport({ ...none, coverage: undefined }, 'NONE', false).outcome).toBe(
    'FAILED',
  );
  expect(
    validateActionReport({ ...none, coverage: { ...none.coverage, scope: 'FULL' } }, 'NONE', false)
      .outcome,
  ).toBe('FAILED');
  expect(
    validateActionReport(
      { ...none, tests: [{ command: 'required check', result: 'FAILED', details: 'failed' }] },
      'NONE',
      false,
    ).outcome,
  ).toBe('FAILED');
  expect(
    validateActionReport(
      {
        ...none,
        coverage: {
          ...none.coverage,
          omitted: [{ check: 'required merge check', reason: 'not done', required: true }],
        },
      },
      'NONE',
      false,
    ).outcome,
  ).toBe('FAILED');
  expect(validateActionReport(none, 'FULL', false).outcome).toBe('FAILED');
  expect(
    actionTestInstructions({
      scope: 'NONE',
      type: 'MAINTENANCE',
      readOnly: false,
      validationOnly: false,
      willDeploy: true,
    }),
  ).toContain('不得声称测试通过');
});
