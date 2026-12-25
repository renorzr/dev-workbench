import type { ExecutionLogEvent } from './index.js';

export interface ExecutionActivity {
  id: string;
  kind: 'command' | 'files' | 'tool' | 'message' | 'answer' | 'error';
  title: string;
  output: string;
  status: string;
  createdAt: number;
  cwd?: string;
  exitCode?: number;
  durationMs?: number;
  input?: string;
  files?: { path: string; kind: string; diff: string }[];
}
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const string = (value: unknown) => (typeof value === 'string' ? value : '');
function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value))
    return value
      .map((v) => string(record(v).text))
      .filter(Boolean)
      .join('\n');
  return '';
}
function errorText(value: unknown): string {
  return string(value) || string(record(value).message);
}
export const runIsActive = (status: string) =>
  ['STARTING', 'RUNNING', 'WAITING_USER', 'INTERRUPTING', 'DEPLOYING'].includes(status);
export function readableRunOutput(text: string): string | null {
  try {
    const value = JSON.parse(text);
    if (typeof value?.summary === 'string') return value.summary;
  } catch {}
  if (/^\s*\{\s*"(?:summary|outcome|steps|tests)"/.test(text)) return null;
  return text;
}
function structuredReply(text: string) {
  try {
    const value = JSON.parse(text);
    return (
      value &&
      typeof value === 'object' &&
      ('outcome' in value || ('steps' in value && 'summary' in value))
    );
  } catch {
    return false;
  }
}
export function executionActivities(
  events: ExecutionLogEvent[],
  runStatus: string,
): ExecutionActivity[] {
  const activities = new Map<string, ExecutionActivity>();
  const ensure = (
    id: string,
    kind: ExecutionActivity['kind'],
    title: string,
    createdAt: number,
  ) => {
    let activity = activities.get(id);
    if (!activity) {
      activity = { id, kind, title, output: '', status: 'RUNNING', createdAt };
      activities.set(id, activity);
    }
    return activity;
  };
  for (const event of events) {
    const p = event.payload;
    const item = record(p.item);
    const key = activityKey(event);
    if (event.type === 'workbench/assistantEvidence') {
      const a = ensure(event.id, 'tool', 'Assistant 核对来源对话', event.createdAt);
      a.output = string(p.quote);
      a.status = 'COMPLETED';
    } else if (event.type === 'workbench/userAnswer') {
      const a = ensure(event.id, 'answer', '用户答复', event.createdAt);
      a.output = `**问题**\n\n${string(p.question)}\n\n**答复**\n\n${string(p.answer)}`;
      a.status = 'COMPLETED';
    } else if (event.type === 'item/started' || event.type === 'item/completed') {
      const done = event.type === 'item/completed';
      if (item.type === 'commandExecution') {
        const a = ensure(key, 'command', '执行命令', event.createdAt);
        a.title = string(item.command) || a.title;
        a.cwd = string(item.cwd) || a.cwd;
        if (typeof item.aggregatedOutput === 'string' && (done || item.aggregatedOutput))
          a.output = item.aggregatedOutput;
        if (typeof item.exitCode === 'number') a.exitCode = item.exitCode;
        if (typeof item.durationMs === 'number') a.durationMs = item.durationMs;
        a.status =
          (a.exitCode !== undefined && a.exitCode !== 0) ||
          item.status === 'failed' ||
          item.status === 'declined'
            ? 'FAILED'
            : done
              ? 'COMPLETED'
              : 'RUNNING';
      } else if (item.type === 'fileChange') {
        const a = ensure(key, 'files', '文件修改', event.createdAt);
        a.files = Array.isArray(item.changes)
          ? item.changes.map((change) => {
              const c = record(change);
              const k = typeof c.kind === 'string' ? c.kind : string(record(c.kind).type);
              return { path: string(c.path), kind: k, diff: string(c.diff) };
            })
          : [];
        a.output = a.files
          .map((c) => `${c.kind ? `[${c.kind}] ` : ''}${c.path}${c.diff ? `\n${c.diff}` : ''}`)
          .join('\n\n');
        a.status =
          item.status === 'failed' || item.status === 'declined'
            ? 'FAILED'
            : done
              ? 'COMPLETED'
              : 'RUNNING';
      } else if (
        item.type === 'mcpToolCall' ||
        item.type === 'dynamicToolCall' ||
        item.type === 'webSearch'
      ) {
        const a = ensure(
          key,
          'tool',
          [string(item.server), string(item.tool)].filter(Boolean).join(' / ') ||
            (item.type === 'webSearch' ? '搜索网页' : '调用工具'),
          event.createdAt,
        );
        a.output =
          contentText(item.contentItems) ||
          contentText(record(item.result).content) ||
          errorText(item.error) ||
          string(item.query);
        a.status =
          item.success === false || item.status === 'failed' || item.error
            ? 'FAILED'
            : done
              ? 'COMPLETED'
              : 'RUNNING';
      } else if (item.type === 'agentMessage' && done) {
        const text = string(item.text);
        if (structuredReply(text)) {
          activities.delete(key);
          continue;
        }
        const a = ensure(key, 'message', 'Agent 回复', event.createdAt);
        a.output = text;
        a.status = 'COMPLETED';
      }
    } else if (event.type === 'item/commandExecution/outputDelta') {
      ensure(key, 'command', '执行命令', event.createdAt).output += string(p.delta);
    } else if (event.type === 'item/commandExecution/terminalInteraction') {
      const a = ensure(key, 'command', '执行命令', event.createdAt);
      a.input = (a.input ?? '') + string(p.stdin);
    } else if (event.type === 'item/agentMessage/delta') {
      ensure(key, 'message', 'Agent 回复', event.createdAt).output += string(p.delta);
    } else if (event.type === 'error' || event.type === 'turn/completed') {
      const error = errorText(p.error) || errorText(record(p.turn).error);
      if (error) {
        const a = ensure(event.id, 'error', '执行异常', event.createdAt);
        a.output = error;
        a.status = 'FAILED';
      }
    }
  }
  return [...activities.values()]
    .filter(
      (a) =>
        a.kind !== 'message' ||
        (a.output && !structuredReply(a.output) && readableRunOutput(a.output) !== null),
    )
    .map((a) => {
      if (a.status === 'RUNNING' && !runIsActive(runStatus))
        return {
          ...a,
          status:
            runStatus === 'INTERRUPTED' || runStatus === 'CANCELLED' ? 'INTERRUPTED' : 'INCOMPLETE',
        };
      return a;
    });
}

function activityKey(event: ExecutionLogEvent) {
  if (!event.type.startsWith('item/')) return event.id;
  const p = event.payload;
  return `${string(p.turnId)}:${string(record(p.item).id) || string(p.itemId) || event.id}`;
}

export const recentActivityCount = 8;
export const maxLogEvents = 500;

// Keep contiguous event ranges so loading older pages can reconstruct split items.
export function recentLogOffset(events: ExecutionLogEvent[]) {
  const start = Math.max(0, events.length - maxLogEvents);
  const tail = events.slice(start);
  const items = executionActivities(tail, 'RUNNING');
  if (items.length <= recentActivityCount) return start;
  const first = items[items.length - recentActivityCount].id;
  return start + tail.findIndex((event) => activityKey(event) === first);
}
