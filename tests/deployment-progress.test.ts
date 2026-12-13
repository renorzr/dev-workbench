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
