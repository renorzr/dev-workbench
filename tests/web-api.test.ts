import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../apps/web/src/api.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('coalesces overlapping history/project refreshes into one GET and releases the entry on completion', async () => {
  let complete!: (response: Response) => void;
  const fetch = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        complete = resolve;
      }),
  );
  vi.stubGlobal('fetch', fetch);
  const requests = Array.from({ length: 20 }, () => api('/api/projects/test/snapshot'));
  expect(fetch).toHaveBeenCalledTimes(1);
  complete(Response.json({ value: 1 }));
  expect(await Promise.all(requests)).toEqual(Array.from({ length: 20 }, () => ({ value: 1 })));
  const next = api('/api/projects/test/snapshot');
  expect(fetch).toHaveBeenCalledTimes(2);
  complete(Response.json({ value: 2 }));
  expect(await next).toEqual({ value: 2 });
});

it('cancels abandoned requests without cancelling other subscribers to the same URL', async () => {
  let complete!: (response: Response) => void;
  let requestSignal: AbortSignal | undefined;
  vi.stubGlobal(
    'fetch',
    vi.fn((_path, options) => {
      requestSignal = options.signal;
      return new Promise<Response>((resolve) => {
        complete = resolve;
      });
    }),
  );
  const first = new AbortController();
  const second = new AbortController();
  const a = api('/api/shared', 'GET', undefined, { signal: first.signal });
  const b = api('/api/shared', 'GET', undefined, { signal: second.signal });
  first.abort();
  await expect(a).rejects.toMatchObject({ name: 'AbortError' });
  expect(requestSignal?.aborted).toBe(false);
  complete(Response.json({ shared: true }));
  await expect(b).resolves.toEqual({ shared: true });
});

it('aborts the underlying GET when its final view leaves, allowing a fresh request on return', async () => {
  const signals: AbortSignal[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (_path, options) =>
        new Promise<Response>((_resolve, reject) => {
          signals.push(options.signal);
          options.signal.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        }),
    ),
  );
  const controller = new AbortController();
  const a = api('/api/abandoned', 'GET', undefined, { signal: controller.signal });
  controller.abort();
  await expect(a).rejects.toMatchObject({ name: 'AbortError' });
  expect(signals[0].aborted).toBe(true);
  const nextController = new AbortController();
  const b = api('/api/abandoned', 'GET', undefined, { signal: nextController.signal });
  expect(signals).toHaveLength(2);
  nextController.abort();
  await expect(b).rejects.toMatchObject({ name: 'AbortError' });
});

it('bounds a stalled response body and allows a later poll to recover', async () => {
  vi.useFakeTimers();
  let signal!: AbortSignal;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_path, options) => {
      signal = options.signal;
      return {
        ok: true,
        json: () =>
          new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            ),
          ),
      };
    }),
  );
  const pending = api('/api/timeout', 'GET', undefined, { timeoutMs: 5000 });
  const check = expect(pending).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
  await vi.advanceTimersByTimeAsync(5000);
  await check;
  expect(signal.aborted).toBe(true);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ recovered: true })),
  );
  expect(await api('/api/timeout')).toEqual({ recovered: true });
});
