import { afterEach, expect, it, vi } from 'vitest';
import { DockerResources } from '../apps/server/src/modules/docker-resources.js';

const mib = 1024 ** 2;
async function setup() {
  vi.useFakeTimers();
  const usage = () => ({
    current: 100 * mib,
    working: 100 * mib,
    peak: 100 * mib,
    cpu: 0,
    kills: 0,
  });
  const samples = new Map([
    ['a', usage()],
    ['b', usage()],
    ['c', usage()],
  ]);
  const update = vi.fn(async (_id: string, _large: boolean) => {});
  const pool = new DockerResources(
    () => {},
    update,
    async (id) => async () => samples.get(id)!,
  );
  for (const job of samples.keys()) await pool.add(job, job, job, '/nonexistent');
  const signal = vi.fn();
  pool.listen('b', signal);
  return { pool, update, signal, b: samples.get('b')! };
}
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});
it('keeps FIFO position across duplicate requests and wait timeouts', async () => {
  const { pool, signal } = await setup();
  await pool.request('a', 'heavy');
  expect(await pool.request('b', 'heavy', '回归')).toContain('等待');
  expect(pool.info('b')).toMatchObject({
    waitingSince: Date.now(),
    reason: '回归',
    memoryMiB: 2048,
  });
  await pool.request('c', 'heavy');
  const waiting = pool.request('b', 'wait');
  await vi.advanceTimersByTimeAsync(60001);
  expect(await waiting).toContain('等待');
  await pool.request('b', 'heavy');
  await pool.request('a', 'release');
  expect(signal).toHaveBeenCalledWith('ready', expect.any(String));
  expect(await pool.request('b', 'status')).toContain('已分配');
  expect(await pool.request('c', 'status')).toContain('等待');
  pool.waiting('b', true);
  expect(await pool.request('c', 'wait')).toContain('已分配');
  await expect(pool.request('b', 'heavy')).rejects.toThrow('等待用户');
  pool.waiting('b', false);
  expect(await pool.request('b', 'status')).toContain('普通');
});
it('cancels queued requests on stop or user interaction', async () => {
  const { pool } = await setup();
  await pool.request('a', 'heavy');
  await pool.request('b', 'heavy');
  const pending = pool.request('b', 'wait');
  pool.waiting('b', true);
  expect(await pending).toContain('普通');
  await pool.request('c', 'heavy');
  const stopped = expect(pool.request('c', 'wait')).rejects.toThrow('停止');
  await pool.remove('c');
  await stopped;
  await pool.remove('a');
  expect(pool.info('b')?.memoryMiB).toBe(2048);
});
it('uses working memory, retracts cooled requests and defers unsafe shrink', async () => {
  const { pool, b, update } = await setup();
  b.current = 1900 * mib;
  await pool.refresh('b');
  expect(update).not.toHaveBeenCalled();
  await pool.request('a', 'heavy');
  b.working = b.current;
  await pool.refresh('b');
  expect(pool.info('b')?.state).toContain('等待');
  b.working = 500 * mib;
  await pool.refresh('b');
  await pool.remove('a');
  expect(pool.info('b')?.state).toBe('普通');
  b.working = b.current;
  await pool.refresh('b');
  expect(pool.info('b')?.memoryMiB).toBe(7168);
  await pool.request('c', 'heavy');
  expect(await pool.request('b', 'release')).toContain('内存回落');
  expect(update).toHaveBeenCalledTimes(2);
  b.working = 300 * mib;
  await vi.advanceTimersByTimeAsync(3100);
  expect(update.mock.calls.slice(-2)).toEqual([
    ['b', false],
    ['c', true],
  ]);
});
it('keeps CPU-intensive jobs and reclaims after sustained idle', async () => {
  const { pool, b } = await setup();
  await pool.request('b', 'heavy');
  await pool.refresh('b');
  vi.setSystemTime(Date.now() + 91000);
  b.cpu = 91000000;
  await pool.refresh('b');
  expect(pool.info('b')).toMatchObject({ cpuPercent: 100, memoryMiB: 7168 });
  await vi.advanceTimersByTimeAsync(92000);
  expect(pool.info('b')?.memoryMiB).toBe(2048);
});
it('reports OOM once per counter increase and requests capacity without replay', async () => {
  const { pool, b, signal, update } = await setup();
  b.kills++;
  await pool.refresh('b');
  await pool.refresh('b');
  expect(signal).toHaveBeenCalledTimes(1);
  expect(signal).toHaveBeenCalledWith('oom', expect.stringContaining('安全'));
  b.kills++;
  await pool.refresh('b');
  expect(signal).toHaveBeenLastCalledWith('oom', expect.stringContaining('重型配额'));
  expect(update).toHaveBeenCalledTimes(1);
});
it('continues the queue after resize failure', async () => {
  const { pool, update } = await setup();
  await pool.request('a', 'heavy');
  await pool.request('b', 'heavy');
  await pool.request('c', 'heavy');
  update.mockRejectedValueOnce(Error('resize'));
  const failed = expect(pool.request('b', 'wait')).rejects.toThrow('扩容失败');
  await pool.remove('a');
  await failed;
  expect(await pool.request('c', 'status')).toContain('已分配');
});

const minute = 60000;
it('rotates at a safe boundary, preserves aged waiters and never resets a live slice on duplicate heavy', async () => {
  const { pool, signal, b, update } = await setup();
  const start = Date.now();
  b.working = 1600 * mib;
  await pool.request('b', 'heavy', '基线');
  await pool.request('a', 'heavy');
  const sample = async (minutes: number) => {
    vi.setSystemTime(start + minutes * minute);
    await pool.refresh('b');
  };
  await sample(8);
  expect(signal).not.toHaveBeenCalled();
  await sample(9);
  expect(signal).toHaveBeenCalledWith('rotation', expect.stringContaining('1 分钟'));
  await pool.request('b', 'heavy');
  await pool.request('c', 'heavy');
  expect(pool.info('b')).toMatchObject({
    grantedAt: start,
    sliceEndsAt: start + 10 * minute,
    waitingCount: 2,
  });
  await sample(10);
  await sample(14);
  expect(signal).toHaveBeenCalledTimes(2);
  expect(await pool.request('b', 'status')).toContain('yield');
  await sample(15);
  await sample(16);
  expect(signal).toHaveBeenCalledTimes(3);
  expect(signal).toHaveBeenLastCalledWith('rotation', expect.stringContaining('15 分钟'));
  expect(pool.info('a')).toMatchObject({ queuePosition: 1, priorityWait: true });
  expect(pool.info('c')).toMatchObject({ queuePosition: 2, priorityWait: false });
  expect(update).toHaveBeenCalledTimes(1);
  const next = pool.request('a', 'wait');
  expect(await pool.request('b', 'yield', '复测')).toContain('等待');
  expect(await next).toContain('已分配');
  expect(update.mock.calls).toEqual([
    ['b', true],
    ['b', false],
    ['a', true],
  ]);
  expect(pool.info('b')).toMatchObject({
    waitingSince: Date.now(),
    reason: '复测',
    queuePosition: 2,
  });
  expect(pool.info('b')?.grantedAt).toBeUndefined();
  await pool.request('b', 'heavy');
  await pool.request('a', 'release');
  expect(pool.info('c')?.state).toBe('重型');
  await pool.request('c', 'release');
  expect(pool.info('b')?.grantedAt).toBe(Date.now());
});
it('leaves an uncontested busy owner alone, and withdraws a late rotation when the queue empties', async () => {
  const { pool, b, signal, update } = await setup();
  b.working = 1600 * mib;
  await pool.request('b', 'heavy');
  vi.setSystemTime(Date.now() + 45 * minute);
  await pool.refresh('b');
  expect(signal).not.toHaveBeenCalled();
  await pool.request('a', 'heavy');
  expect(signal).toHaveBeenCalledWith('rotation', expect.stringContaining('已到'));
  await pool.request('a', 'release');
  expect(pool.info('b')?.sliceEndsAt).toBeUndefined();
  expect(await pool.request('b', 'yield')).toContain('已分配');
  expect(update).toHaveBeenCalledTimes(1);
});
it('does not grant a second slot or allow heavy to undo yield while memory is high', async () => {
  const { pool, b, update } = await setup();
  await pool.request('b', 'heavy');
  await pool.request('a', 'heavy');
  b.working = 2000 * mib;
  expect(await pool.request('b', 'yield')).toContain('安全缩容');
  expect(await pool.request('b', 'heavy')).toContain('让渡');
  expect(pool.info('b')).toMatchObject({ state: '等待内存回落', requeuing: true });
  expect(update).toHaveBeenCalledTimes(1);
  b.working = 300 * mib;
  await vi.advanceTimersByTimeAsync(3100);
  expect(pool.info('a')?.state).toBe('重型');
  expect(pool.info('b')?.queuePosition).toBe(1);
});
it('cancels pending requeue on user interaction during a failed downgrade', async () => {
  const { pool, update } = await setup();
  await pool.request('b', 'heavy');
  await pool.request('a', 'heavy');
  update.mockRejectedValueOnce(Error('retry'));
  await pool.request('b', 'yield');
  expect(pool.info('b')?.state).toBe('缩容重试中');
  pool.waiting('b', true);
  await vi.advanceTimersByTimeAsync(5100);
  expect(pool.info('a')?.state).toBe('重型');
  expect(pool.info('b')?.state).toBe('普通');
  expect(pool.info('b')?.queuePosition).toBeUndefined();
});
it('counts only active heavy grants toward the targeted cost reminder, across rotations', async () => {
  const { pool, b } = await setup();
  const signal = vi.fn();
  pool.listen('b', signal, true);
  b.working = 1600 * mib;
  await pool.request('b', 'heavy');
  await pool.request('a', 'heavy');
  const start = Date.now();
  vi.setSystemTime(start + 6 * minute);
  await pool.request('b', 'yield');
  vi.setSystemTime(start + 26 * minute);
  await pool.request('a', 'release');
  await pool.refresh('b');
  vi.setSystemTime(start + 29 * minute);
  await pool.refresh('b');
  expect(signal).not.toHaveBeenCalledWith('budget', expect.any(String));
  vi.setSystemTime(start + 30 * minute);
  await pool.refresh('b');
  await pool.refresh('b');
  expect(signal.mock.calls.filter(([kind]) => kind === 'budget')).toHaveLength(1);
  expect(pool.info('b')?.state).toBe('重型');
});
it('combines the targeted cost reminder with a simultaneous handoff', async () => {
  const { pool, b } = await setup();
  const signal = vi.fn();
  pool.listen('b', signal, true);
  b.working = 1600 * mib;
  await pool.request('b', 'heavy');
  await pool.request('c', 'heavy');
  vi.setSystemTime(Date.now() + 10 * minute);
  await pool.refresh('b');
  expect(signal).toHaveBeenCalledTimes(1);
  expect(signal).toHaveBeenCalledWith('rotation', expect.stringContaining('累计已使用'));
});
