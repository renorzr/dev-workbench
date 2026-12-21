import { afterEach, expect, it, vi } from 'vitest';
import { TurnStream } from '../apps/server/src/modules/turn-stream.js';
import type { RuntimeEvent } from '@workbench/runtime-adapter';
afterEach(() => vi.useRealTimers());
function setup(structured = true) {
  const events: RuntimeEvent[] = [];
  const stop = vi.fn();
  const stream = new TurnStream(structured, (e) => events.push(e), stop);
  const delta = (delta: string, itemId = 'report') =>
    stream.push({ method: 'item/agentMessage/delta', params: { itemId, delta } });
  return { stream, delta, stop, events };
}
it('cuts off a malformed report before a flood of 113150 deltas reaches storage', () => {
  const { stream, stop, delta, events } = setup();
  delta('{"outcome":"COMPLETED","remaining":["unfinished');
  for (let i = 0; i < 113150; i++) delta(i % 2 ? '\n\n' : '                    ');
  expect(stream.finish()).toContain('空白');
  expect(stop).toHaveBeenCalledTimes(1);
  expect(events).toHaveLength(1);
  expect(String(events[0].params.delta).length).toBeLessThan(1200);
});
it('recognizes repeated sequences split across chunks and checks UTF-8 bytes even without deltas', () => {
  const { stream, delta } = setup();
  for (let i = 0; i < 800; i++) delta('0.   ');
  expect(stream.finish()).toContain('重复');
  expect(setup().stream.finish('字'.repeat(22000))).toContain('64 KiB');
  const single = setup();
  single.stream.push({
    method: 'item/completed',
    params: { item: { type: 'agentMessage', text: ' '.repeat(1600) } },
  });
  expect(single.stream.finish()).toContain('空白');
  expect(single.events).toHaveLength(0);
});
it('preserves healthy long reports and merges only consecutive matching deltas', () => {
  vi.useFakeTimers();
  const { stream, events, delta } = setup();
  const data = JSON.stringify(Array.from({ length: 8000 }, (_, i) => i));
  for (const c of data) delta(c);
  delta('new', 'other');
  vi.advanceTimersByTime(250);
  expect(events.at(-1)?.params.delta).toBe('new');
  expect(
    events
      .slice(0, -1)
      .map((e) => e.params.delta)
      .join(''),
  ).toBe(data);
  expect(events.length).toBeLessThan(6);
  expect(stream.finish(data)).toBeUndefined();
});
it('does not time out commands, completed messages or plain chat', () => {
  vi.useFakeTimers();
  const { stream, delta, stop } = setup();
  delta('{"partial":');
  stream.push({ method: 'item/started', params: { item: { type: 'commandExecution' } } });
  stream.push({
    method: 'item/commandExecution/outputDelta',
    params: { delta: '0'.repeat(80000) },
  });
  vi.advanceTimersByTime(180000);
  expect(stop).not.toHaveBeenCalled();
  delta('{"summary":"test');
  vi.advanceTimersByTime(119000);
  delta('more');
  vi.advanceTimersByTime(119000);
  expect(stop).not.toHaveBeenCalled();
  vi.advanceTimersByTime(2000);
  expect(stop).toHaveBeenCalledOnce();
  expect(stream.finish()).toContain('120 秒');
  const chat = setup(false);
  chat.delta('hi'.repeat(40000));
  expect(chat.stream.finish()).toBeUndefined();
});
