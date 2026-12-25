import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFile, readdir, appendFile, mkdir, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, resolve, isAbsolute, delimiter } from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export async function inspectCodexExecutable(
  command = process.env.WORKBENCH_CODEX_BIN || 'codex',
  cwd = process.cwd(),
) {
  const candidates =
    isAbsolute(command) || command.includes('/')
      ? [resolve(cwd, command)]
      : (process.env.PATH ?? '')
          .split(delimiter)
          .map((directory) => resolve(cwd, directory, command));
  let binary: string | undefined;
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      binary = candidate;
      break;
    } catch {}
  }
  if (!binary)
    throw new Error(
      `找不到 Codex CLI：${command}。请设置 WORKBENCH_CODEX_BIN 为正确的可执行文件绝对路径。`,
    );
  const { stdout } = await execute(binary, ['--version'], {
    cwd,
    timeout: 10000,
    maxBuffer: 64 * 1024,
  });
  const version = stdout.trim();
  if (!/^codex-cli\s+\d+\./.test(version))
    throw new Error(
      `选中的程序不是 Codex CLI：${binary}（版本输出：${version.slice(0, 120) || '空'}）。请设置 WORKBENCH_CODEX_BIN，避免调用同名工具。`,
    );
  return { binary, version };
}

export type RpcParams = Record<string, unknown>;
export interface RuntimeEvent {
  method: string;
  params: RpcParams;
}
export interface RuntimeRequest extends RuntimeEvent {
  id: string | number;
}
export interface ToolSpec {
  type: 'function';
  name: string;
  description: string;
  inputSchema: unknown;
}
export interface RunOptions {
  cwd: string;
  prompt: string;
  localImages?: string[];
  role: 'ASSISTANT' | 'MONITOR' | 'DEVELOPER';
  threadId?: string;
  model?: string | null;
  effort?: string;
  preferHigh?: boolean;
  onEffort?: (effort: string) => void;
  sandbox?: string;
  writableRoots?: string[];
  networkAccess?: boolean;
  tools?: ToolSpec[];
  outputSchema?: unknown;
  onThread: (threadId: string) => void;
  onTurn: (turnId: string) => void;
  onEvent: (event: RuntimeEvent) => void;
  reportOnly?: boolean;
  evidenceOnly?: boolean;
  discardOutput?: () => boolean;
  onRequest: (request: RuntimeRequest) => Promise<unknown>;
}
export interface TurnResult {
  threadId: string;
  turnId: string;
  status: string;
  text: string;
  error: unknown;
}
export class RuntimeUnavailableError extends Error {
  readonly code = 'RUNTIME_UNAVAILABLE';
}
export interface Runtime {
  readonly instanceId: string;
  readonly pid: number | null;
  start(): Promise<void>;
  stop(): Promise<void>;
  run(options: RunOptions): Promise<TurnResult>;
  steer?(threadId: string, turnId: string, text: string): Promise<void>;
  interrupt(threadId: string, turnId: string): Promise<void>;
  terminateBackgroundProcess?(threadId: string, processId: string): Promise<boolean>;
  backgroundProcesses(threadId: string): Promise<unknown[]>;
  onExit?: (error: Error) => void;
  checkHealth?(): Promise<void>;
}
export async function processStart(pid: number) {
  try {
    return (
      (await readFile(`/proc/${pid}/stat`, 'utf8'))
        .split(') ')
        .slice(1)
        .join(') ')
        .split(' ')[19] ?? null
    );
  } catch {
    return null;
  }
}
export async function processGroupMembers(group: number) {
  const members: number[] = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const fields = (await readFile(`/proc/${entry}/stat`, 'utf8'))
        .split(') ')
        .slice(1)
        .join(') ')
        .split(' ');
      if (Number(fields[2]) === group && !['Z', 'X'].includes(fields[0]!))
        members.push(Number(entry));
    } catch {}
  }
  return members;
}
export async function stopOwnedGroup(pid: number, start: string | null) {
  if (!start || (await processStart(pid)) !== start) {
    if ((await processStart(pid)) !== null) throw new Error('进程身份变化，不能自动终止');
    if ((await processGroupMembers(pid)).length)
      throw new Error('Runtime 已退出但进程组仍有成员，需人工检查');
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  for (let i = 0; i < 40; i++) {
    if ((await processGroupMembers(pid)).length === 0) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  for (let i = 0; i < 20; i++) {
    if ((await processGroupMembers(pid)).length === 0) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('无法确认 Runtime 进程组已停止');
}

export class CodexRuntime implements Runtime {
  readonly instanceId = randomUUID();
  private process: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<
    string,
    { resolve: (v: RpcParams) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  private interrupting = new Map<string, () => void>();
  private listeners = new Set<(event: RuntimeEvent) => void>();
  private handlers = new Map<string, (request: RuntimeRequest) => Promise<unknown>>();
  private sequence = 0;
  private ready: Promise<void> | null = null;
  private identity: string | null = null;
  private stopping = false;
  private failure: RuntimeUnavailableError | null = null;
  onExit?: (error: Error) => void;
  constructor(
    private options: {
      cwd: string;
      logPath?: string;
      binary?: string;
      args?: string[];
      requestTimeout?: number;
      refreshAuth?: () => Promise<RpcParams>;
    },
  ) {}
  get pid() {
    return this.process?.pid ?? null;
  }
  private write(value: unknown) {
    if (!this.process || this.process.killed) throw new Error('Codex Runtime 未启动');
    this.process.stdin.write(JSON.stringify(value) + '\n');
  }
  request(
    method: string,
    params: RpcParams = {},
    timeout = this.options.requestTimeout ?? 60000,
  ): Promise<RpcParams> {
    return new Promise((resolve, reject) => {
      const id = String(++this.sequence);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex 请求超时：${method}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  private async receive(line: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.method && typeof msg.method === 'string') {
      const event = { method: msg.method, params: (msg.params ?? {}) as RpcParams };
      if (msg.id !== undefined) {
        const request = { ...event, id: msg.id as string | number };
        const threadId = event.params.threadId as string | undefined;
        const handler = threadId ? this.handlers.get(threadId) : undefined;
        try {
          if (msg.method === 'account/chatgptAuthTokens/refresh' && this.options.refreshAuth) {
            this.write({ id: msg.id, result: await this.options.refreshAuth() });
            return;
          }
          if (!handler) {
            this.write({
              id: msg.id,
              error: { code: -32601, message: 'Unsupported server request' },
            });
            return;
          }
          const result = await handler(request);
          this.write({ id: msg.id, result });
        } catch (error) {
          try {
            this.write({
              id: msg.id,
              error: {
                code: -32603,
                message: error instanceof Error ? error.message : 'Tool failed',
              },
            });
          } catch {}
        }
      } else for (const listener of this.listeners) listener(event);
    } else if (msg.id !== undefined) {
      const pending = this.pending.get(String(msg.id));
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(String(msg.id));
      if (msg.error) pending.reject(new Error(JSON.stringify(msg.error)));
      else pending.resolve((msg.result ?? {}) as RpcParams);
    }
  }
  async checkHealth() {
    const pid = this.pid;
    if (this.failure) throw this.failure;
    if (
      !pid ||
      !this.identity ||
      (await processStart(pid)) !== this.identity ||
      this.process?.exitCode !== null ||
      this.process?.signalCode !== null
    ) {
      const error = new RuntimeUnavailableError('Codex Runtime 进程已消失或身份不匹配');
      this.fail(error);
      throw error;
    }
  }
  async start() {
    if (this.failure && this.process) throw this.failure;
    if (this.ready) return this.ready;
    this.ready = (async () => {
      this.stopping = false;
      this.failure = null;
      if (this.options.logPath) await mkdir(dirname(this.options.logPath), { recursive: true });
      const executable = this.options.args
        ? { binary: this.options.binary ?? 'codex', version: 'custom transport' }
        : await inspectCodexExecutable(this.options.binary, this.options.cwd);
      if (this.options.logPath)
        await appendFile(
          this.options.logPath,
          `[workbench] ${executable.version}: ${executable.binary}\n`,
        );
      const proc = spawn(executable.binary, this.options.args ?? ['app-server', '--stdio'], {
        cwd: this.options.cwd,
        stdio: 'pipe',
        detached: true,
        env: { ...process.env },
      });
      this.process = proc;
      proc.on('error', (error) => this.fail(error));
      proc.once('exit', (code, signal) => {
        this.fail(new Error(`Codex Runtime 已退出 (${signal ?? code})`));
      });
      proc.stderr.on('data', (chunk: Buffer) => {
        if (this.options.logPath) void appendFile(this.options.logPath, chunk).catch(() => {});
      });
      const lines = createInterface({ input: proc.stdout });
      // Bound uninterrupted parsing so bursts cannot monopolize the event loop.
      void (async () => {
        let count = 0;
        for await (const line of lines) {
          // Tool requests can await human input. Keep processing RPC replies.
          void this.receive(line).catch((error) =>
            this.fail(error instanceof Error ? error : new Error(String(error))),
          );
          if (++count % 128 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
        }
      })().catch((error) => this.fail(error instanceof Error ? error : new Error(String(error))));
      if (proc.pid) this.identity = await processStart(proc.pid);
      await this.request(
        'initialize',
        {
          clientInfo: { name: 'ai_development_workbench', version: '0.1.0' },
          capabilities: { experimentalApi: true },
        },
        15000,
      );
      this.write({ method: 'initialized' });
    })();
    try {
      await this.ready;
    } catch (error) {
      await this.stop().catch(() => {});
      throw error;
    }
  }
  private fail(cause: Error) {
    if (this.failure) return;
    const error =
      cause instanceof RuntimeUnavailableError ? cause : new RuntimeUnavailableError(cause.message);
    this.failure = error;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    for (const listener of this.listeners)
      listener({ method: 'runtime/exit', params: { message: error.message } });
    this.ready = null;
    if (!this.stopping) this.onExit?.(error);
  }
  async stop() {
    this.stopping = true;
    this.fail(new RuntimeUnavailableError('Codex Runtime 已停止'));
    const pid = this.pid;
    if (pid) await stopOwnedGroup(pid, this.identity);
    this.process = null;
    this.ready = null;
  }
  private highSupport = new Map<string, boolean>();
  private async supportsHigh(model: string) {
    const cached = this.highSupport.get(model);
    if (cached !== undefined) return cached;
    try {
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        const res = await this.request(
          'model/list',
          { limit: 100, includeHidden: true, ...(cursor ? { cursor } : {}) },
          3000,
        );
        const models = res.data as {
          id: string;
          model: string;
          supportedReasoningEfforts?: { reasoningEffort: string }[];
        }[];
        const info = models.find((m) => m.model === model || m.id === model);
        if (info) {
          const supported =
            info.supportedReasoningEfforts?.some((o) => o.reasoningEffort === 'high') ?? false;
          this.highSupport.set(model, supported);
          return supported;
        }
        if (typeof res.nextCursor !== 'string' || !res.nextCursor) break;
        cursor = res.nextCursor;
      }
    } catch {
      /* Older providers may not expose model capabilities. */
    }
    return false;
  }
  async run(options: RunOptions): Promise<TurnResult> {
    await this.start();
    if (this.failure) throw this.failure;
    const sandbox =
      options.sandbox ?? (options.role === 'DEVELOPER' ? 'workspace-write' : 'read-only');
    const config = {
      cwd: options.cwd,
      approvalPolicy: 'never',
      sandbox,
      ...(options.role === 'DEVELOPER' && sandbox === 'workspace-write'
        ? {
            config: {
              'sandbox_workspace_write.writable_roots': options.writableRoots ?? [],
              ...(options.networkAccess !== undefined
                ? { 'sandbox_workspace_write.network_access': options.networkAccess }
                : {}),
            },
          }
        : {}),
      ...(options.reportOnly || options.evidenceOnly
        ? {
            ...(options.evidenceOnly ? { ephemeral: true } : {}),
            config: {
              'features.shell_tool': false,
              'features.unified_exec': false,
              'features.code_mode': false,
              'features.multi_agent': false,
              web_search: 'disabled',
            },
          }
        : {}),
      ...(options.model ? { model: options.model } : {}),
      developerInstructions: options.evidenceOnly
        ? '你是项目 Assistant，只能从提供的历史回复摘录可核对的事实。禁止调用工具、执行操作、代用户授权或决策。'
        : options.reportOnly
          ? '你只负责根据提供的证据整理执行报告。禁止使用工具或执行任何操作。'
          : options.role === 'DEVELOPER' && sandbox !== 'read-only'
            ? '你是工作台 Developer。持续推进当前授权目标，主动排障和验证，直到交付或确有无法自行消除的障碍。不自动合并主分支。禁止自行创建子 Agent。'
            : '你是工作台只读 Agent。主动调查到取得可核验证据，遇到工具限制时尝试其他获准路径。可以调查代码，不可修改项目。联网仅用于任务所需的只读查询，禁止远端写操作或泄露凭证。排查 GitHub Actions 时优先用 gh，若日志缓存不可写或运行正在重试，用 gh api repos/{owner}/{repo}/actions/jobs/{job_id}/logs 读取对应任务日志。正式研发只能提议 Ticket 草稿，创建和授权须由用户点击界面选项。禁止自行创建子 Agent。',
    };
    let threadId = options.threadId;
    let activeModel = options.model;
    if (threadId) {
      try {
        const resumed = await this.request('thread/resume', {
          ...config,
          threadId,
          excludeTurns: true,
        });
        threadId = (resumed.thread as { id: string }).id;
        if (typeof resumed.model === 'string') activeModel = resumed.model;
      } catch (error) {
        if (
          error instanceof Error &&
          /thread.*not found|no rollout|thread.*does not exist|session.*not found/i.test(
            error.message,
          )
        )
          threadId = undefined;
        else throw error;
      }
    }
    if (!threadId) {
      const started = await this.request('thread/start', {
        ...config,
        ...(options.tools?.length ? { dynamicTools: options.tools } : {}),
      });
      threadId = (started.thread as { id: string }).id;
      if (typeof started.model === 'string') activeModel = started.model;
    }
    options.onThread(threadId);
    let effort = options.effort;
    if (
      options.preferHigh &&
      effort === 'medium' &&
      activeModel &&
      (await this.supportsHigh(activeModel))
    )
      effort = 'high';
    if (effort) options.onEffort?.(effort);
    const tid = threadId;
    this.handlers.set(tid, options.onRequest);
    let text = '',
      finalText = '',
      turnId = '';
    let finish!: (value: TurnResult) => void, fail!: (error: Error) => void;
    const completed = new Promise<TurnResult>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    // Attach a rejection handler before sending turn/start; process exit can arrive first.
    void completed.catch(() => {});
    let draining = false;
    let deadline: NodeJS.Timeout | undefined;
    const listener = (event: RuntimeEvent) => {
      if (event.method === 'runtime/exit') {
        fail(new RuntimeUnavailableError(String(event.params.message)));
        return;
      }
      if (event.params.threadId !== tid) return;
      const eventTurn =
        event.params.turnId ?? (event.params.turn as { id?: string } | undefined)?.id;
      if (turnId && eventTurn && eventTurn !== turnId) return;
      const discard = draining || options.discardOutput?.();
      if (discard && event.method !== 'turn/completed') return;
      try {
        if (!discard) options.onEvent(event);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (options.discardOutput?.() && event.method !== 'turn/completed') return;
      if (event.method === 'item/agentMessage/delta') text += String(event.params.delta ?? '');
      if (event.method === 'item/completed') {
        const item = event.params.item as
          { type?: string; text?: string; phase?: string } | undefined;
        if (item?.type === 'agentMessage' && item.text) finalText = item.text;
      }
      if (event.method === 'turn/completed') {
        const turn = event.params.turn as { id: string; status: string; error: unknown };
        finish({
          threadId: tid,
          turnId: turn.id,
          status: turn.status,
          text: finalText || text,
          error: turn.error,
        });
      }
    };
    this.listeners.add(listener);
    try {
      const result = await this.request('turn/start', {
        threadId: tid,
        // The thread sandbox name alone leaves read-only networking disabled.
        // Apply the policy on each turn, including resumed investigations.
        ...(sandbox === 'read-only' && options.networkAccess !== undefined
          ? { sandboxPolicy: { type: 'readOnly', networkAccess: options.networkAccess } }
          : {}),
        input: [
          { type: 'text', text: options.prompt },
          ...(options.localImages ?? []).map((path) => ({ type: 'localImage', path })),
        ],
        ...(effort ? { effort } : {}),
        ...(options.outputSchema ? { outputSchema: options.outputSchema } : {}),
      });
      turnId = (result.turn as { id: string }).id;
      this.interrupting.set(tid + '#' + turnId, () => {
        if (draining) return;
        draining = true;
        deadline = setTimeout(() => fail(new Error('中断后 15 秒仍未收到本轮结束确认')), 15000);
        deadline.unref();
      });
      options.onTurn(turnId);
      return await completed;
    } finally {
      clearTimeout(deadline);
      this.interrupting.delete(tid + '#' + turnId);
      this.listeners.delete(listener);
      this.handlers.delete(tid);
    }
  }
  async steer(threadId: string, turnId: string, text: string) {
    await this.request(
      'turn/steer',
      { threadId, expectedTurnId: turnId, input: [{ type: 'text', text }] },
      10000,
    );
  }
  async interrupt(threadId: string, turnId: string) {
    this.interrupting.get(threadId + '#' + turnId)?.();
    await this.request('turn/interrupt', { threadId, turnId });
  }
  async terminateBackgroundProcess(threadId: string, processId: string) {
    const result = await this.request(
      'thread/backgroundTerminals/terminate',
      { threadId, processId },
      5000,
    );
    return result.terminated === true;
  }
  async backgroundProcesses(threadId: string) {
    const entries: unknown[] = [];
    let cursor: string | null = null;
    do {
      const res = await this.request(
        'thread/backgroundTerminals/list',
        {
          threadId,
          ...(cursor ? { cursor } : {}),
        },
        5000,
      );
      entries.push(...(res.data as unknown[]));
      cursor = res.nextCursor as string | null;
    } while (cursor);
    return entries;
  }
}
