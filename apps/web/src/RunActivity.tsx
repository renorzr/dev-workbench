import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ChevronDown,
  ChevronRight,
  FileCode2,
  MessageSquare,
  RefreshCw,
  Terminal,
  Wrench,
  CircleAlert,
  UserRound,
} from 'lucide-react';
import { RenderMarkdown } from './MarkdownContent';
import type { ExecutionLogEvent, ExecutionLogPage, Run } from '@workbench/shared';
import { api } from './api';
import { formatTime } from './time';
import { executionActivities, runIsActive, type ExecutionActivity } from './execution-log';
const statusLabels: Record<string, string> = {
  RUNNING: '执行中',
  COMPLETED: '已结束',
  FAILED: '失败',
  INTERRUPTED: '已中断',
  INCOMPLETE: '未记录完成',
};
const icons = {
  command: Terminal,
  files: FileCode2,
  tool: Wrench,
  message: MessageSquare,
  answer: UserRound,
  error: CircleAlert,
};
function DiffLines({ text, kind }: { text: string; kind?: string }) {
  const lines = text.split('\n');
  return (
    <>
      {lines.map((line, index) => (
        <span
          key={index}
          className={
            kind === 'add' ||
            (kind !== 'delete' && line.startsWith('+') && !line.startsWith('+++ '))
              ? 'execution-diff-addition'
              : kind === 'delete' || (line.startsWith('-') && !line.startsWith('--- '))
                ? 'execution-diff-deletion'
                : line.startsWith('@@')
                  ? 'execution-diff-hunk'
                  : undefined
          }
        >
          {line}
          {index < lines.length - 1 ? '\n' : ''}
        </span>
      ))}
    </>
  );
}
function FileChangeOutput({ activity }: { activity: ExecutionActivity }) {
  const files = activity.files ?? [];
  return (
    <pre className="execution-output execution-diff">
      {files.length ? (
        files.map((file, index) => (
          <Fragment key={index}>
            <span>
              {file.kind ? `[${file.kind}] ` : ''}
              {file.path}
              {file.diff ? '\n' : ''}
            </span>
            <DiffLines text={file.diff} kind={file.kind} />
            {index < files.length - 1 ? '\n\n' : ''}
          </Fragment>
        ))
      ) : (
        <DiffLines text={activity.output} />
      )}
    </pre>
  );
}
function CommandCard({ items }: { items: ExecutionActivity[] }) {
  const [expanded, setExpanded] = useState(false);
  const historyId = useId();
  const liveOutput = useRef<HTMLDivElement>(null);
  const running = items.filter((item) => item.status === 'RUNNING');
  const completed = items.filter((item) => item.status !== 'RUNNING');
  useEffect(() => {
    const element = liveOutput.current;
    if (!element) return;
    const followOutput = () => {
      element.scrollTop = element.scrollHeight;
    };
    followOutput();
    const observer = new ResizeObserver(followOutput);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    return () => observer.disconnect();
  }, [items]);
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <section className="execution-command-card" aria-label="连续命令">
      <button
        type="button"
        className="execution-command-summary"
        aria-expanded={expanded}
        aria-controls={historyId}
        onClick={() => setExpanded((value) => !value)}
      >
        <Terminal size={15} />
        <span>已执行{items.length}条命令</span>
        <Chevron size={15} />
      </button>
      <div id={historyId} className="execution-command-history" hidden={!expanded}>
        {expanded &&
          completed.map((activity) => <ActivityEntry key={activity.id} activity={activity} />)}
      </div>
      {running.length > 0 && (
        <div
          ref={liveOutput}
          className="execution-command-live"
          role="region"
          aria-label="正在执行的命令与输出"
          tabIndex={0}
        >
          {running.map((activity) => (
            <ActivityEntry key={activity.id} activity={activity} />
          ))}
        </div>
      )}
    </section>
  );
}
function ActivityEntry({ activity: a }: { activity: ExecutionActivity }) {
  const Icon = icons[a.kind];
  return (
    <article className={`execution-activity execution-${a.kind}`}>
      <header>
        <Icon size={15} />
        <span className="execution-kind">
          {a.kind === 'command' ? '命令' : a.kind === 'tool' ? '工具' : a.title}
        </span>
        <span className={`execution-status execution-status-${a.status.toLowerCase()}`}>
          {statusLabels[a.status] ?? a.status}
        </span>
        <time>{formatTime(a.createdAt)}</time>
      </header>
      {a.kind === 'command' && <code className="execution-command">{a.title}</code>}
      {a.kind === 'tool' && a.title !== '调用工具' && (
        <code className="execution-command">{a.title}</code>
      )}
      {(a.cwd || a.exitCode !== undefined || a.durationMs !== undefined) && (
        <div className="execution-command-meta">
          {a.cwd && (
            <span>
              目录 <code>{a.cwd}</code>
            </span>
          )}
          {a.exitCode !== undefined && <span>退出码 {a.exitCode}</span>}
          {a.durationMs !== undefined && <span>{(a.durationMs / 1000).toFixed(1)} 秒</span>}
        </div>
      )}
      {a.output &&
        (a.kind === 'message' || a.kind === 'answer' ? (
          <RenderMarkdown text={a.output} className="execution-message" />
        ) : a.kind === 'files' ? (
          <FileChangeOutput activity={a} />
        ) : (
          <pre className="execution-output">{a.output}</pre>
        ))}
      {a.input && (
        <details className="execution-input">
          <summary>终端输入</summary>
          <pre>{a.input}</pre>
        </details>
      )}
    </article>
  );
}
export function RunActivity({ run, initiallyOpen = false }: { run: Run; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [rawOpen, setRawOpen] = useState(false);
  const [events, setEvents] = useState<ExecutionLogEvent[]>([]);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [retry, setRetry] = useState(0);
  const cursor = useRef(0);
  const active = runIsActive(run.status);
  useEffect(() => {
    if (!open) return;
    let disposed = false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      setLoading(true);
      try {
        const page = await api<ExecutionLogPage>(
          `/api/runs/${run.id}/logs?after=${cursor.current}&limit=200`,
          'GET',
          undefined,
          { signal: controller.signal },
        );
        if (disposed) return;
        cursor.current = page.nextCursor;
        if (page.events.length) setEvents((previous) => [...previous, ...page.events]);
        setLoaded(true);
        setError('');
        setUpdatedAt(Date.now());
        if (page.hasMore || active) timer = setTimeout(() => void load(), page.hasMore ? 0 : 1500);
      } catch (error) {
        if (!disposed) {
          setError(error instanceof Error ? error.message : '日志加载失败');
          timer = setTimeout(() => void load(), 3000);
        }
      } finally {
        if (!disposed) setLoading(false);
      }
    };
    void load();
    return () => {
      disposed = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [run.id, run.status, open, active, retry]);
  const activities = useMemo(() => executionActivities(events, run.status), [events, run.status]);
  const groups = useMemo(() => {
    const result: { id: string; commands: boolean; items: ExecutionActivity[] }[] = [];
    for (const activity of activities) {
      const previous = result.at(-1);
      if (activity.kind === 'command' && previous?.commands) previous.items.push(activity);
      else
        result.push({ id: activity.id, commands: activity.kind === 'command', items: [activity] });
    }
    return result;
  }, [activities]);
  return (
    <details
      className="execution-details"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        <Activity size={15} />
        执行过程{active && <span className="execution-live">持续更新</span>}
        <span>{activities.length} 项</span>
      </summary>
      {open && (
        <div className="execution-log">
          <div className="execution-log-toolbar">
            <span>
              {active ? '每 1.5 秒获取新日志' : '已保存的执行日志'}
              {updatedAt && ` · 更新于 ${formatTime(updatedAt)}`}
            </span>
            <button
              type="button"
              aria-label="刷新执行日志"
              disabled={loading}
              onClick={() => setRetry((x) => x + 1)}
            >
              <RefreshCw size={13} />
              刷新
            </button>
          </div>
          {error && (
            <div className="execution-log-error" role="alert">
              日志加载失败：{error}。保留已加载内容，正在自动重试。
            </div>
          )}
          {!activities.length && (
            <p className="execution-log-empty">
              {!loaded
                ? '正在加载执行日志…'
                : active
                  ? '等待命令或工具输出，日志将自动显示。'
                  : '此 Run 没有记录可展示的命令或工具输出。'}
            </p>
          )}
          <div className="execution-activities">
            {groups.map((group) =>
              group.commands ? (
                <CommandCard key={group.id} items={group.items} />
              ) : (
                <ActivityEntry key={group.id} activity={group.items[0]} />
              ),
            )}
          </div>
          <details
            className="execution-raw"
            open={rawOpen}
            onToggle={(event) => setRawOpen(event.currentTarget.open)}
          >
            <summary>原始事件（{events.length} 条）</summary>
            {rawOpen && <pre className="log-code">{JSON.stringify(events, null, 2)}</pre>}
          </details>
        </div>
      )}
    </details>
  );
}
