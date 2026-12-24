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
import { api, schedulePoll } from './api';
import { formatTime } from './time';
import {
  executionActivities,
  recentLogOffset,
  maxLogEvents,
  runIsActive,
  type ExecutionActivity,
} from './execution-log';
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
  const paged = run.role === 'DEVELOPER';
  const expandedHistory = useRef(false);
  const [history, setHistory] = useState({
    events: [] as ExecutionLogEvent[],
    hasOlder: false,
  });
  const { events, hasOlder } = history;
  const [olderError, setOlderError] = useState('');
  const [olderBefore, setOlderBefore] = useState<number | null>(null);
  useEffect(() => {
    if (olderBefore === null) return;
    const controller = new AbortController();
    const signal = controller.signal;
    setOlderError('');
    void api<ExecutionLogPage>(
      `/api/runs/${run.id}/logs?before=${olderBefore}&limit=${maxLogEvents}`,
      'GET',
      undefined,
      { signal },
    )
      .then((page) => {
        if (!signal.aborted)
          setHistory((current) => ({
            events: [...page.events, ...current.events],
            hasOlder: page.hasMore,
          }));
      })
      .catch((error) => {
        if (!signal.aborted) setOlderError(error instanceof Error ? error.message : '加载失败');
      })
      .finally(() => {
        if (!signal.aborted) setOlderBefore(null);
      });
    return () => controller.abort();
  }, [olderBefore, run.id]);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [retry, setRetry] = useState(0);
  const cursor = useRef<number | null>(null);
  const active = runIsActive(run.status);
  useEffect(() => {
    if (!open) return;
    let disposed = false;
    const controller = new AbortController();
    let jumpToLatest = false;
    const load = async () => {
      setLoading(true);
      try {
        const latest =
          paged && (cursor.current === null || (jumpToLatest && !expandedHistory.current));
        const query = latest
          ? `before=latest&limit=${maxLogEvents}`
          : `after=${cursor.current ?? 0}&limit=200`;
        const page = await api<ExecutionLogPage>(
          `/api/runs/${run.id}/logs?${query}`,
          'GET',
          undefined,
          { signal: controller.signal },
        );
        if (disposed) return;
        // A suspended tab may have missed thousands of events. Jump to the tail
        // unless the user has explicitly requested a continuous history.
        const rolling = paged && !expandedHistory.current;
        if (rolling && !latest && page.hasMore) {
          jumpToLatest = true;
          schedulePoll(controller.signal, 0, load);
          return;
        }
        if (jumpToLatest && latest && !rolling) {
          jumpToLatest = false;
          schedulePoll(controller.signal, 0, load);
          return;
        }
        jumpToLatest = false;
        cursor.current = page.nextCursor;
        if (latest) {
          setHistory({ events: page.events, hasOlder: page.hasMore });
        } else if (page.events.length) {
          setHistory((current) => {
            const combined = [...current.events, ...page.events];
            const offset = rolling ? recentLogOffset(combined) : 0;
            return {
              ...current,
              events: offset ? combined.slice(offset) : combined,
              hasOlder: current.hasOlder || offset > 0,
            };
          });
        }
        setLoaded(true);
        setError('');
        setUpdatedAt(Date.now());
        const catchUp = !latest && page.hasMore;
        if (catchUp || active) schedulePoll(controller.signal, catchUp ? 0 : 1500, load);
      } catch (error) {
        if (!disposed) {
          setError(error instanceof Error ? error.message : '日志加载失败');
          schedulePoll(controller.signal, 3000, load);
        }
      } finally {
        if (!disposed) setLoading(false);
      }
    };
    void load();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [run.id, run.status, open, active, retry, paged]);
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
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
        if (!e.currentTarget.open && paged) {
          cursor.current = null;
          expandedHistory.current = false;
          setOlderBefore(null);
          setOlderError('');
          setHistory({ events: [], hasOlder: false });
          setLoaded(false);
        }
      }}
    >
      <summary>
        <Activity size={15} />
        执行过程{active && <span className="execution-live">持续更新</span>}
        <span>
          {hasOlder && '已加载 '}
          {activities.length} 项
        </span>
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
          {hasOlder && (
            <button
              type="button"
              className="button execution-older"
              disabled={olderBefore !== null}
              onClick={() => {
                expandedHistory.current = true;
                setOlderBefore(events[0].sequence);
              }}
            >
              {olderBefore !== null ? '正在加载…' : '加载更早的执行过程'}
            </button>
          )}
          {olderError && (
            <div className="execution-log-error" role="alert">
              无法加载更早的记录：{olderError}。请重试。
            </div>
          )}
          {!activities.length && (
            <p className="execution-log-empty">
              {!loaded
                ? '正在加载执行日志…'
                : hasOlder
                  ? '当前片段没有可展示的内容，可加载更早的执行过程。'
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
            <summary>
              原始事件（{hasOlder && '已加载 '}
              {events.length} 条）
            </summary>
            {rawOpen && <pre className="log-code">{JSON.stringify(events, null, 2)}</pre>}
          </details>
        </div>
      )}
    </details>
  );
}
