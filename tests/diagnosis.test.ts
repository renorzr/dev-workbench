import { it, expect } from 'vitest';
import { Diagnosis, isInvestigation } from '../apps/server/src/modules/diagnosis.js';
import type { ExecutionReport } from '../apps/server/src/modules/execution-policy.js';

const failed: ExecutionReport = {
  outcome: 'FAILED',
  summary: '暂未完成',
  remaining: [],
  diagnostics: [],
  tests: [{ command: 'suite', result: 'FAILED', details: 'timeout' }],
};
it('does not reward time jitter, changing summaries or rephrasing forever', () => {
  const d = new Diagnosis();
  const run = (n: number) =>
    d.observe({ ...failed, summary: String(n), diagnostics: ['等待 ' + n + 'ms'] }, '执行', 'same');
  expect([1, 2, 3, 4].map(run)).toEqual(['CONTINUE', 'CONTINUE', 'REVIEW', 'STOP']);
  const noisy = new Diagnosis();
  const states = Array.from({ length: 10 }, (_, i) =>
    noisy.observe(
      {
        ...failed,
        diagnostics: ['不同解释' + i],
        tests: [
          ...failed.tests,
          { command: 'new unrelated ' + i, result: 'PASSED', details: 'ok' },
        ],
      },
      '执行',
      'same',
    ),
  );
  expect(states[4]).toBe('REVIEW');
  expect(states.at(-1)).toBe('STOP');
});
it('allows continued repair when actual failures become passes and bounds the recap', () => {
  const d = new Diagnosis();
  for (let i = 0; i < 14; i++) {
    const report = {
      ...failed,
      summary: '尝试' + i,
      tests: [
        { ...failed.tests[0]!, command: 'test' + i },
        { command: 'test' + (i - 1), result: 'PASSED' as const, details: 'ok' },
      ],
    };
    expect(d.observe(report, '执行', 'snapshot' + i)).toBe('CONTINUE');
  }
  expect(d.recent.split('\n')).toHaveLength(4);
  expect(d.recent).not.toContain('尝试0');
});
it('recognizes investigations without elevating routine requests', () => {
  expect(isInvestigation('帮忙排查部署失败')).toBe(true);
  expect(isInvestigation('修改文字')).toBe(false);
});
