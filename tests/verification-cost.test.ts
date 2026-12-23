import { it, expect } from 'vitest';
import {
  estimateVerification,
  costInstructions,
} from '../apps/server/src/modules/verification-cost.js';
const input = {
  stage: '低空侧飞',
  sampleCount: 3,
  sampleSeconds: 36,
  remainingCount: 205,
  spentSeconds: 60,
  overheadSeconds: 24,
};
it('accounts for sample, earlier work, warm-up and remaining frames exactly once', () => {
  const result = estimateVerification(input, 'TARGETED');
  expect(result).toContain('2544 秒');
  expect(result).toContain('43 项');
  expect(estimateVerification({ ...input, remainingCount: 43 }, 'TARGETED')).toContain('目标内');
  expect(estimateVerification({ ...input, spentSeconds: 610 }, 'TARGETED')).toContain(
    '还可容纳 0 项',
  );
});
it('preserves explicit scope and rejects invalid inputs', () => {
  expect(estimateVerification(input, 'FULL')).toContain('全部必需检查');
  expect(estimateVerification(input, 'MINIMAL')).toContain('最小检查');
  expect(costInstructions('NONE')).toBe('');
  expect(() => estimateVerification(input, 'NONE')).toThrow();
  for (const change of [
    { sampleCount: 0 },
    { remainingCount: -1 },
    { spentSeconds: 2 },
    { sampleSeconds: Infinity },
    { overheadSeconds: -1 },
  ]) {
    expect(() => estimateVerification({ ...input, ...change }, 'TARGETED')).toThrow();
  }
});

it('does not treat unused time as a reason to expand a batch sample', () => {
  for (const remainingCount of [2, 205]) {
    const estimate = estimateVerification({ ...input, remainingCount }, 'TARGETED', true);
    expect(estimate).toContain('停止同类扩样');
    expect(estimate).not.toContain('可容纳');
  }
  expect(estimateVerification(input, 'FULL', true)).toContain('全部必需检查');
});
