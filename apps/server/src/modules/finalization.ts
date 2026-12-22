import { ticketReportError } from './execution-policy.js';
import { temporaryLaunch } from './temporary-command';
import { and, eq } from 'drizzle-orm';
import { executionEvents, type Db } from '@workbench/database';
import { executionReportSchema, type Run, type CleanupRecord } from '@workbench/shared';
import type { Runtime } from '@workbench/runtime-adapter';
import { setTimeout as delay } from 'node:timers/promises';
import { isAbsolute, relative } from 'node:path';

export const legacyError = '任务仍有后台进程，保留工作区锁；请停止 Runtime 后核验恢复';
export class CleanupBlocked extends Error {}

// A rejected replay never started an Agent. Offer one evidence review instead
// of replaying the same invalid report or restarting development.
export function rejectedReplay(run: Run) {
  return (
    !!run.ticketId &&
    run.status === 'FAILED' &&
    !run.threadId &&
    !run.turnId &&
    !run.resumeContext?.runtimeInstanceId &&
    !run.resumeContext?.cleanup &&
    typeof run.resumeContext?.finalizedFrom === 'string' &&
    run.report?.outcome === 'FAILED' &&
    run.report.summary === ticketReportError
  );
}
// Older versions stopped after the read-only report reconstruction. These
// runs had a real runtime: keep the normal process and snapshot checks.
export function rejectedRepair(run: Run) {
  return (
    !!run.ticketId &&
    run.role === 'DEVELOPER' &&
    run.status === 'FAILED' &&
    run.resumeContext?.reportOnly === true &&
    !!run.resumeContext.snapshot &&
    !run.resumeContext.cleanup &&
    run.report?.summary === ticketReportError &&
    run.report.outcome === 'FAILED' &&
    !!executionReportSchema.safeParse(run.report).data?.tests.some((t) => t.result === 'FAILED')
  );
}
export function completedReport(run: Run) {
  if (!(
    rejectedReplay(run) ||
    rejectedRepair(run) ||
    run.resumeContext?.finalizePending ||
    (run.status === 'FAILED' && run.error === legacyError)
  ))
    return;
  try {
    const report = executionReportSchema.parse(
      JSON.parse(run.output.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')),
    );
    if (report.outcome === 'COMPLETED') return report;
  } catch {
    /* A partial turn cannot stand in for a completed report. */
  }
}

type Terminal = { itemId: string; processId: string; command: string; cwd: string; osPid?: number };
function terminal(value: unknown): Terminal | undefined {
  const v = value as Terminal;
  if (
    v &&
    typeof v.itemId === 'string' &&
    typeof v.processId === 'string' &&
    typeof v.command === 'string' &&
    typeof v.cwd === 'string'
  )
    return v;
}
function script(command: string) {
  return command
    .replace(/^\s*(?:\/\S+\/)?(?:bash|sh|zsh) -l?c ['"]?/, '')
    .replace(/^WORKBENCH_TEMPORARY=1\s+/, '');
}
// Never store shell arguments, environment assignments, URLs or inline scripts in diagnostics.
function label(command: string) {
  const match =
    /^(?:\/[^\s]+\/)?(node|python3?|bash|sh|sleep|pnpm|npm|chromium|ffmpeg|vite)\b(?:\s+((?:qa|ops|scripts)\/[\w./-]{1,96}\.(?:m?js|py|sh|ts)|qa\/[a-z-]{1,32}|\d{1,6}))?(?=\s|['"]|$)/.exec(
      script(command),
    );
  return match ? [match[1], match[2], '…'].filter(Boolean).join(' ') : '命令已隐藏';
}
export async function settleTerminals(
  db: Db,
  run: Run,
  root: string,
  runtime: Runtime,
  threadId: string,
  initial: unknown[],
  save: (record: CleanupRecord) => void,
  waitMs = 10000,
) {
  const starts = new Map<string, { pid: string; cwd: string; at: number }>();
  for (const event of db
    .select()
    .from(executionEvents)
    .where(and(eq(executionEvents.runId, run.id), eq(executionEvents.type, 'item/started')))
    .all()) {
    const item = event.payload.item as { id: string; type: string; processId: string; cwd: string };
    if (
      item?.type === 'commandExecution' &&
      event.payload.threadId === threadId &&
      event.payload.turnId === run.turnId
    )
      starts.set(item.id, { pid: item.processId, cwd: item.cwd, at: event.createdAt });
  }
  const rows = new Map<string, CleanupRecord['processes'][number]>();
  const requested = new Set<string>();
  const launches = new Map<string, string | undefined>();
  function update(entries: unknown[], final = false) {
    const live = new Set<string>();
    const eligible: Terminal[] = [];
    for (const [i, value] of entries.entries()) {
      const t = terminal(value);
      const key = t ? JSON.stringify([t.itemId, t.processId]) : 'unknown' + i;
      live.add(key);
      const start = t && starts.get(t.itemId);
      const sub = t && isAbsolute(t.cwd) ? relative(root, t.cwd) : '..';
      const owned =
        t &&
        start &&
        start.pid === t.processId &&
        start.cwd === t.cwd &&
        !sub.startsWith('..') &&
        !isAbsolute(sub);
      if (owned && !launches.has(t.command)) launches.set(t.command, temporaryLaunch(t.command));
      const temporary = owned && launches.get(t.command);
      if (temporary) eligible.push(t);
      rows.set(key, {
        command: t ? label(temporary || t.command) : '命令不可用',
        pid: Number.isSafeInteger(t?.osPid) ? t!.osPid! : null,
        durationMs: owned ? Math.max(0, Date.now() - start.at) : null,
        result: !temporary ? 'PROTECTED' : final ? 'UNCONFIRMED' : 'WAITING',
      });
    }
    for (const [key, row] of rows)
      if (!live.has(key)) row.result = requested.has(key) ? 'TERMINATED' : 'EXITED';
    return eligible;
  }
  function persist(state: CleanupRecord['state']) {
    save({ state, checkedAt: Date.now(), processes: [...rows.values()] });
  }
  let pending = initial;
  update(initial);
  persist('WAITING');
  try {
    const until = Date.now() + (initial.some(terminal) ? waitMs : 0);
    while (pending.length && Date.now() < until) {
      await delay(Math.min(500, until - Date.now()));
      pending = await runtime.backgroundProcesses(threadId);
      update(pending);
    }
    for (const t of update(pending)) {
      if (await runtime.terminateBackgroundProcess?.(threadId, t.processId))
        requested.add(JSON.stringify([t.itemId, t.processId]));
    }
    if (pending.length) {
      pending = await runtime.backgroundProcesses(threadId);
      if (pending.length && requested.size) {
        await delay(300);
        pending = await runtime.backgroundProcesses(threadId);
      }
    }
    update(pending, true);
    if (!pending.length) {
      persist('CLEARED');
      return;
    }
  } catch {
    update(pending, true);
  }
  persist('BLOCKED');
  throw new CleanupBlocked('后台进程尚未确认退出，已保留工作区和执行记录');
}
