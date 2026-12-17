import { it, expect } from 'vitest';
import {
  progressReader,
  type FileProgress,
} from '../apps/server/src/modules/deployment-progress.js';
it('reads split UTF-8 records, ignores invalid data and bounds values', () => {
  const updates: FileProgress[] = [];
  const consume = progressReader((p) => updates.push(p));
  const value = { completed: 5, total: 10, label: '收集文件' };
  const line = (v: unknown) => 'WORKBENCH_PROGRESS ' + JSON.stringify(v) + '\r\n';
  const data = Buffer.from(
    'ordinary\nWORKBENCH_PROGRESS bad\n' +
      line({ ...value, completed: 999 }) +
      line({ ...value, label: 'x'.repeat(1300) }) +
      line(value),
  );
  for (const b of data) consume(Buffer.from([b]));
  expect(updates).toEqual([value]);
});

import { stepLabel, milestones } from '../apps/server/src/modules/deployment-activity.js';

it('summarizes active build steps without exposing raw shell commands, options or arbitrary logs', () => {
  expect(stepLabel(['npm run test:sites'])).toBe('npm run test:sites');
  expect(stepLabel(['/usr/bin/node', '../ops/run-checks.mjs', 'sites'])).toBe(
    'run-checks.mjs sites',
  );
  expect(
    stepLabel(['node', '/private/node_modules/vite/bin/vite.js', 'build', '--token=private']),
  ).toBe('Vite 构建');
  expect(stepLabel(['/bin/sh', '-c', 'SECRET=private npm run test'])).toBeUndefined();
  expect(
    milestones(
      'A: 1s\nops/check-city.mjs: 1.34s\npassword=private\ntransforming...\n✓ built in 3.5s\n',
    ),
  ).toEqual(['ops/check-city.mjs: 1.34s', 'transforming...', '✓ built in 3.5s']);
});
