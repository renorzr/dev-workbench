import { it, expect } from 'vitest';
import type { ExecutionLogEvent } from '@workbench/shared';
import {
  executionActivities,
  readableRunOutput,
  recentLogOffset,
} from '../apps/web/src/execution-log.js';
function events(input: { type: string; payload: Record<string, unknown> }[]): ExecutionLogEvent[] {
  return input.map((e, i) => ({
    ...e,
    id: `e${i}`,
    runId: 'r',
    createdAt: 100,
    sequence: i + 1,
    payload: { turnId: 'turn', ...e.payload },
  }));
}
it('command output grows during execution, is not duplicated by the terminal snapshot, and retains failing exit codes', () => {
  const trace = events([
    {
      type: 'item/started',
      payload: {
        item: {
          id: 'cmd',
          type: 'commandExecution',
          command: 'pnpm test',
          cwd: '/repo',
          status: 'inProgress',
        },
      },
    },
    { type: 'item/commandExecution/outputDelta', payload: { itemId: 'cmd', delta: 'first\n' } },
    { type: 'item/commandExecution/outputDelta', payload: { itemId: 'cmd', delta: 'FAILED\n' } },
    {
      type: 'item/completed',
      payload: {
        item: {
          id: 'cmd',
          type: 'commandExecution',
          command: 'pnpm test',
          status: 'completed',
          exitCode: 1,
          aggregatedOutput: 'first\nFAILED\n',
          durationMs: 1234,
        },
      },
    },
  ]);
  expect(executionActivities(trace.slice(0, 2), 'RUNNING')).toMatchObject([
    { title: 'pnpm test', output: 'first\n', status: 'RUNNING' },
  ]);
  expect(executionActivities(trace, 'COMPLETED')).toMatchObject([
    {
      title: 'pnpm test',
      output: 'first\nFAILED\n',
      status: 'FAILED',
      exitCode: 1,
      cwd: '/repo',
      durationMs: 1234,
    },
  ]);
});
it('missing command termination remains incomplete after Run completion or interrupted after cancellation', () => {
  const trace = events([
    { type: 'item/commandExecution/outputDelta', payload: { itemId: 'cmd', delta: 'partial' } },
  ]);
  expect(executionActivities(trace, 'COMPLETED')[0]?.status).toBe('INCOMPLETE');
  expect(executionActivities(trace, 'INTERRUPTED')[0]?.status).toBe('INTERRUPTED');
});
it('renders file changes, failed tools, commentary and runtime errors while retaining raw events unmodified', () => {
  const trace = events([
    {
      type: 'item/completed',
      payload: {
        item: {
          id: 'files',
          type: 'fileChange',
          status: 'completed',
          changes: [
            { path: 'src/input.ts', kind: { type: 'update' }, diff: '+validate()' },
            { path: 'src/new.ts', kind: { type: 'add' }, diff: 'new content\n' },
            { path: 'src/old.ts', kind: 'delete', diff: 'old content\n' },
          ],
        },
      },
    },
    {
      type: 'item/completed',
      payload: {
        item: {
          id: 'tool',
          type: 'dynamicToolCall',
          tool: 'question',
          success: false,
          contentItems: [{ type: 'inputText', text: 'cannot continue' }],
        },
      },
    },
    { type: 'item/agentMessage/delta', payload: { itemId: 'message', delta: '检查中' } },
    {
      type: 'item/completed',
      payload: { item: { id: 'message', type: 'agentMessage', text: '检查完成' } },
    },
    {
      type: 'item/completed',
      payload: {
        item: {
          id: 'final',
          type: 'agentMessage',
          text: JSON.stringify({ outcome: 'COMPLETED', summary: 'done' }),
        },
      },
    },
    { type: 'error', payload: { error: { message: 'runtime crashed' } } },
    {
      type: 'item/completed',
      payload: { item: { id: 'future', type: 'newProtocolType', data: 'keep in raw' } },
    },
  ]);
  const copy = JSON.stringify(trace);
  const activities = executionActivities(trace, 'FAILED');
  expect(activities.map((a) => a.kind)).toEqual(['files', 'tool', 'message', 'error']);
  expect(activities[0]?.output).toContain('[update] src/input.ts\n+validate()');
  expect(activities[0]?.files).toEqual([
    { path: 'src/input.ts', kind: 'update', diff: '+validate()' },
    { path: 'src/new.ts', kind: 'add', diff: 'new content\n' },
    { path: 'src/old.ts', kind: 'delete', diff: 'old content\n' },
  ]);
  expect(activities[1]).toMatchObject({
    title: 'question',
    output: 'cannot continue',
    status: 'FAILED',
  });
  expect(activities[2]?.output).toBe('检查完成');
  expect(activities[3]?.output).toBe('runtime crashed');
  expect(JSON.stringify(trace)).toBe(copy);
});
it('keeps equal item ids in different turns separate and renders errors attached to turn completion', () => {
  const trace = events([
    {
      type: 'item/commandExecution/outputDelta',
      payload: { turnId: 'one', itemId: 'cmd', delta: 'one' },
    },
    {
      type: 'item/commandExecution/outputDelta',
      payload: { turnId: 'two', itemId: 'cmd', delta: 'two' },
    },
    {
      type: 'turn/completed',
      payload: { turn: { status: 'failed', error: { message: 'turn failed' } } },
    },
  ]);
  expect(executionActivities(trace, 'FAILED').map((a) => a.output)).toEqual([
    'one',
    'two',
    'turn failed',
  ]);
});

it('shows report summaries instead of raw or partially streamed JSON', () => {
  expect(readableRunOutput('{"summary":"方案摘要","steps":["实现"]}')).toBe('方案摘要');
  expect(readableRunOutput('{"outcome":"COMPL')).toBeNull();
  expect(readableRunOutput('先检查依赖和测试。')).toBe('先检查依赖和测试。');
});

it('keeps recent activities together across delta bursts and bounds very long output', () => {
  const trace = events(
    Array.from({ length: 12 }, (_, i) => [
      {
        type: 'item/started',
        payload: { item: { id: String(i), type: 'commandExecution', command: 'command ' + i } },
      },
      ...Array.from({ length: 10 }, () => ({
        type: 'item/commandExecution/outputDelta',
        payload: { itemId: String(i), delta: '.' },
      })),
      { type: 'item/completed', payload: { item: { id: String(i), type: 'commandExecution' } } },
    ]).flat(),
  );
  const recent = executionActivities(trace.slice(recentLogOffset(trace)), 'RUNNING');
  expect(recent).toHaveLength(8);
  expect(recent[0]).toMatchObject({
    title: 'command 4',
    output: '..........',
    status: 'COMPLETED',
  });
  const burst = events(
    Array.from({ length: 650 }, () => ({
      type: 'item/commandExecution/outputDelta',
      payload: { itemId: 'long', delta: '.' },
    })),
  );
  expect(recentLogOffset(burst)).toBe(150);
});
