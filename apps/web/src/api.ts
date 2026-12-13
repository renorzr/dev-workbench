export class ApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
  }
}
type RequestOptions = { signal?: AbortSignal; timeoutMs?: number };
type PendingGet = {
  controller: AbortController;
  promise: Promise<unknown>;
  consumers: Set<symbol>;
};
const pendingGets = new Map<string, PendingGet>();

async function request<T>(
  path: string,
  method: string,
  body: unknown,
  options: RequestOptions,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort();
    },
    options.timeoutMs ?? (method === 'GET' ? 15000 : 30000),
  );
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  try {
    const response = await fetch(path, {
      method,
      signal,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const value = await response.json();
    if (!response.ok)
      throw new ApiError(
        value.error?.message ?? '请求失败',
        value.error?.code ?? 'REQUEST_FAILED',
        response.status,
      );
    return value as T;
  } catch (error) {
    if (timedOut) throw new ApiError('请求超时，请检查连接后重试', 'REQUEST_TIMEOUT', 0);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// Repeated polling and websocket refreshes share one request per URL. Cancelling
// a view releases its subscription; other mounted consumers keep their request.
export function api<T>(
  path: string,
  method = 'GET',
  body?: unknown,
  options: RequestOptions = {},
): Promise<T> {
  if (method !== 'GET') return request<T>(path, method, body, options);
  if (options.signal?.aborted)
    return Promise.reject(new DOMException('Request cancelled', 'AbortError'));
  let pending = pendingGets.get(path);
  if (!pending) {
    const controller = new AbortController();
    pending = {
      controller,
      consumers: new Set(),
      promise: request(path, method, body, { ...options, signal: controller.signal }),
    };
    pendingGets.set(path, pending);
    const entry = pending;
    const clear = () => {
      if (pendingGets.get(path) === entry) pendingGets.delete(path);
    };
    void entry.promise.then(clear, clear);
  }
  const entry = pending;
  const consumer = Symbol();
  entry.consumers.add(consumer);
  return new Promise<T>((resolve, reject) => {
    const release = () => {
      options.signal?.removeEventListener('abort', cancel);
      entry.consumers.delete(consumer);
      if (!entry.consumers.size && pendingGets.get(path) === entry) {
        pendingGets.delete(path);
        entry.controller.abort();
      }
    };
    const cancel = () => {
      release();
      reject(new DOMException('Request cancelled', 'AbortError'));
    };
    options.signal?.addEventListener('abort', cancel, { once: true });
    void entry.promise.then(
      (value) => {
        release();
        resolve(value as T);
      },
      (error) => {
        release();
        reject(error);
      },
    );
  });
}
