import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { fixture, until } from './helpers.js';
import { testScopes, ticketInput } from '@workbench/shared';
import { validateTicketReport } from '../apps/server/src/modules/execution-policy.js';

it.each(testScopes)(
  'uses %s for authorized Ticket development and records coverage',
  async (scope) => {
    const prompts: string[] = [];
    const f = await fixture(async (o) => {
      if (o.role === 'DEVELOPER') {
        prompts.push(o.prompt);
        const tool = 'workbench_estimate_verification';
        if (prompts.length === 1)
          expect(o.tools?.some((t) => t.name === tool)).toBe(scope !== 'NONE');
        if (scope === 'TARGETED') {
          const response = await o.onRequest({
            id: 341,
            method: 'item/tool/call',
            params: {
              tool,
              callId: 'cost-test',
              arguments: {
                stage: '浏览器',
                sampleCount: 2,
                sampleSeconds: 24,
                remainingCount: 60,
                spentSeconds: 24,
                overheadSeconds: 6,
              },
            },
          });
          expect(response).toMatchObject({ success: true });
        }
        if (prompts.length === 2) await writeFile(join(o.cwd, 'result.txt'), 'revised');
      }
    });
    try {
      const t = f.w.tasks.createTicket(f.project.id, {
        title: 'scope',
        description: 'test scoped work',
        executionAuthorization: 'AUTHORIZED',
        testScope: scope,
      });
      await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW');
      const run = f.w
        .snapshot(f.project.id)
        .runs.find((r) => r.ticketId === t.id && r.role === 'DEVELOPER')!;
      expect(run.resumeContext?.testPolicy).toMatchObject({ scope, type: 'TICKET' });
      expect(run.report?.coverage).toMatchObject({ scope });
      if (scope === 'TARGETED') {
        expect(run.resumeContext?.verificationEstimate).toContain('750 秒');
        expect(prompts[0]).toContain('首轮重型验证合计以 10 分钟为目标');
      }
      expect(prompts[0]).toContain('本次验证范围：' + scope);
      expect(prompts[0]).toContain('大型检查逐项串行');
      expect(prompts[0]).toContain('选测探测本身不列入 tests');
      expect(prompts[0]).toContain('不得缩减要求的覆盖范围');
      expect(prompts[0]).toContain(
        {
          NONE: '不运行回归测试',
          MINIMAL: '只做直接相关',
          TARGETED: '运行受影响模块',
          FULL: '执行项目约定的全量回归',
        }[scope],
      );
      if (scope === 'NONE') expect(run.report?.tests).toEqual([]);
      if (scope === 'FULL') {
        const id = f.w.tasks.ticket(t.id).currentResultId;
        f.w.tasks.requestChanges(t.id, 'adjust the label');
        await until(
          () =>
            f.w.tasks.ticket(t.id).status === 'REVIEW' &&
            f.w.tasks.ticket(t.id).currentResultId !== id,
        );
        expect(prompts.at(-1)).toContain('本次验证范围：TARGETED');
        expect(prompts.at(-1)).toContain('上次交付基线');
        expect(prompts.at(-1)).toContain(run.id);
        expect(prompts.at(-1)).toContain('controlled runtime');
      }
    } finally {
      await f.close();
    }
  },
);
it('defaults to targeted and rejects unknown or expanded coverage', () => {
  const t = { title: 'scope', description: 'test' };
  expect(ticketInput.parse(t).testScope).toBe('TARGETED');
  expect(() => ticketInput.parse({ ...t, testScope: 'bad' })).toThrow();
  const report = {
    outcome: 'COMPLETED' as const,
    summary: 'ok',
    remaining: [],
    diagnostics: [],
    tests: [{ command: 'all', result: 'PASSED' as const, details: 'ok' }],
    coverage: {
      scope: 'FULL' as const,
      reason: 'all',
      covered: ['all'],
      omitted: [],
      references: [],
    },
  };
  expect(validateTicketReport(report, 'TARGETED').outcome).toBe('FAILED');
  expect(
    validateTicketReport(
      {
        ...report,
        coverage: { ...report.coverage, scope: 'TARGETED' },
        tests: [
          ...report.tests,
          { command: 'test:impact --list', result: 'FAILED', details: 'failed' },
        ],
      },
      'TARGETED',
    ).outcome,
  ).toBe('FAILED');
  expect(
    validateTicketReport({ ...report, coverage: { ...report.coverage, scope: 'NONE' } }, 'NONE')
      .outcome,
  ).toBe('FAILED');
});

it('keeps approval scope on pause and blocks silent reapproval changes', async () => {
  const f = await fixture();
  try {
    const t = f.w.tasks.createTicket(f.project.id, {
      title: 'scope',
      description: 'WAIT_ONCE scoped',
    });
    await until(() => f.w.tasks.ticket(t.id).status === 'AWAITING_APPROVAL');
    const plan = f.w.tasks.ticket(t.id).currentPlanId!;
    const job = f.w.tasks.approve(t.id, plan, 'MINIMAL');
    await until(() => f.instances.some((i) => i.active.size > 0));
    await f.w.scheduler.pause(f.project.id, job.id);
    await until(() => f.w.tasks.job(job.id).status === 'PAUSED');
    expect(() => f.w.tasks.approve(t.id, plan, 'FULL')).toThrow('回归范围已锁定');
    await f.w.scheduler.resume(f.project.id, job.id);
    await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW');
    const run = f.w
      .snapshot(f.project.id)
      .runs.find((r) => r.jobId === job.id && r.status === 'COMPLETED');
    expect(run?.report?.coverage).toMatchObject({ scope: 'MINIMAL' });
  } finally {
    await f.close();
  }
});

it('keeps failed Ticket attempts as diagnostics only after an identical later pass', () => {
  const pass = { command: 'node --test a b', result: 'PASSED' as const, details: 'fixed' };
  const fail = { ...pass, result: 'FAILED' as const, details: 'fixture failed' };
  const report = {
    outcome: 'COMPLETED' as const,
    summary: 'done',
    tests: [fail, pass],
    remaining: [],
    diagnostics: [],
    coverage: {
      scope: 'TARGETED' as const,
      reason: 'changed',
      covered: ['a', 'b'],
      omitted: [],
      references: [],
    },
  };
  const checked = validateTicketReport(report, 'TARGETED');
  expect(checked.outcome).toBe('COMPLETED');
  expect(checked.tests).toEqual([pass]);
  expect(checked.diagnostics.join(' ')).toContain(fail.details);
  expect(report.tests).toEqual([fail, pass]);
  for (const tests of [
    [pass, fail],
    [fail, { ...pass, command: 'node --test b' }],
    [fail, pass, fail],
  ]) {
    expect(validateTicketReport({ ...report, tests }, 'TARGETED').outcome).toBe('FAILED');
  }
  expect(
    validateTicketReport(
      {
        ...report,
        coverage: {
          ...report.coverage,
          omitted: [{ check: 'a', required: true, reason: 'missing' }],
        },
      },
      'TARGETED',
    ).outcome,
  ).toBe('FAILED');
});
