import { it, expect, vi } from 'vitest';
import { resolve, join } from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { CodexRuntime, inspectCodexExecutable, type RunOptions } from '@workbench/runtime-adapter';
const options = (prompt: string): RunOptions => ({
  cwd: process.cwd(),
  prompt,
  role: 'ASSISTANT',
  onThread: () => {},
  onTurn: () => {},
  onEvent: () => {},
  onRequest: async () => ({}),
});
it('M2 handles stdio handshake, notifications, persistent thread resume and exits', async () => {
  const runtime = new CodexRuntime({
    cwd: process.cwd(),
    binary: process.execPath,
    args: [resolve('tests/fixtures/codex.mjs')],
  });
  try {
    const first = await runtime.run(options('hello'));
    expect(first.text).toBe('真实协议测试输出');
    const resumed = await runtime.run({ ...options('again'), threadId: first.threadId });
    expect(resumed.threadId).toBe(first.threadId);
  } finally {
    await runtime.stop();
  }
  expect(runtime.pid).toBe(null);
});
it('passes the shared Git root and network access on new and resumed workspace developer threads', async () => {
  const runtime = new CodexRuntime({
    cwd: process.cwd(),
    binary: process.execPath,
    args: [resolve('tests/fixtures/codex.mjs')],
  });
  const requests = vi.spyOn(runtime, 'request');
  const writableRoots = [resolve('primary-project/.git')];
  const run = {
    ...options('write'),
    role: 'DEVELOPER' as const,
    writableRoots,
    networkAccess: true,
  };
  try {
    const first = await runtime.run(run);
    await runtime.run({ ...run, threadId: first.threadId });
    const threadCalls = requests.mock.calls.filter(([method]) =>
      ['thread/start', 'thread/resume'].includes(method),
    );
    expect(threadCalls.map(([method]) => method)).toEqual(['thread/start', 'thread/resume']);
    for (const [, params] of threadCalls)
      expect(params).toMatchObject({
        sandbox: 'workspace-write',
        config: {
          'sandbox_workspace_write.writable_roots': writableRoots,
          'sandbox_workspace_write.network_access': true,
        },
      });
    for (const sandbox of ['read-only', 'danger-full-access']) {
      requests.mockClear();
      await runtime.run({ ...run, sandbox });
      const params = requests.mock.calls.find(([method]) => method === 'thread/start')![1];
      expect(params?.sandbox).toBe(sandbox);
      expect(params).not.toHaveProperty('config');
    }
    requests.mockClear();
    await runtime.run({ ...options('investigate'), writableRoots });
    expect(
      requests.mock.calls.find(([method]) => method === 'thread/start')![1],
    ).not.toHaveProperty('config');
  } finally {
    await runtime.stop();
  }
});
it('sets networking without writable roots for new and resumed read-only turns', async () => {
  const runtime = new CodexRuntime({
    cwd: process.cwd(),
    binary: process.execPath,
    args: [resolve('tests/fixtures/codex.mjs')],
  });
  const requests = vi.spyOn(runtime, 'request');
  try {
    const run = { ...options('inspect'), networkAccess: true, writableRoots: [process.cwd()] };
    const { threadId } = await runtime.run(run);
    await runtime.run({ ...run, threadId });
    await runtime.run({ ...run, threadId, networkAccess: false });
    expect(
      requests.mock.calls
        .filter(([method]) => method === 'turn/start')
        .map(([, params]) => params?.sandboxPolicy),
    ).toEqual([true, true, false].map((networkAccess) => ({ type: 'readOnly', networkAccess })));
  } finally {
    await runtime.stop();
  }
});
it('interrupt acknowledgement arrives before terminal notification', async () => {
  const runtime = new CodexRuntime({
    cwd: process.cwd(),
    binary: process.execPath,
    args: [resolve('tests/fixtures/codex.mjs')],
  });
  let threadId = '',
    turnId = '';
  let started!: () => void;
  const ready = new Promise<void>((r) => (started = r));
  const result = runtime.run({
    ...options('WAIT'),
    onThread: (id) => (threadId = id),
    onTurn: (id) => {
      turnId = id;
      started();
    },
  });
  try {
    await ready;
    let done = false;
    void result.then(() => {
      done = true;
    });
    await runtime.interrupt(threadId, turnId);
    expect(done).toBe(false);
    expect((await result).status).toBe('interrupted');
  } finally {
    await runtime.stop();
  }
});
it('rejects an unrelated codex from PATH and honors an explicit executable override', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-cli-resolution-'));
  try {
    const wrong = join(dir, 'codex'),
      correct = join(dir, 'actual-codex');
    await writeFile(wrong, "#!/bin/sh\nprintf '0.2.3\\n'\n", { mode: 0o755 });
    await writeFile(correct, "#!/bin/sh\nprintf 'codex-cli 0.174.0\\n'\n", { mode: 0o755 });
    vi.stubEnv('PATH', dir);
    vi.stubEnv('WORKBENCH_CODEX_BIN', '');
    await expect(inspectCodexExecutable()).rejects.toThrow('不是 Codex CLI');
    vi.stubEnv('WORKBENCH_CODEX_BIN', correct);
    await expect(inspectCodexExecutable()).resolves.toEqual({
      binary: correct,
      version: 'codex-cli 0.174.0',
    });
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

it('liveness inspection settles a hanging Turn even when the process exit notification was lost', async () => {
  const { processStart } = await import('@workbench/runtime-adapter');
  const { until } = await import('./helpers.js');
  const runtime = new CodexRuntime({
    cwd: process.cwd(),
    binary: process.execPath,
    args: [resolve('tests/fixtures/codex.mjs')],
  });
  let ready!: () => void;
  const started = new Promise<void>((resolve) => (ready = resolve));
  const result = runtime.run({ ...options('WAIT'), onTurn: () => ready() });
  void result.catch(() => {});
  try {
    await started;
    const pid = runtime.pid!;
    expect(pid).not.toBe(process.pid);
    const proc = (runtime as unknown as { process: { removeAllListeners(name: string): void } })
      .process;
    proc.removeAllListeners('exit');
    process.kill(pid, 'SIGKILL');
    await until(async () => (await processStart(pid)) === null);
    await expect(runtime.checkHealth()).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    await expect(result).rejects.toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
  } finally {
    await runtime.stop();
  }
});

it('raises medium only on supported active models, including resumed threads', async () => {
  const runtime = new CodexRuntime({
    cwd: process.cwd(),
    binary: process.execPath,
    args: [resolve('tests/fixtures/codex.mjs')],
  });
  const requests = vi.spyOn(runtime, 'request');
  try {
    const base = { ...options('check'), effort: 'medium', preferHigh: true };
    const first = await runtime.run(base);
    await runtime.run({ ...base, threadId: first.threadId });
    await runtime.run({ ...base, model: 'limited' });
    await runtime.run({ ...base, effort: 'xhigh' });
    await runtime.run({ ...base, preferHigh: false });
    expect(requests.mock.calls.filter(([m]) => m === 'model/list')).toHaveLength(2);
    expect(
      requests.mock.calls.filter(([m]) => m === 'turn/start').map(([, p]) => p?.effort),
    ).toEqual(['high', 'high', 'medium', 'xhigh', 'medium']);
  } finally {
    await runtime.stop();
  }
});

it('drains runaway output without dispatching the backlog before the interrupt acknowledgement', async () => {
  const { TurnStream } = await import('../apps/server/src/modules/turn-stream.js');
  const runtime = new CodexRuntime({
    cwd: process.cwd(),
    binary: process.execPath,
    args: [resolve('tests/fixtures/codex.mjs')],
  });
  let thread = '',
    turn = '',
    seen = 0;
  const writes = vi.fn();
  const stream = new TurnStream(true, writes, () => {
    void runtime.interrupt(thread, turn);
  });
  try {
    const result = await runtime.run({
      ...options('WAIT_FLOOD'),
      onThread: (id) => (thread = id),
      onTurn: (id) => (turn = id),
      onEvent: (event) => {
        seen++;
        stream.push(event);
      },
      discardOutput: () => !!stream.reason,
    });
    expect(result.status).toBe('interrupted');
    expect(stream.finish()).toContain('空白');
    expect(seen).toBeLessThan(60);
    expect(writes).toHaveBeenCalledTimes(1);
    const next = await runtime.run(options('healthy'));
    expect(next.status).toBe('completed');
  } finally {
    stream.finish();
    await runtime.stop();
  }
});

it('uses an isolated ephemeral read-only thread for Assistant evidence lookup', async () => {
  const runtime = new CodexRuntime({
    cwd: process.cwd(),
    binary: process.execPath,
    args: [resolve('tests/fixtures/codex.mjs')],
  });
  const requests = vi.spyOn(runtime, 'request');
  try {
    await runtime.run({
      ...options('lookup'),
      evidenceOnly: true,
      sandbox: 'read-only',
      networkAccess: false,
      tools: [],
    });
    const thread = requests.mock.calls.find(([method]) => method === 'thread/start')![1];
    expect(thread).toMatchObject({
      ephemeral: true,
      sandbox: 'read-only',
      config: {
        'features.shell_tool': false,
        'features.multi_agent': false,
        web_search: 'disabled',
      },
    });
    expect(thread).not.toHaveProperty('dynamicTools');
    expect(requests.mock.calls.find(([method]) => method === 'turn/start')![1]).toMatchObject({
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    });
  } finally {
    await runtime.stop();
  }
});
