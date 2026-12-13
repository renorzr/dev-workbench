import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Activity,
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
function ExpandableExecutionText({ text, output = false }: { text: string; output?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [collapsible, setCollapsible] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const contentId = useId();
  useEffect(() => {
    const element = container.current?.querySelector<HTMLElement>('code, pre');
    if (!element) return;
    const measure = () => {
      const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
      setCollapsible(element.scrollHeight > lineHeight * 2 + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text]);
  const Content = output ? 'pre' : 'code';
  return (
    <div
      ref={container}
      className={output ? 'execution-command-output' : 'execution-command-block'}
    >
      <Content
        id={contentId}
        className={`${output ? 'execution-output' : 'execution-command'}${expanded ? '' : ' execution-text-clamped'}`}
      >
        {text}
      </Content>
      {collapsible && (
        <button
          type="button"
          className="execution-text-toggle"
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起' : '展开'}
          {output ? '输出' : '命令'}
        </button>
      )}
    </div>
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
      {a.kind === 'command' && <ExpandableExecutionText text={a.title} />}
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
        ) : a.kind === 'command' ? (
          <ExpandableExecutionText text={a.output} output />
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
                <section
                  className="execution-command-card"
                  aria-label="连续命令"
                  tabIndex={0}
                  key={group.id}
                >
                  {group.items.map((activity) => (
                    <ActivityEntry key={activity.id} activity={activity} />
                  ))}
                </section>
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
