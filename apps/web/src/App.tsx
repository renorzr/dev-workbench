import { Paged, usePagedRows, usePagination } from './Pagination';
import Studio, { TicketStudio } from './Studio';
import { Inbox, Wrench, Library } from 'lucide-react';
import { JobProgress } from './JobProgress';
import type { CleanupRecord } from '@workbench/shared';
import { isReleaseRepair } from '@workbench/shared/release';
import { ActionNumber, TicketNumber, TicketNumberCopy, ticketNumber } from './TicketNumber';
import { BatchPanel } from './BatchPanel';
import { RegressionScope } from './RegressionScope';
import {
  lazy,
  Suspense,
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  type ReactNode,
  type FormEvent,
} from 'react';
import {
  Activity,
  ArrowUp,
  Box,
  Braces,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleHelp,
  Clock3,
  Code2,
  Command,
  Database,
  FileCode2,
  FolderGit2,
  GitBranch,
  GitCompareArrows,
  Layers3,
  LayoutDashboard,
  ListOrdered,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings2,
  ShieldCheck,
  Square,
  Terminal,
  Ticket as TicketIcon,
  Workflow,
  X,
  Zap,
  BookOpen,
} from 'lucide-react';
import { RenderMarkdown } from './MarkdownContent';
import { AttachmentPicker, useAttachmentPaste } from './AttachmentPicker';
import { TicketBatchCard } from './TicketBatchCard';
import { TicketDependencies } from './TicketDependencies';
import { TicketAcceptance } from './TicketAcceptance';
import { ProjectMainlinePanel } from './ProjectMainlinePanel';
import { RunContext } from './RunContext';
import {
  TestCoverageReport,
  scopeLabels,
  scopeDescriptions,
  regressionScopeLabels,
} from './TestCoverage';
import type {
  Project,
  Snapshot,
  Message,
  Ticket,
  TicketDiscussionEntry,
  WorkbenchEvent,
  Plan,
  Run,
  Action,
  Job,
  RuntimeConfig,
  TestScope,
} from '@workbench/shared';
import { api, ApiError, schedulePoll, ticketPollDelay } from './api';
import { browserTimeZone, formatDate, formatTime, formatDateTime } from './time';
import { RunActivity } from './RunActivity';
import { DeploymentPanel } from './DeploymentPanel';
import { runIsActive } from './execution-log';
import { ProjectStatus } from './ProjectStatus';
import { useDeploymentReview, DeploymentStateBadge } from './DeploymentReview';
import type { DeploymentReview } from '@workbench/shared';
const Repository = lazy(() => import('./Repository'));
type View =
  | 'collaboration'
  | 'tools'
  | 'assets'
  | 'code'
  | 'assistant'
  | 'tickets'
  | 'actions'
  | 'queue'
  | 'agents'
  | 'knowledge'
  | 'settings';
const nav: { id: View; label: string; icon: typeof MessageSquare }[] = [
  { id: 'assistant', label: 'Assistant', icon: MessageSquare },
  { id: 'tickets', label: 'Tickets', icon: TicketIcon },
  { id: 'actions', label: 'Actions', icon: Zap },
  { id: 'collaboration', label: '待我处理', icon: Inbox },
  { id: 'tools', label: '工具库', icon: Wrench },
  { id: 'assets', label: '资产库', icon: Library },
  { id: 'code', label: '代码', icon: FolderGit2 },
  { id: 'queue', label: '执行队列', icon: ListOrdered },
  { id: 'agents', label: 'Agents & Runtime', icon: Workflow },
  { id: 'knowledge', label: '项目知识', icon: BookOpen },
];
const labels: Record<string, string> = {
  CREATED: '已创建',
  ANALYZING: '分析中',
  NEEDS_INFO: '待补充',
  PLAN_READY: '方案就绪',
  AWAITING_APPROVAL: '待授权',
  CHANGES_REQUESTED: '方案修改中',
  APPROVED: '已批准',
  QUEUED: '已排队',
  IN_PROGRESS: '开发中',
  BLOCKED: '需要处理',
  REVIEW: '待验收',
  DONE: '已完成',
  FAILED: '失败',
  CANCELLED: '已取消',
  PENDING: '排队中',
  CLAIMED: '准备中',
  RUNNING: '运行中',
  INTERRUPTING: '中断中',
  PAUSED: '已暂停',
  COMPLETED: '已完成',
  STARTING: '启动中',
  RECOVERING: '自动恢复中',
  STOPPED: '已停止',
  ERROR: '异常',
  IDLE: '空闲',
  WAITING_USER: '等待答复',
  INTERRUPTED: '已中断',
  CONTINUED: '已转入诊断',
  DEPLOYING: '部署中',
  PASSED: '通过',
  NOT_RUN: '未运行',
};
const short = (id: string) => id.slice(0, 8).toUpperCase();
const time = (value: number) => formatTime(value, false);
const terminal = (s: string) => ['DONE', 'COMPLETED', 'CANCELLED'].includes(s);
function Badge({ status }: { status: string }) {
  const tone = ['RUNNING', 'IN_PROGRESS', 'ANALYZING', 'STARTING', 'CLAIMED'].includes(status)
    ? 'blue'
    : ['BLOCKED', 'AWAITING_APPROVAL', 'REVIEW', 'NEEDS_INFO', 'NOT_RUN'].includes(status)
      ? 'amber'
      : ['FAILED', 'ERROR'].includes(status)
        ? 'red'
        : ['DONE', 'COMPLETED', 'ACTIVE', 'PASSED'].includes(status)
          ? 'green'
          : '';
  return (
    <span className={`badge ${tone}`}>
      <span />
      {labels[status] ?? status}
    </span>
  );
}
function Empty({
  icon: Icon = Layers3,
  title,
  children,
}: {
  icon?: typeof Layers3;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty">
      <div className="empty-icon">
        <Icon size={25} />
      </div>
      <h3>{title}</h3>
      <p>{children}</p>
    </div>
  );
}
function Modal({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, [close]);
  return (
    <div className="modal-backdrop" onClick={close}>
      <section
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <header>
          <h2>{title}</h2>
          <button className="icon-button" onClick={close} aria-label="关闭">
            <X size={20} />
          </button>
        </header>
        {children}
      </section>
    </div>
  );
}
type Execute = (operation: () => Promise<unknown>, message?: string) => Promise<void>;

export default function App() {
  const [path, setPath] = useState(location.pathname),
    [projects, setProjects] = useState<Project[]>([]),
    [snapshot, setSnapshot] = useState<Snapshot | null>(null),
    [loading, setLoading] = useState(true),
    [connected, setConnected] = useState(false),
    [auth, setAuth] = useState(false),
    [token, setToken] = useState(''),
    [toast, setToast] = useState(''),
    [error, setError] = useState(''),
    [modal, setModal] = useState<'project' | 'ticket' | 'action' | null>(null),
    [busy, setBusy] = useState(false);
  const parts = path.split('/').filter(Boolean),
    projectId = parts[0] === 'projects' ? parts[1] : undefined,
    view = (parts[2] ?? 'assistant') as View,
    detailId = parts[3];
  const ticketView = view === 'tickets';
  const project = projects.find((p) => p.id === projectId);
  const navigate = useCallback((next: string) => {
    history.pushState({}, '', next);
    setPath(next);
    setError('');
  }, []);
  useEffect(() => {
    const fn = () => setPath(location.pathname);
    window.addEventListener('popstate', fn);
    return () => window.removeEventListener('popstate', fn);
  }, []);
  const reloading = useRef<{
    projectId: string | undefined;
    controller: AbortController;
    promise: Promise<void>;
  } | null>(null);
  const selectedProject = useRef(projectId);
  selectedProject.current = projectId;
  const currentTicketView = useRef(ticketView);
  currentTicketView.current = ticketView;
  const reload = useCallback(() => {
    if (selectedProject.current !== projectId || currentTicketView.current !== ticketView)
      return Promise.resolve();
    if (
      reloading.current &&
      !reloading.current.controller.signal.aborted &&
      reloading.current.projectId === projectId
    )
      return reloading.current.promise;
    reloading.current?.controller.abort();
    const entry = { projectId, controller: new AbortController(), promise: Promise.resolve() };
    reloading.current = entry;
    entry.promise = (async () => {
      try {
        const ps = await api<Project[]>('/api/projects', 'GET', undefined, {
          signal: entry.controller.signal,
        });
        const next = projectId
          ? await api<Snapshot>(
              `/api/projects/${projectId}/snapshot${ticketView ? '?view=tickets' : ''}`,
              'GET',
              undefined,
              {
                signal: entry.controller.signal,
              },
            )
          : null;
        if (entry.controller.signal.aborted || selectedProject.current !== projectId) return;
        setProjects(ps);
        setSnapshot(next);
        setAuth(false);
      } catch (e) {
        if (entry.controller.signal.aborted) return;
        if (e instanceof ApiError && e.status === 401) setAuth(true);
        else setError(e instanceof Error ? e.message : '加载失败');
      } finally {
        if (reloading.current === entry) {
          reloading.current = null;
          setLoading(false);
        }
      }
    })();
    return entry.promise;
  }, [projectId, ticketView]);
  useEffect(() => {
    const controller = new AbortController();
    setSnapshot(null);
    const poll = async () => {
      await reload();
      schedulePoll(controller.signal, ticketView ? 15000 : 5000, poll);
    };
    void poll();
    return () => {
      controller.abort();
      if (
        reloading.current &&
        !reloading.current.controller.signal.aborted &&
        reloading.current.projectId === projectId
      )
        reloading.current.controller.abort();
    };
  }, [reload, projectId, ticketView]);
  useEffect(() => {
    let disposed = false,
      ws: WebSocket | undefined,
      reconnect: ReturnType<typeof setTimeout>,
      refresh: ReturnType<typeof setTimeout> | undefined;
    const open = () => {
      if (disposed || auth) return;
      ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
      ws.onopen = () => {
        setConnected(true);
        void reload();
      };
      ws.onmessage = (message) => {
        if (ticketView) {
          if (document.hidden) return;
          const event = JSON.parse(message.data);
          if (event.projectId && event.projectId !== projectId) return;
          // RunActivity independently follows the output stream.
          if (event.type === 'run.updated' && event.payload?.method) return;
          if (event.type === 'connected' || event.type === 'resource.cleanup_checked') return;
        }
        if (!refresh)
          refresh = setTimeout(() => {
            refresh = undefined;
            void reload();
          }, 1000);
      };
      ws.onclose = () => {
        setConnected(false);
        if (!disposed) reconnect = setTimeout(open, 2000);
      };
      ws.onerror = () => ws?.close();
    };
    open();
    return () => {
      disposed = true;
      clearTimeout(reconnect);
      if (refresh) clearTimeout(refresh);
      ws?.close();
    };
  }, [reload, auth, ticketView, projectId]);
  useEffect(() => {
    const access = new URLSearchParams(location.hash.slice(1)).get('access');
    if (access) {
      history.replaceState({}, '', location.pathname);
      void api('/api/auth', 'POST', { token: access })
        .then(reload)
        .catch(() => setAuth(true));
    }
  }, [reload]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 3500);
    return () => clearTimeout(t);
  }, [toast]);
  const execute: Execute = async (operation, message) => {
    setBusy(true);
    setError('');
    try {
      await operation();
      await reload();
      if (message) setToast(message);
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };
  const activeProjects = projects.filter((p) => p.status !== 'ARCHIVED');
  const openView = (v: View) => {
    if (projectId) navigate(`/projects/${projectId}/${v}`);
  };
  const running =
      snapshot?.jobs.filter((j) => ['RUNNING', 'CLAIMED', 'INTERRUPTING'].includes(j.status)) ?? [],
    pending = snapshot?.jobs.filter((j) => j.status === 'PENDING') ?? [],
    awaiting =
      snapshot?.tickets.filter((t) =>
        ['AWAITING_APPROVAL', 'BLOCKED', 'REVIEW'].includes(t.status),
      ) ?? [];

  if (auth)
    return (
      <div className="access-screen">
        <div className="brand">
          <div className="brand-mark">
            <Command size={22} />
          </div>
          Workbench
        </div>
        <section className="access-card">
          <ShieldCheck size={30} />
          <h1>连接你的开发工作台</h1>
          <p>输入本机访问令牌，进入工作空间。</p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void execute(async () => {
                await api('/api/auth', 'POST', { token });
                setAuth(false);
              }, '已连接工作台');
            }}
          >
            <label>
              访问令牌
              <input
                type="password"
                autoFocus
                value={token}
                onChange={(e) => setToken(e.target.value)}
                required
              />
            </label>
            <button className="button primary" disabled={busy}>
              连接工作台
            </button>
          </form>
          {error && <p className="error-text">{error}</p>}
        </section>
      </div>
    );
  return (
    <div className="shell">
      <aside className="sidebar">
        <button className="brand" onClick={() => navigate('/')}>
          <div className="brand-mark">
            <Command size={21} />
          </div>
          <span>
            Workbench<small>AI DEVELOPMENT</small>
          </span>
        </button>
        <button
          className={`nav-item dashboard-link ${!projectId ? 'selected' : ''}`}
          onClick={() => navigate('/')}
        >
          <LayoutDashboard size={18} />
          项目总览<span className="shortcut">⌘ 1</span>
        </button>
        <div className="side-label">
          WORKSPACE
          <button onClick={() => setModal('project')} aria-label="注册项目">
            <Plus size={15} />
          </button>
        </div>
        <div className="project-switch">
          <FolderGit2 size={18} />
          <select
            aria-label="选择项目"
            value={projectId ?? ''}
            onChange={(e) => e.target.value && navigate(`/projects/${e.target.value}/assistant`)}
          >
            <option value="">选择项目</option>
            {activeProjects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <ChevronDown size={14} />
        </div>
        {projectId ? (
          <nav>
            {nav.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                className={`nav-item ${view === id ? 'selected' : ''}`}
                onClick={() => openView(id)}
              >
                <Icon size={18} />
                {label}
                {id === 'collaboration' && !!snapshot?.collaborationCount && (
                  <span className="nav-count">{snapshot.collaborationCount}</span>
                )}
                {id === 'tickets' && awaiting.length > 0 && (
                  <span className="nav-count">{awaiting.length}</span>
                )}
                {id === 'queue' && pending.length > 0 && (
                  <span className="nav-count">{pending.length}</span>
                )}
              </button>
            ))}
          </nav>
        ) : (
          <div className="side-hint">
            选择一个项目，开始与
            <br />
            Project Assistant 协作。
          </div>
        )}
        {snapshot && (
          <>
            <div className="side-label recent-label">RECENT TICKETS</div>
            <div className="recent-list">
              {snapshot.tickets
                .filter((t) => t.purpose === 'DEVELOPMENT')
                .slice(0, 4)
                .map((t) => (
                  <button
                    key={t.id}
                    onClick={() => navigate(`/projects/${projectId}/tickets/${t.id}`)}
                  >
                    <TicketIcon size={14} />
                    <span>{t.title}</span>
                  </button>
                ))}
              {snapshot.tickets.length === 0 && <small>还没有 Ticket</small>}
            </div>
          </>
        )}
        <div className="side-bottom">
          <div className="local-indicator">
            <span className={connected ? 'live' : ''} />
            {connected ? '实时连接已建立' : '正在重新连接'}
            <span className="local-badge">LOCAL</span>
          </div>
          <button
            className={`nav-item ${view === 'settings' ? 'selected' : ''}`}
            disabled={!projectId}
            onClick={() => openView('settings')}
          >
            <Settings2 size={18} />
            项目设置
          </button>
          <div className="profile">
            <div className="avatar">L</div>
            <span>
              本地工作空间<small>你的项目 · 你的环境</small>
            </span>
            <Terminal size={16} />
          </div>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumbs">
            <span>工作空间</span>
            <ChevronRight size={14} />
            <span>{project?.name ?? '项目总览'}</span>
            {project && (
              <>
                <ChevronRight size={14} />
                <strong>{nav.find((n) => n.id === view)?.label ?? '项目设置'}</strong>
              </>
            )}
          </div>
          <div className="topbar-right">
            <span>
              <span className="tiny-dot" />
              本机运行
            </span>
            <button className="icon-button" onClick={() => void reload()} aria-label="刷新">
              <RefreshCw size={16} />
            </button>
            <a
              className="icon-button"
              href="https://learn.chatgpt.com/docs/app-server"
              target="_blank"
              rel="noreferrer"
              aria-label="Codex 文档"
            >
              <CircleHelp size={17} />
            </a>
          </div>
        </header>
        {error && (
          <div className={`error-banner ${modal ? 'floating-error' : ''}`} role="alert">
            <CircleHelp size={17} />
            <span>{error}</span>
            <button onClick={() => setError('')} aria-label="关闭错误">
              <X size={16} />
            </button>
          </div>
        )}
        {loading ? (
          <div className="page-loading">
            <Loader2 className="spin" />
            正在连接工作空间…
          </div>
        ) : !projectId ? (
          <Dashboard projects={projects} navigate={navigate} register={() => setModal('project')} />
        ) : !project ? (
          <Empty title="项目不存在">返回项目总览，选择已有项目。</Empty>
        ) : snapshot ? (
          <>
            <div className="project-heading">
              <div className="project-icon">
                <Code2 size={25} />
              </div>
              <div className="project-title">
                <div className="eyebrow">PROJECT WORKSPACE</div>
                <h1>
                  <span className="project-name">{project.name}</span>
                  <span className="branch">
                    <GitBranch size={13} />
                    {project.defaultBranch}
                  </span>
                </h1>
                <p>
                  <FolderGit2 size={13} />
                  {project.repositoryPath}
                </p>
              </div>
              <ProjectStatus
                running={running.length}
                queued={pending.length}
                tickets={awaiting}
                openTickets={() => openView('tickets')}
                openTicket={(id) => navigate(`/projects/${projectId}/tickets/${id}`)}
              />
              <div className="heading-actions">
                <button
                  className="button primary"
                  aria-label="新建 Ticket"
                  onClick={() => setModal('ticket')}
                >
                  <Plus size={16} />
                  <span className="project-new-ticket-label">新建 Ticket</span>
                </button>
              </div>
            </div>
            <div className={`workspace-content ${view === 'assistant' ? 'chat-layout' : ''}`}>
              {view === 'assistant' ? (
                <>
                  <Chat
                    snapshot={snapshot}
                    execute={execute}
                    refresh={reload}
                    openTicket={(id) => navigate(`/projects/${projectId}/tickets/${id}`)}
                    openAction={(id) => navigate(`/projects/${projectId}/actions/${id}`)}
                  />
                  <ContextPanel
                    snapshot={snapshot}
                    openView={openView}
                    detail={(kind, id) => navigate(`/projects/${projectId}/${kind}/${id}`)}
                    createAction={() => setModal('action')}
                  />
                </>
              ) : ['collaboration', 'tools', 'assets'].includes(view) ? (
                <Studio
                  key={path}
                  snapshot={snapshot}
                  view={view}
                  detail={detailId}
                  navigate={navigate}
                />
              ) : view === 'tickets' ? (
                <TicketsPanel
                  snapshot={snapshot}
                  selectedId={detailId}
                  execute={execute}
                  navigate={(id) => navigate(`/projects/${projectId}/tickets${id ? '/' + id : ''}`)}
                  create={() => setModal('ticket')}
                />
              ) : view === 'actions' ? (
                <ActionsPanel
                  snapshot={snapshot}
                  selectedId={detailId}
                  execute={execute}
                  navigate={(id) => navigate(`/projects/${projectId}/actions${id ? '/' + id : ''}`)}
                  create={() => setModal('action')}
                />
              ) : view === 'code' ? (
                <Suspense fallback={<Loader2 className="spin" />}>
                  <Repository key={projectId} snapshot={snapshot} />
                </Suspense>
              ) : view === 'queue' ? (
                <QueuePanel snapshot={snapshot} execute={execute} />
              ) : view === 'agents' ? (
                <AgentsPanel snapshot={snapshot} execute={execute} />
              ) : view === 'knowledge' ? (
                <Knowledge projectId={projectId} />
              ) : (
                <Settings snapshot={snapshot} execute={execute} />
              )}
            </div>
          </>
        ) : (
          <div className="page-loading">
            <Loader2 className="spin" />
            正在加载项目…
          </div>
        )}
        <footer className="app-footer">
          <span>
            WORKBENCH <span className="muted">/</span> 本地 AI 研发工作台
            <span className="muted browser-time-zone" title="页面时间使用浏览器时区">
              {' '}
              · 时间：{browserTimeZone()}
            </span>
          </span>
          <span>
            Codex App Server <span className="muted">·</span> v0.1.0
          </span>
        </footer>
      </div>
      {toast && (
        <div className="toast" role="status">
          <CheckCircle2 size={17} />
          {toast}
        </div>
      )}
      {modal === 'project' && (
        <ProjectForm
          close={() => setModal(null)}
          submit={(body) =>
            execute(async () => {
              const p = await api<Project>('/api/projects', 'POST', body);
              setModal(null);
              navigate(`/projects/${p.id}/assistant`);
            }, '项目已注册')
          }
        />
      )}
      {modal === 'ticket' && projectId && (
        <TicketForm
          projectId={projectId}
          close={() => setModal(null)}
          submit={(body) =>
            execute(async () => {
              const t = await api<Ticket>(`/api/projects/${projectId}/tickets`, 'POST', body);
              setModal(null);
              navigate(`/projects/${projectId}/tickets/${t.id}`);
            }, 'Ticket 已创建，Monitor 将开始分析')
          }
        />
      )}
      {modal === 'action' && snapshot && (
        <ActionForm
          snapshot={snapshot}
          close={() => setModal(null)}
          submit={(body) =>
            execute(async () => {
              const a = await api<Action>(`/api/projects/${projectId}/actions`, 'POST', body);
              setModal(null);
              navigate(`/projects/${projectId}/actions/${a.id}`);
            }, 'Action 已进入项目队列')
          }
        />
      )}
    </div>
  );
}

function Dashboard({
  projects,
  navigate,
  register,
}: {
  projects: Project[];
  navigate: (path: string) => void;
  register: () => void;
}) {
  const [query, setQuery] = useState('');
  const filtered = projects.filter((p) => p.name.toLowerCase().includes(query.toLowerCase()));
  const pager = usePagedRows(filtered, '项目', query);
  return (
    <div className="dashboard">
      <div className="dashboard-heading">
        <div>
          <div className="eyebrow">YOUR DEVELOPMENT SPACE</div>
          <h1>每个想法，都有下一步。</h1>
          <p>与你的项目对话，让 Agent 接手规划与执行。</p>
        </div>
        <button className="button primary" onClick={register}>
          <Plus size={17} />
          注册项目
        </button>
      </div>
      <div className="overview-grid">
        <div className="overview-card">
          <FolderGit2 />
          <span>已注册项目</span>
          <strong>{projects.filter((p) => p.status !== 'ARCHIVED').length}</strong>
          <small>各自独立的上下文与执行队列</small>
        </div>
        <div className="overview-card">
          <Workflow />
          <span>Agent 协作</span>
          <strong>
            3 <em>个角色 / 项目</em>
          </strong>
          <small>Assistant · Monitor · Developer</small>
        </div>
        <div className="overview-card accent-card">
          <GitBranch />
          <span>你的代码，始终由你掌握</span>
          <strong>Local first</strong>
          <small>Git Worktree 开发，完成后由你验收</small>
        </div>
      </div>
      <div className="section-heading">
        <h2>
          项目 <span>{projects.length}</span>
        </h2>
        <div className="search-box">
          <Search size={15} />
          <input
            aria-label="搜索项目"
            placeholder="搜索项目…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>
      {filtered.length ? (
        <>
          {' '}
          <div ref={pager.start} className="projects-grid">
            {pager.rows.map((p) => (
              <button
                className="project-card"
                key={p.id}
                onClick={() => navigate(`/projects/${p.id}/assistant`)}
              >
                <div className="project-card-top">
                  <div className="project-icon">
                    <Code2 size={23} />
                  </div>
                  <Badge
                    status={
                      p.status === 'ARCHIVED' ? p.status : (p.overview?.runtimeStatus ?? 'STOPPED')
                    }
                  />
                </div>
                <h3>{p.name}</h3>
                <p>{p.description || '打开项目，与 Assistant 开始对话。'}</p>
                <code>{p.repositoryPath}</code>
                <div className="project-overview">
                  <span>队列等待 {p.overview?.queueCount ?? 0}</span>
                  <span>
                    {p.overview?.currentTask ??
                      (p.overview?.recentResult
                        ? `最近：${labels[p.overview.recentResult] ?? p.overview.recentResult}`
                        : '暂无执行')}
                  </span>
                </div>
                <div className="project-card-bottom">
                  <span>
                    <GitBranch size={14} />
                    {p.defaultBranch}
                  </span>
                  <span>
                    进入工作空间
                    <ChevronRight size={14} />
                  </span>
                </div>
              </button>
            ))}
          </div>
          {pager.controls}
        </>
      ) : (
        <div className="onboarding">
          <div className="onboarding-symbol">
            <FolderGit2 size={40} />
          </div>
          <span className="eyebrow">START WITH A PROJECT</span>
          <h2>{query ? '没有匹配的项目' : '把下一个项目，交给你的 AI 团队'}</h2>
          <p>注册本机已有的 Git 仓库，即可开始讨论需求、生成方案与执行开发。</p>
          {!query && (
            <button className="button primary" onClick={register}>
              <Plus size={16} />
              注册第一个项目
            </button>
          )}
          <div className="onboarding-steps">
            <span>
              <MessageSquare size={18} />
              讨论需求
            </span>
            <ChevronRight size={15} />
            <span>
              <TicketIcon size={18} />
              确认方案
            </span>
            <ChevronRight size={15} />
            <span>
              <Code2 size={18} />
              执行与验收
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

type MessagePage = { messages: Message[]; hasMore: boolean };
const chatPageSize = 30;

function Chat({
  snapshot,
  execute,
  refresh,
  openTicket,
  openAction,
}: {
  snapshot: Snapshot;
  execute: Execute;
  refresh: () => Promise<void>;
  openTicket: (id: string) => void;
  openAction: (id: string) => void;
}) {
  const [conversationId, setConversationId] = useState(snapshot.conversations[0]?.id ?? ''),
    [messages, setMessages] = useState<Message[]>([]),
    [input, setInput] = useState(''),
    [outbox, setOutbox] = useState<Message[]>([]),
    [sendErrors, setSendErrors] = useState<Record<string, string>>({}),
    [syncError, setSyncError] = useState(''),
    [stopping, setStopping] = useState(false),
    [now, setNow] = useState(Date.now());
  const currentConversation = useRef(conversationId);
  currentConversation.current = conversationId;
  const outboxRef = useRef<Message[]>([]);
  const acknowledged = useRef(new Set<string>());
  const posting = useRef(new Set<string>());
  const historyVersion = useRef(0);
  const [older, setOlder] = useState<'none' | 'ready' | 'loading' | 'error'>('none');
  const loadOlder = useRef<() => void>(() => {});
  const anchor = useRef<{ element: HTMLElement; top: number } | null>(null);
  const refreshHistory = useRef<() => void>(() => {});
  const updateOutbox = (next: Message[]) => {
    outboxRef.current = next;
    setOutbox(next);
  };
  const [uploading, setUploading] = useState(false);
  const chatPaste = useAttachmentPaste(setInput);
  const sending = outbox.some(
    (message) => message.conversationId === conversationId && message.status === 'SENDING',
  );
  const visibleMessages = [
    ...messages,
    ...outbox.filter(
      (message) =>
        message.conversationId === conversationId && !messages.some((m) => m.id === message.id),
    ),
  ].sort((a, b) => a.createdAt - b.createdAt);
  const scroll = useRef<HTMLDivElement>(null),
    follow = useRef(true);
  useEffect(() => {
    setConversationId(snapshot.conversations[0]?.id ?? '');
    setMessages([]);
  }, [snapshot.project.id]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let loading = false;
    let again = false;
    let cursor: string | undefined;
    let lastTail: string | undefined;
    let paging = false;
    const url = `/api/conversations/${conversationId}/messages?limit=${chatPageSize}`;
    follow.current = true;
    anchor.current = null;
    setOlder('none');
    setMessages([]);
    setSyncError('');
    const setCursor = (page: MessagePage) => {
      cursor = page.hasMore ? page.messages[0]?.id : undefined;
      setOlder(cursor ? 'ready' : 'none');
    };
    loadOlder.current = async () => {
      if (!cursor || paging || controller.signal.aborted) return;
      paging = true;
      setOlder('loading');
      const before = cursor;
      try {
        const page = await api<MessagePage>(
          url + '&before=' + encodeURIComponent(before),
          'GET',
          undefined,
          { signal: controller.signal },
        );
        if (controller.signal.aborted || cursor !== before) return;
        const element = scroll.current?.querySelector<HTMLElement>('.message');
        if (element) anchor.current = { element, top: element.getBoundingClientRect().top };
        setCursor(page);
        setMessages((previous) => [...page.messages, ...previous]);
      } catch {
        if (!controller.signal.aborted && cursor === before) setOlder('error');
      } finally {
        paging = false;
      }
    };
    async function load() {
      if (!conversationId) return;
      if (loading) {
        again = true;
        return;
      }
      loading = true;
      again = false;
      let active = true;
      const version = historyVersion.current;
      try {
        const page = await api<MessagePage>(url, 'GET', undefined, { signal: controller.signal });
        if (controller.signal.aborted) return;
        const next = page.messages;
        for (const message of next)
          if (outboxRef.current.some((m) => m.id === message.id))
            acknowledged.current.add(message.id);
        updateOutbox(outboxRef.current.filter((message) => !next.some((m) => m.id === message.id)));
        if (version === historyVersion.current) {
          const ids = new Set(next.map((m) => m.id));
          // A suspended tab can miss a whole page. Restart from the newest
          // page in that case so there is no invisible gap in the history.
          if (!lastTail || !ids.has(lastTail)) {
            setCursor(page);
            setMessages(next);
          } else {
            // Poll only the tail and retain any history the user has opened.
            setMessages((previous) => [...previous.filter((m) => !ids.has(m.id)), ...next]);
          }
          lastTail = next.at(-1)?.id;
        }
        setSyncError('');
        active = next.some((message) => message.status === 'RUNNING');
      } catch (error) {
        if (!controller.signal.aborted)
          setSyncError(error instanceof Error ? error.message : '消息同步失败');
      } finally {
        loading = false;
        if (!controller.signal.aborted)
          timer = setTimeout(
            () => void load(),
            again
              ? 0
              : active || outboxRef.current.some((m) => m.conversationId === conversationId)
                ? 1000
                : 5000,
          );
      }
    }
    const refresh = () => {
      clearTimeout(timer);
      void load();
    };
    refreshHistory.current = refresh;
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
      if (refreshHistory.current === refresh) refreshHistory.current = () => {};
    };
  }, [conversationId]);
  const lastMessage = visibleMessages.at(-1);
  useLayoutEffect(() => {
    const panel = scroll.current;
    if (panel && anchor.current) {
      const { element, top } = anchor.current;
      if (element.isConnected) panel.scrollTop += element.getBoundingClientRect().top - top;
      anchor.current = null;
    }
  }, [messages]);
  useLayoutEffect(() => {
    const panel = scroll.current;
    if (panel && lastMessage && follow.current) panel.scrollTop = panel.scrollHeight;
  }, [conversationId, lastMessage?.id, lastMessage?.content, lastMessage?.status]);
  const working = messages.some((m) => m.status === 'RUNNING');
  useEffect(() => {
    if (!working) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [working]);
  const stopReply = async () => {
    setStopping(true);
    try {
      await execute(() => api(`/api/conversations/${conversationId}/interrupt`, 'POST', {}));
    } finally {
      setStopping(false);
    }
  };
  const send = async (message: Message) => {
    if (posting.current.has(message.id)) return;
    posting.current.add(message.id);
    updateOutbox([
      ...outboxRef.current.filter((m) => m.id !== message.id),
      { ...message, status: 'SENDING' },
    ]);
    try {
      const reply = await api<Message>(
        `/api/conversations/${message.conversationId}/messages`,
        'POST',
        { content: message.content, clientMessageId: message.id },
      );
      acknowledged.current.add(message.id);
      updateOutbox(outboxRef.current.filter((m) => m.id !== message.id));
      if (currentConversation.current === message.conversationId) {
        historyVersion.current++;
        setMessages((previous) => {
          const next = [...previous];
          if (!next.some((m) => m.id === message.id))
            next.push({
              ...message,
              status: 'COMPLETED',
              createdAt: Math.min(message.createdAt, reply.createdAt),
            });
          if (!next.some((m) => m.id === reply.id)) next.push(reply);
          return next.sort((a, b) => a.createdAt - b.createdAt);
        });
        refreshHistory.current();
      }
      void refresh();
    } catch (e) {
      // Polling may already have confirmed acceptance while the POST response was delayed.
      if (!acknowledged.current.has(message.id)) {
        updateOutbox(
          outboxRef.current.map((m) => (m.id === message.id ? { ...m, status: 'SEND_FAILED' } : m)),
        );
        setSendErrors((previous) => ({
          ...previous,
          [message.id]: e instanceof Error ? e.message : '连接失败',
        }));
      }
    } finally {
      posting.current.delete(message.id);
    }
  };
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (
      !input.trim() ||
      uploading ||
      working ||
      !conversationId ||
      outboxRef.current.some((m) => m.conversationId === conversationId && m.status === 'SENDING')
    )
      return;
    const message: Message = {
      id: crypto.randomUUID(),
      projectId: snapshot.project.id,
      conversationId,
      role: 'user',
      content: input.trim(),
      ticketDraft: null,
      status: 'SENDING',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    setInput('');
    follow.current = true;
    void send(message);
    refreshHistory.current();
  };
  const createDraftTicket = async (message: Message, authorized: boolean, testScope: TestScope) => {
    const draft = message.ticketDraftBatch ?? message.ticketDraft;
    if (!draft) return;
    await execute(
      async () => {
        await api(
          `/api/conversations/${message.conversationId}/messages/${message.id}/${message.ticketDraftBatch ? 'tickets' : 'ticket'}`,
          'POST',
          {
            draftId: draft.id,
            testScope,
            executionAuthorization: authorized ? 'AUTHORIZED' : 'REQUIRES_APPROVAL',
          },
        );
        const updated = await api<Message>(
          `/api/conversations/${message.conversationId}/messages/${message.id}`,
        );
        if (currentConversation.current === message.conversationId) {
          historyVersion.current++;
          setMessages((previous) => previous.map((m) => (m.id === updated.id ? updated : m)));
          refreshHistory.current();
        }
      },
      authorized
        ? 'Ticket 已创建并授权，正在生成方案'
        : 'Ticket 已创建，先分析方案，开发需另行授权',
    );
  };
  const suggestions = [
    {
      icon: Braces,
      title: '了解项目架构',
      text: '请只读调查项目的目录结构、技术栈和主要模块，说明关键代码位置。',
    },
    {
      icon: TicketIcon,
      title: '规划一个新功能',
      text: '我想增加一个新功能，请先和我讨论需求，暂时不要创建 Ticket。',
    },
    {
      icon: Search,
      title: '一起调查问题',
      text: '请帮我分析一个问题，先进行只读调查，不修改代码。',
    },
  ];
  return (
    <section className="chat-panel">
      <div className="panel-heading">
        <div>
          <div className="assistant-avatar">
            <Command size={16} />
          </div>
          <strong>Project Assistant</strong>
          <span className="subtle-tag">项目助手</span>
        </div>
        <div className="conversation-controls">
          <select
            aria-label="选择对话"
            value={conversationId}
            onChange={(e) => setConversationId(e.target.value)}
          >
            {snapshot.conversations.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
          <button
            className="icon-button"
            aria-label="新建对话"
            onClick={() =>
              void execute(async () => {
                const c = await api<{ id: string }>(
                  `/api/projects/${snapshot.project.id}/conversations`,
                  'POST',
                  { title: `对话 ${snapshot.conversations.length + 1}` },
                );
                await refresh();
                setConversationId(c.id);
              })
            }
          >
            <Plus size={16} />
          </button>
        </div>
      </div>
      <div
        className="chat-scroll"
        ref={scroll}
        onScroll={() => {
          const e = scroll.current;
          if (!e) return;
          follow.current = e.scrollHeight - e.scrollTop - e.clientHeight < 120;
          if (older === 'ready' && e.scrollTop < 160 && !follow.current) loadOlder.current();
        }}
      >
        {visibleMessages.length === 0 ? (
          <div className="chat-welcome">
            <div className="welcome-mark">
              <Command size={32} />
            </div>
            <span className="eyebrow">LET’S BUILD SOMETHING</span>
            <h2>今天，我们一起做点什么？</h2>
            <p>
              我会了解你的项目，与你讨论想法，
              <br />
              把需求变成方案，再交给 Developer 执行。
            </p>
            <div className="suggestions">
              {suggestions.map((s) => (
                <button key={s.title} onClick={() => setInput(s.text)}>
                  <s.icon size={18} />
                  <span>{s.title}</span>
                  <ChevronRight size={14} />
                </button>
              ))}
            </div>
            <div className="welcome-note">
              <ShieldCheck size={14} />
              普通问答直接回答，开发任务由你授权。
            </div>
          </div>
        ) : (
          <div className="message-list">
            {older !== 'none' && (
              <button
                type="button"
                className="chat-history-more"
                disabled={older === 'loading'}
                onClick={() => loadOlder.current()}
              >
                {older === 'error'
                  ? '加载失败，点击重试'
                  : older === 'loading'
                    ? '正在加载…'
                    : '加载更早的消息'}
              </button>
            )}
            {visibleMessages.map((m) => (
              <article key={m.id} className={`message ${m.role}`}>
                <div className={`message-avatar ${m.role === 'user' ? 'user-avatar' : ''}`}>
                  {m.role === 'user' ? '你' : <Command size={16} />}
                </div>
                <div className="message-body">
                  <div className="message-meta">
                    <strong>{m.role === 'user' ? '你' : 'Project Assistant'}</strong>
                    <time>{time(m.createdAt)}</time>
                    {m.status === 'SENDING' && (
                      <span className="thinking" role="status">
                        正在发送…
                      </span>
                    )}
                    {m.status === 'RUNNING' && (
                      <span className="thinking">
                        <Loader2 size={12} className="spin" />
                        {m.content ? '正在回复' : '等待模型回复'} ·{' '}
                        {Math.max(0, Math.floor((now - m.createdAt) / 1000))} 秒
                      </span>
                    )}
                  </div>
                  {m.content ? (
                    <RenderMarkdown text={m.content} />
                  ) : m.status === 'RUNNING' ? (
                    <span className="typing">
                      <i />
                      <i />
                      <i />
                    </span>
                  ) : null}
                  {m.status === 'RUNNING' && !m.content && now - m.createdAt >= 60000 && (
                    <p className="muted" role="status">
                      尚未收到模型回复，等待时间较长。可以继续等待，或停止回复后重新发送。
                    </p>
                  )}
                  {m.status === 'SEND_FAILED' && (
                    <div className="chat-send-error" role="alert">
                      <p>发送未确认：{sendErrors[m.id]}。消息内容已保留，重试会核对原消息。</p>
                      <button
                        type="button"
                        className="button"
                        disabled={working || sending}
                        onClick={() => void send(m)}
                      >
                        重试发送
                      </button>
                    </div>
                  )}
                  {m.ticketDraft && (
                    <TicketDraftCard
                      message={m}
                      create={(authorized, scope) => createDraftTicket(m, authorized, scope)}
                      openTicket={openTicket}
                    />
                  )}
                  {m.ticketDraftBatch && (
                    <TicketBatchCard
                      message={m}
                      create={(authorized, scope) => createDraftTicket(m, authorized, scope)}
                      openTicket={openTicket}
                    />
                  )}
                  {m.role === 'assistant' &&
                    snapshot.actions
                      .filter((action) => m.content.includes(action.id))
                      .map((action) => (
                        <div className="action-chat-link" key={action.id}>
                          <button className="button" onClick={() => openAction(action.id)}>
                            <Zap size={14} />
                            查看维护 Action · {labels[action.status] ?? action.status}
                          </button>
                          <ActionNumber id={action.id} />
                        </div>
                      ))}
                  {m.status === 'FAILED' && <span className="error-text">本次回复未成功完成</span>}
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
      <div className="composer-wrap">
        {syncError && (
          <p className="error-text" role="status">
            消息同步暂时失败：{syncError}。正在重试。
          </p>
        )}
        <form className="composer" onSubmit={submit}>
          <textarea
            onPaste={chatPaste.onPaste}
            aria-label="发送给 Assistant"
            placeholder={`与 ${snapshot.project.name} 的 Assistant 对话，可直接粘贴图片…`}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
            }}
          />
          <div className="composer-toolbar">
            <AttachmentPicker
              ref={chatPaste.picker}
              key={conversationId}
              projectId={snapshot.project.id}
              disabled={sending || working || !conversationId}
              onUploading={setUploading}
              onInsert={(link) =>
                setInput((text) => [text.trimEnd(), link].filter(Boolean).join('\n\n'))
              }
            />
            <span>
              <FolderGit2 size={13} />
              {snapshot.project.name}
              <span className="muted">上下文已关联</span>
            </span>
            {working ? (
              <button
                type="button"
                aria-label="停止回复"
                title="停止当前回复"
                disabled={stopping}
                className="send-button"
                onClick={() => void stopReply()}
              >
                {stopping ? <Loader2 size={17} className="spin" /> : <Square size={17} />}
              </button>
            ) : (
              <button
                aria-label="发送消息"
                disabled={!input.trim() || uploading || sending || working}
                className="send-button"
              >
                {sending || working ? (
                  <Loader2 size={17} className="spin" />
                ) : (
                  <ArrowUp size={19} />
                )}
              </button>
            )}
          </div>
        </form>
        <div className="composer-hint">
          <span>
            Enter 发送 <span className="muted">·</span> Shift + Enter 换行
          </span>
          <span>由 Codex 驱动</span>
        </div>
      </div>
    </section>
  );
}

function TicketDraftCard({
  message,
  create,
  openTicket,
}: {
  message: Message;
  create: (authorized: boolean, scope: TestScope) => Promise<void>;
  openTicket: (id: string) => void;
}) {
  const [pending, setPending] = useState(false);
  const draft = message.ticketDraft!;
  const [testScope, setTestScope] = useState<TestScope>('TARGETED');
  const submit = async (authorized: boolean) => {
    if (pending || draft.ticketId) return;
    setPending(true);
    try {
      await create(authorized, testScope);
    } finally {
      setPending(false);
    }
  };
  return (
    <section className="ticket-draft-card" aria-label="Ticket 草稿">
      <div className="draft-caption">
        <TicketIcon size={15} />
        <span>{draft.ticketId ? 'TICKET 已创建' : 'TICKET 草稿'}</span>
        {draft.ticketId && (
          <span className="subtle-tag">
            {draft.executionAuthorization === 'AUTHORIZED' ? '已授权开发' : '开发需另行授权'}
          </span>
        )}
      </div>
      <h3>{draft.title}</h3>
      <RenderMarkdown text={draft.description} />
      {draft.ticketId ? (
        <div className="draft-created">
          <span>
            <CheckCircle2 size={15} />
            <TicketNumber id={draft.ticketId} />
          </span>
          <button className="button" onClick={() => openTicket(draft.ticketId!)}>
            查看 Ticket
          </button>
        </div>
      ) : (
        <>
          <p className="draft-note">
            选择后才创建 Ticket。普通创建先分析方案，授权创建会在方案生成后自动开发。
          </p>
          <RegressionScope ticket value={testScope} onChange={setTestScope} disabled={pending} />
          <div className="draft-actions">
            <button
              className="button"
              disabled={pending || message.status !== 'COMPLETED'}
              onClick={() => void submit(false)}
            >
              {pending && <Loader2 size={14} className="spin" />}创建 Ticket
            </button>
            <button
              className="button primary"
              disabled={pending || message.status !== 'COMPLETED'}
              onClick={() => void submit(true)}
            >
              创建 Ticket 并授权开发
            </button>
          </div>
          {message.status === 'RUNNING' && (
            <small className="muted">草稿整理中，完成后即可选择。</small>
          )}
          {message.status === 'FAILED' && (
            <small className="error-text">本次回复未完成，请让 Assistant 重新整理草稿。</small>
          )}
        </>
      )}
    </section>
  );
}

function ContextPanel({
  snapshot,
  openView,
  detail,
  createAction,
}: {
  snapshot: Snapshot;
  openView: (view: View) => void;
  detail: (kind: string, id: string) => void;
  createAction: () => void;
}) {
  const current = snapshot.jobs.find((j) =>
      ['RUNNING', 'CLAIMED', 'INTERRUPTING'].includes(j.status),
    ),
    waiting = snapshot.tickets.filter((t) =>
      ['AWAITING_APPROVAL', 'BLOCKED', 'REVIEW'].includes(t.status),
    );
  const title = (j: Job) =>
    j.jobType === 'TICKET'
      ? snapshot.tickets.find((t) => t.id === j.targetId)?.title
      : snapshot.actions.find((a) => a.id === j.targetId)?.description;
  return (
    <aside className="context-panel">
      <section>
        <div className="context-heading">
          <h3>项目 Agent</h3>
          <button onClick={() => openView('agents')} aria-label="查看 Agent">
            <MoreHorizontal size={17} />
          </button>
        </div>
        {snapshot.agents.map((a) => (
          <div className="agent-row" key={a.id}>
            <div className={`role-icon ${a.role.toLowerCase()}`}>
              {a.role === 'ASSISTANT' ? (
                <MessageSquare size={16} />
              ) : a.role === 'MONITOR' ? (
                <Search size={16} />
              ) : (
                <Code2 size={16} />
              )}
            </div>
            <div>
              <strong>
                {a.role === 'ASSISTANT'
                  ? 'Assistant'
                  : a.role === 'MONITOR'
                    ? 'Monitor'
                    : 'Developer'}
              </strong>
              <small>
                {a.role === 'ASSISTANT'
                  ? '理解需求与组织任务'
                  : a.role === 'MONITOR'
                    ? '分析需求与制定方案'
                    : '执行开发与维护'}
              </small>
            </div>
            <Badge status={a.status} />
          </div>
        ))}
        <div className="context-note">
          <Layers3 size={14} />
          项目独立上下文 · 单个写入执行者
        </div>
      </section>
      <section>
        <div className="context-heading">
          <h3>当前执行</h3>
          {current && <span className="tiny-dot" />}
        </div>
        {current ? (
          <div className="current-task ticket-clickable">
            <button
              type="button"
              className="ticket-open-hit-area"
              aria-label={`查看 ${title(current)} 的执行过程`}
              onClick={() =>
                detail(current.jobType === 'TICKET' ? 'tickets' : 'actions', current.targetId)
              }
            />
            <div>
              {current.jobType === 'TICKET' ? (
                <TicketNumber id={current.targetId} />
              ) : (
                <ActionNumber id={current.targetId} />
              )}
              <Badge status={current.status} />
            </div>
            <strong>{title(current)}</strong>
            <div className="progress-line">
              <span />
            </div>
            <small>
              <Terminal size={12} /> 查看执行过程
            </small>
          </div>
        ) : (
          <div className="idle-state">
            <Circle size={17} />
            <span>
              Developer 当前空闲<small>准备好接收下一个任务</small>
            </span>
          </div>
        )}
        <button className="text-link context-queue" onClick={() => openView('queue')}>
          <ListOrdered size={14} />
          查看执行队列<span>{snapshot.jobs.filter((j) => j.status === 'PENDING').length}</span>
        </button>
      </section>
      {waiting.length > 0 && (
        <section>
          <div className="context-heading">
            <h3>待你处理</h3>
            <span className="number-label">{waiting.length}</span>
          </div>
          {waiting.slice(0, 3).map((t) => (
            <div className="attention-task ticket-clickable" key={t.id}>
              <button
                type="button"
                className="ticket-open-hit-area"
                aria-label={`打开 ${ticketNumber(t.id)} ${t.title}`}
                onClick={() => detail('tickets', t.id)}
              />
              <div>
                <TicketIcon size={14} />
                <TicketNumber id={t.id} />
              </div>
              <strong>{t.title}</strong>
              <Badge status={t.status} />
            </div>
          ))}
        </section>
      )}
      <section>
        <div className="context-heading">
          <h3>快捷操作</h3>
        </div>
        <button className="quick-action" onClick={createAction}>
          <Zap size={16} />
          <div>
            创建维护 Action<small>测试、配置或一次性操作</small>
          </div>
          <Plus size={14} />
        </button>
      </section>
      <div className="context-tip">
        <GitBranch size={20} />
        <strong>改动有迹可循</strong>
        <p>每个开发 Ticket 使用独立 Worktree。完成后查看 Diff，验收成功即合入项目默认分支。</p>
      </div>
    </aside>
  );
}

function BatchButton({
  snapshot,
  review,
  execute,
}: {
  snapshot: Snapshot;
  review: DeploymentReview | null;
  execute: Execute;
}) {
  const [open, setOpen] = useState(false);
  if (snapshot.project.deploymentMode === 'NONE') return null;
  const count = snapshot.tickets.filter(
    (t) => t.purpose === 'DEVELOPMENT' && t.status === 'REVIEW' && t.currentResultId,
  ).length;
  const status = review?.latestBatch?.status;
  const info =
    status === 'FAILED'
      ? ' · 失败'
      : status && ['PENDING', 'RUNNING', 'CLAIMED'].includes(status)
        ? ' · 进行中'
        : review?.locked
          ? ' · 已锁定'
          : '';
  return (
    <>
      <button className="button" onClick={() => setOpen(true)}>
        <Layers3 size={15} />
        集成验收 · {count}
        {info}
      </button>
      {open && (
        <Modal title="集成验收" close={() => setOpen(false)}>
          <BatchPanel
            snapshot={snapshot}
            review={review}
            updated={() => execute(async () => {}, '')}
            close={() => setOpen(false)}
          />
        </Modal>
      )}
    </>
  );
}

function TicketsPanel({
  snapshot,
  selectedId,
  execute,
  navigate,
  create,
}: {
  snapshot: Snapshot;
  selectedId?: string;
  execute: Execute;
  navigate: (id?: string) => void;
  create: () => void;
}) {
  const [filter, setFilter] = useState('ALL'),
    [query, setQuery] = useState('');
  const ticket = snapshot.tickets.find((t) => t.id === selectedId);
  const deploymentReview = useDeploymentReview(snapshot.project, ticket?.status);
  const filtered = snapshot.tickets.filter(
    (t) =>
      (filter === 'ALL' ||
        (filter === 'ATTENTION' && ['AWAITING_APPROVAL', 'BLOCKED', 'REVIEW'].includes(t.status)) ||
        t.status === filter) &&
      t.title.toLowerCase().includes(query.toLowerCase()),
  );
  const pager = usePagedRows(
    filtered,
    'Ticket',
    JSON.stringify([snapshot.project.id, filter, query]),
    20,
  );
  if (ticket)
    return (
      <TicketDetail
        ticket={ticket}
        snapshot={snapshot}
        deploymentReview={deploymentReview}
        execute={execute}
        back={() => navigate()}
      />
    );
  return (
    <section className="full-panel">
      <div className="section-heading">
        <div>
          <h2>
            研发 Tickets <span>{snapshot.tickets.length}</span>
          </h2>
          <p>从想法、方案，到可验收的代码。</p>
        </div>
        <div className="batch-buttons">
          <BatchButton
            key={snapshot.project.id}
            snapshot={snapshot}
            review={deploymentReview}
            execute={execute}
          />
          <button className="button primary" onClick={create}>
            <Plus size={16} />
            新建 Ticket
          </button>
        </div>
      </div>
      <div className="list-toolbar">
        <div className="filter-tabs">
          {[
            ['ALL', '全部'],
            ['ATTENTION', '待处理'],
            ['IN_PROGRESS', '开发中'],
            ['DONE', '已完成'],
          ].map(([id, label]) => (
            <button
              key={id}
              className={filter === id ? 'active' : ''}
              onClick={() => setFilter(id!)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="search-box">
          <Search size={15} />
          <input
            aria-label="搜索 Ticket"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索 Ticket…"
          />
        </div>
      </div>
      {filtered.length ? (
        <>
          {' '}
          <div ref={pager.start} className="ticket-list">
            <div className="list-table-head">
              <span>任务</span>
              <span>状态</span>
              <span>执行授权</span>
              <span>创建时间</span>
            </div>
            {pager.rows.map((t) => (
              <div key={t.id} className="ticket-row ticket-clickable">
                <button
                  type="button"
                  className="ticket-open-hit-area"
                  aria-label={`打开 ${ticketNumber(t.id)} ${t.title}`}
                  onClick={() => navigate(t.id)}
                />
                <div>
                  <TicketIcon size={17} />
                  <span>
                    <strong>{t.title}</strong>
                    <TicketNumber id={t.id} />
                    {t.purpose === 'INTERACTION' && <small className="muted"> · 执行交互</small>}
                  </span>
                </div>
                <div className="ticket-status-badges">
                  <Badge status={t.status} />
                  <DeploymentStateBadge
                    review={deploymentReview}
                    ticketId={t.id}
                    resultId={t.currentResultId}
                  />
                </div>
                <span className="authorization">
                  {t.executionAuthorization === 'AUTHORIZED' ? (
                    <>
                      <ShieldCheck size={14} />
                      已授权
                    </>
                  ) : (
                    <>
                      <Clock3 size={14} />
                      等待授权
                    </>
                  )}
                </span>
                <time>{formatDate(t.createdAt)}</time>
              </div>
            ))}
          </div>
          {pager.controls}
        </>
      ) : (
        <Empty icon={TicketIcon} title="还没有符合条件的 Ticket">
          在聊天中提出研发需求，或直接创建一个 Ticket。
        </Empty>
      )}
    </section>
  );
}
function TicketDetail({
  ticket,
  snapshot,
  deploymentReview,
  execute,
  back,
}: {
  ticket: Ticket;
  snapshot: Snapshot;
  deploymentReview: DeploymentReview | null;
  execute: Execute;
  back: () => void;
}) {
  const [plans, setPlans] = useState<Plan[]>([]);
  const [discussion, setDiscussion] = useState<TicketDiscussionEntry[]>([]);
  const [discussionError, setDiscussionError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [tab, setTab] = useState('discussion');
  const [replyUploading, setReplyUploading] = useState(false);
  const [answerUploading, setAnswerUploading] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [revisionScope, setRevisionScope] = useState<TestScope>('TARGETED');
  const [approvalScope, setApprovalScope] = useState<TestScope>(ticket.testScope ?? 'TARGETED');
  useEffect(() => {
    setRevisionScope('TARGETED');
    setApprovalScope(ticket.testScope ?? 'TARGETED');
  }, [ticket.id, ticket.currentPlanId, ticket.testScope]);
  const [preview, setPreview] = useState(false);
  const [sending, setSending] = useState(false);
  const [answer, setAnswer] = useState('');
  const replyPaste = useAttachmentPaste(setFeedback);
  const answerPaste = useAttachmentPaste(setAnswer);
  const [diff, setDiff] = useState('');
  const [diffSource, setDiffSource] = useState('');
  const [related, setRelated] = useState<Run[]>([]);
  const [timeline, setTimeline] = useState<WorkbenchEvent[]>([]);
  const [historyError, setHistoryError] = useState('');
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [deploymentReady, setDeploymentReady] = useState(
    snapshot.project.deploymentMode === 'NONE',
  );
  const [dependencyStale, setDependencyStale] = useState(false);
  const ticketJobs = snapshot.jobs
    .filter((j) => j.targetId === ticket.id && j.jobType === 'TICKET')
    .sort((a, b) => b.createdAt - a.createdAt);
  const job = ticketJobs.find((j) => !terminal(j.status)) ?? ticketJobs[0];
  const workspace = snapshot.workspaces.find((w) => w.ticketId === ticket.id);
  useEffect(() => {
    setFeedback('');
    setDependencyStale(false);
    setAnswer('');
    setTab('discussion');
    setPreview(false);
    setPlans([]);
    setDiscussion([]);
    setLoaded(false);
    setDiscussionError('');
    setRelated([]);
    setTimeline([]);
    setHistoryError('');
    setHistoryLoaded(false);
  }, [ticket.id]);
  useEffect(() => {
    if (tab !== 'discussion' && tab !== 'plan') return;
    let disposed = false;
    const controller = new AbortController();
    const refresh = async () => {
      let succeeded = false;
      try {
        const [nextPlans, entries] = await Promise.all([
          api<Plan[]>(`/api/tickets/${ticket.id}/plans`, 'GET', undefined, {
            signal: controller.signal,
          }),
          api<TicketDiscussionEntry[]>(`/api/tickets/${ticket.id}/discussion`, 'GET', undefined, {
            signal: controller.signal,
          }),
        ]);
        if (!disposed) {
          succeeded = true;
          setPlans(nextPlans);
          setDiscussion(entries);
          setDiscussionError('');
          setLoaded(true);
        }
      } catch (error) {
        if (!disposed) setDiscussionError(error instanceof Error ? error.message : '讨论加载失败');
      } finally {
        if (!disposed)
          schedulePoll(
            controller.signal,
            succeeded ? ticketPollDelay(ticket.status, 3000) : 3000,
            refresh,
          );
      }
    };
    void refresh();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [ticket.id, ticket.updatedAt, ticket.currentPlanId, ticket.status, tab]);
  useEffect(() => {
    setHistoryError('');
    setHistoryLoaded(false);
  }, [tab]);
  useEffect(() => {
    if (tab !== 'execution' && tab !== 'timeline') return;
    let disposed = false;
    const controller = new AbortController();
    const refresh = async () => {
      let succeeded = false;
      try {
        const [runs, events] = await Promise.all([
          api<Run[]>(`/api/tickets/${ticket.id}/runs`, 'GET', undefined, {
            signal: controller.signal,
          }),
          tab === 'timeline'
            ? api<WorkbenchEvent[]>(`/api/tickets/${ticket.id}/timeline`, 'GET', undefined, {
                signal: controller.signal,
              })
            : [],
        ]);
        if (!disposed) {
          succeeded = true;
          setRelated(runs);
          setTimeline(events);
          setHistoryError('');
          setHistoryLoaded(true);
        }
      } catch (error) {
        if (!disposed) setHistoryError(error instanceof Error ? error.message : '执行历史加载失败');
      } finally {
        if (!disposed && (!succeeded || !['DONE', 'CANCELLED'].includes(ticket.status)))
          schedulePoll(controller.signal, 2000, refresh);
      }
    };
    void refresh();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [tab, ticket.id, ticket.updatedAt, ticket.status, job?.status]);
  useEffect(() => {
    if (tab !== 'diff') return;
    let disposed = false;
    void api<{ diff: string; source?: string }>(`/api/tickets/${ticket.id}/diff`)
      .then((x) => {
        if (!disposed) {
          setDiff(x.diff);
          setDiffSource(x.source ?? 'WORKSPACE');
        }
      })
      .catch((error) => {
        if (!disposed) {
          setDiff(error instanceof Error ? error.message : 'Diff 加载失败');
          setDiffSource('');
        }
      });
    return () => {
      disposed = true;
    };
  }, [tab, ticket.id, ticket.updatedAt, job?.updatedAt]);
  const current = plans.find((p) => p.id === ticket.currentPlanId);
  const question = ticket.pendingQuestion;
  const [authorizing, setAuthorizing] = useState(false);
  const canPreauthorize =
    ticket.purpose === 'DEVELOPMENT' &&
    ticket.executionAuthorization === 'REQUIRES_APPROVAL' &&
    ['CREATED', 'ANALYZING', 'NEEDS_INFO', 'CHANGES_REQUESTED'].includes(ticket.status);
  const canRevise = ['AWAITING_APPROVAL', 'REVIEW', 'PLAN_READY', 'QUEUED', 'FAILED'].includes(
    ticket.status,
  );
  const [withdrawFeedbackId, setWithdrawFeedbackId] = useState<string | null>(null);
  const [withdrawing, setWithdrawing] = useState(false);
  useEffect(() => setWithdrawFeedbackId(null), [ticket.id]);
  const latestFeedback = discussion.findLast(
    (entry) => entry.kind === 'CHANGES_REQUESTED' && entry.status !== 'WITHDRAWN',
  );
  const canWithdraw =
    !!ticket.currentResultId &&
    [
      'CHANGES_REQUESTED',
      'AWAITING_APPROVAL',
      'PLAN_READY',
      'APPROVED',
      'QUEUED',
      'PAUSED',
      'FAILED',
    ].includes(ticket.status);
  const withdraw = async (feedbackId: string) => {
    setWithdrawing(true);
    try {
      await execute(async () => {
        await api(`/api/tickets/${ticket.id}/withdraw-changes`, 'POST', { feedbackId });
        setWithdrawFeedbackId(null);
        const [nextDiscussion, nextPlans] = await Promise.all([
          api<TicketDiscussionEntry[]>(`/api/tickets/${ticket.id}/discussion`),
          api<Plan[]>(`/api/tickets/${ticket.id}/plans`),
        ]);
        setDiscussion(nextDiscussion);
        setPlans(nextPlans);
      }, '修改意见已撤销，已恢复待验收');
    } finally {
      setWithdrawing(false);
    }
  };
  const post = async (revise: boolean) => {
    if (!feedback.trim() || sending || replyUploading) return;
    setSending(true);
    try {
      await execute(
        async () => {
          if (revise)
            await api(`/api/tickets/${ticket.id}/request-changes`, 'POST', {
              feedback: feedback.trim(),
              testScope: revisionScope,
            });
          else await api(`/api/tickets/${ticket.id}/comments`, 'POST', { body: feedback.trim() });
          setFeedback('');
          setPreview(false);
          setDiscussion(await api<TicketDiscussionEntry[]>(`/api/tickets/${ticket.id}/discussion`));
        },
        revise ? '修改意见已提交，Monitor 将回复并更新方案' : '评论已保存',
      );
    } finally {
      setSending(false);
    }
  };
  const date = (value: number) => formatDateTime(value);
  return (
    <section className="full-panel issue-detail">
      {withdrawFeedbackId && (
        <Modal
          title="撤销修改意见"
          close={() => {
            if (!withdrawing) setWithdrawFeedbackId(null);
          }}
        >
          <p>取消本轮返修并恢复上一次交付为待验收。工作区里的修改会保留。</p>
          <div className="modal-actions">
            <button
              className="button"
              disabled={withdrawing}
              onClick={() => setWithdrawFeedbackId(null)}
            >
              取消
            </button>
            <button
              className="button primary"
              disabled={withdrawing}
              onClick={() => void withdraw(withdrawFeedbackId)}
            >
              确认撤销
            </button>
          </div>
        </Modal>
      )}
      <button className="back-button" onClick={back}>
        Tickets <ChevronRight size={13} />
      </button>
      <div className="detail-heading">
        <div>
          <h2>
            {ticket.title}{' '}
            <span className="issue-number">
              <TicketNumber id={ticket.id} />
            </span>
          </h2>
          <div className="issue-meta">
            <Badge status={ticket.status} />
            <span>你于 {date(ticket.createdAt)} 创建</span>
            <span>{discussion.length} 条回复</span>
          </div>
        </div>
        <div className="ticket-development-actions">
          <TicketDevelopmentControls key={ticket.id} ticket={ticket} job={job} execute={execute} />
          {!['DONE', 'CANCELLED'].includes(ticket.status) && (
            <button
              className="button danger-ghost"
              onClick={() =>
                void execute(() => api(`/api/tickets/${ticket.id}/cancel`, 'POST', {}))
              }
            >
              {ticket.purpose === 'INTERACTION' && ticket.sourceActionId
                ? '取消提问及关联任务'
                : '取消 Ticket'}
            </button>
          )}
        </div>
      </div>
      <div className="detail-tabs" aria-label="Ticket 内容">
        {(
          [
            ['discussion', '讨论'],
            ['plan', '开发方案'],
            ['execution', '执行与测试'],
            ['diff', 'Git Diff'],
            ['timeline', '时间线'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            className={tab === id ? 'active' : ''}
            onClick={() => setTab(id)}
            aria-current={tab === id ? 'page' : undefined}
          >
            {label}
            {id === 'discussion' && <span>{discussion.length}</span>}
            {id === 'plan' && plans.length > 0 && <span>{plans.length}</span>}
          </button>
        ))}
      </div>
      <div className="issue-layout">
        <div className="issue-main">
          <TicketStudio key={ticket.id} pid={ticket.projectId} tid={ticket.id} />
          {tab === 'discussion' ? (
            <>
              <div className="issue-thread">
                <IssueComment author="USER" label="需求描述" createdAt={ticket.createdAt}>
                  <RenderMarkdown text={ticket.description} />
                </IssueComment>
                {discussionError && (
                  <div className="issue-load-error" role="alert">
                    讨论加载失败：{discussionError}。正在自动重试。
                  </div>
                )}
                {!loaded && !discussionError && (
                  <p className="issue-muted">
                    <Loader2 size={15} className="spin" />
                    正在加载讨论…
                  </p>
                )}
                {discussion.map((entry) => {
                  const plan = entry.planId ? plans.find((p) => p.id === entry.planId) : undefined;
                  return (
                    <IssueComment
                      key={entry.id}
                      author={entry.author}
                      createdAt={entry.createdAt}
                      label={
                        entry.kind === 'PLAN'
                          ? `方案回复 · v${entry.planVersion}`
                          : entry.kind === 'CHANGES_REQUESTED'
                            ? entry.status === 'WITHDRAWN'
                              ? '修改意见 · 已撤销'
                              : '修改意见'
                            : entry.kind === 'ANSWER'
                              ? '用户答复'
                              : entry.kind === 'EXECUTION'
                                ? entry.status === 'CONTINUED'
                                  ? '继续诊断'
                                  : '执行回复'
                                : entry.kind === 'ERROR'
                                  ? '执行异常'
                                  : '评论'
                      }
                      status={
                        entry.kind === 'EXECUTION' || entry.kind === 'ERROR'
                          ? entry.status
                          : undefined
                      }
                    >
                      {plan ? (
                        <>
                          <RenderMarkdown text={plan.summary} />
                          <details className="issue-plan-details">
                            <summary>展开完整方案 · v{plan.version}</summary>
                            <RenderMarkdown text={entry.body.slice(plan.summary.length)} />
                          </details>
                        </>
                      ) : (
                        <RenderMarkdown text={entry.body} />
                      )}
                      {canWithdraw && entry.id === latestFeedback?.id && (
                        <button
                          type="button"
                          className="text-button"
                          onClick={() => setWithdrawFeedbackId(entry.id)}
                        >
                          撤销修改意见
                        </button>
                      )}
                      {entry.kind === 'EXECUTION' && (
                        <button className="text-button" onClick={() => setTab('execution')}>
                          查看执行与测试 <ChevronRight size={13} />
                        </button>
                      )}
                    </IssueComment>
                  );
                })}
                {['ANALYZING', 'CHANGES_REQUESTED'].includes(ticket.status) && (
                  <div className="issue-pending">
                    <Loader2 size={16} className="spin" />
                    Monitor 正在分析，回复将自动显示在这里。
                  </div>
                )}
                {['IN_PROGRESS', 'QUEUED'].includes(ticket.status) && (
                  <div className="issue-pending">
                    <Activity size={16} />
                    {ticket.status === 'QUEUED' ? '开发任务已排队' : 'Developer 正在执行'}
                    ，完成后将回复结果。
                  </div>
                )}
              </div>
              {question && !question.resolved && ticket.status !== 'CANCELLED' && (
                <div className="question-card">
                  <h3>
                    <CircleHelp size={18} />
                    需要你的答复
                  </h3>
                  <RenderMarkdown
                    text={String(
                      question.params.question ?? JSON.stringify(question.params, null, 2),
                    )}
                  />
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (answerUploading) return;
                      void execute(async () => {
                        await api(`/api/tickets/${ticket.id}/respond`, 'POST', {
                          questionId: question.id,
                          answer,
                        });
                        setAnswer('');
                      }, '答复已保存，执行状态将自动更新');
                    }}
                  >
                    <textarea
                      onPaste={answerPaste.onPaste}
                      aria-label="Ticket 答复"
                      value={answer}
                      onChange={(e) => setAnswer(e.target.value)}
                      required
                      placeholder="填写答复；审批问题可填写“同意”或“拒绝”"
                    />
                    {question.method === 'item/tool/call' && (
                      <AttachmentPicker
                        ref={answerPaste.picker}
                        key={question.id}
                        projectId={ticket.projectId}
                        onUploading={setAnswerUploading}
                        onInsert={(link) =>
                          setAnswer((text) => [text.trimEnd(), link].filter(Boolean).join('\n\n'))
                        }
                      />
                    )}
                    <button className="button primary" disabled={answerUploading}>
                      提交答复
                    </button>
                  </form>
                </div>
              )}
              <form
                className="issue-composer"
                onSubmit={(e) => {
                  e.preventDefault();
                  void post(false);
                }}
              >
                <h3>
                  <MessageSquare size={17} />
                  参与讨论
                </h3>
                <div className="issue-composer-tabs">
                  <button
                    type="button"
                    className={!preview ? 'active' : ''}
                    onClick={() => setPreview(false)}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className={preview ? 'active' : ''}
                    onClick={() => setPreview(true)}
                  >
                    预览
                  </button>
                  <span>支持 Markdown 和粘贴图片</span>
                </div>
                {preview ? (
                  <div className="issue-comment-preview">
                    <RenderMarkdown text={feedback || '尚未填写内容。'} />
                  </div>
                ) : (
                  <textarea
                    onPaste={replyPaste.onPaste}
                    aria-label="Ticket 修改意见"
                    placeholder="留下评论，或告诉 Monitor 需要如何修改方案…"
                    value={feedback}
                    onChange={(e) => setFeedback(e.target.value)}
                    maxLength={10000}
                  />
                )}
                <p>
                  发表评论仅记录讨论；提交修改意见会由 Monitor 回复并修订方案。
                  {!canRevise && '当前状态暂不能修订方案。'}
                </p>
                {canRevise && feedback.trim() && (
                  <div role="group" aria-label="提交修改意见时使用">
                    <RegressionScope
                      ticket
                      value={revisionScope}
                      onChange={setRevisionScope}
                      disabled={sending}
                    />
                  </div>
                )}
                <AttachmentPicker
                  ref={replyPaste.picker}
                  key={ticket.id}
                  projectId={ticket.projectId}
                  disabled={sending}
                  onUploading={setReplyUploading}
                  onInsert={(link) =>
                    setFeedback((text) => [text.trimEnd(), link].filter(Boolean).join('\n\n'))
                  }
                />
                <div className="issue-composer-actions">
                  <button
                    className="button"
                    disabled={sending || replyUploading || !feedback.trim()}
                  >
                    发表评论
                  </button>
                  <button
                    type="button"
                    className="button primary"
                    disabled={sending || replyUploading || !feedback.trim() || !canRevise}
                    onClick={() => void post(true)}
                  >
                    {sending ? <Loader2 size={14} className="spin" /> : <Send size={14} />}
                    提交修改意见
                  </button>
                </div>
              </form>
            </>
          ) : tab === 'plan' ? (
            <>
              {current ? (
                <TicketPlanContent plan={current} />
              ) : (
                <Empty
                  icon={Search}
                  title={ticket.status === 'ANALYZING' ? 'Monitor 正在分析项目' : '尚无开发方案'}
                >
                  {ticket.purpose === 'INTERACTION'
                    ? '此 Ticket 仅用于执行交互，不进入开发队列。'
                    : '分析完成后，方案会显示在这里。'}
                </Empty>
              )}
              {plans.length > 1 && (
                <details className="history-plans">
                  <summary>查看历史方案（{plans.length - 1} 个版本）</summary>
                  {plans
                    .filter((p) => p.id !== current?.id)
                    .map((p) => (
                      <div key={p.id}>
                        <TicketPlanContent plan={p} />
                      </div>
                    ))}
                </details>
              )}
            </>
          ) : tab === 'execution' ? (
            <>
              <JobControls job={job} snapshot={snapshot} execute={execute} />
              {historyError && (
                <p className="execution-log-error" role="alert">
                  执行历史加载失败：{historyError}。正在自动重试。
                </p>
              )}
              {!historyLoaded && !historyError ? (
                <p className="muted">正在加载执行历史…</p>
              ) : (
                <RunList jobs={snapshot.jobs} runs={related} />
              )}
            </>
          ) : tab === 'diff' ? (
            <>
              {diffSource === 'FIXED_RESULT' && (
                <p className="muted">以下为固定 Git 成果的历史 Diff。</p>
              )}
              <Diff text={diff} />
            </>
          ) : (
            <>
              {historyError && (
                <p className="execution-log-error" role="alert">
                  时间线加载失败：{historyError}。正在自动重试。
                </p>
              )}
              {!historyLoaded && !historyError ? (
                <p className="muted">正在加载时间线…</p>
              ) : (
                <Timeline events={timeline} runs={related} />
              )}
            </>
          )}
        </div>
        <aside className="issue-sidebar" aria-label="Ticket 信息">
          {['REVIEW', 'DONE'].includes(ticket.status) &&
            isReleaseRepair(ticket.title + ' ' + ticket.description) && (
              <section className="release-handoff">
                <h3>远端发布验证</h3>
                <p>
                  验收会合入本地默认分支，不会自动推送。合入后请在
                  <a className="text-link" href={`/projects/${snapshot.project.id}/code`}>
                    代码页
                  </a>
                  核对待推送提交。推送后检查对应的发布任务、线上版本和受影响资源。
                </p>
              </section>
            )}
          <DeploymentPanel
            project={snapshot.project}
            ticket={ticket}
            deploymentReview={deploymentReview}
            onReady={setDeploymentReady}
            workspaceActive={!workspace?.resourceStatus || workspace.resourceStatus === 'ACTIVE'}
          />
          {ticket.status === 'REVIEW' && (
            <BatchButton
              key={ticket.id}
              snapshot={snapshot}
              review={deploymentReview}
              execute={execute}
            />
          )}
          <TicketAcceptance
            batchMember={!!deploymentReview?.batch?.inputs[ticket.id] && ticket.status === 'REVIEW'}
            ticket={ticket}
            project={snapshot.project}
            ready={deploymentReady && !dependencyStale}
            accept={(resultId, deploymentId) =>
              execute(
                () =>
                  api(`/api/tickets/${ticket.id}`, 'PATCH', {
                    status: 'DONE',
                    resultId,
                    deploymentId,
                  }),
                '验收确认已提交',
              )
            }
          />
          <TicketDependencies
            ticket={ticket}
            tickets={snapshot.tickets}
            locked={Boolean(workspace)}
            onStale={setDependencyStale}
          />
          <section>
            <h3>开发授权</h3>
            <p className="issue-auth">
              <ShieldCheck size={16} />
              {ticket.executionAuthorization === 'AUTHORIZED' ? 'Ticket 已授权' : '等待用户授权'}
            </p>
            <p className="issue-muted">
              {ticket.executionAuthorization === 'AUTHORIZED'
                ? '当前 Ticket 可按方案进入开发队列。'
                : canPreauthorize
                  ? '提前授权后，方案生成且依赖就绪时自动开始开发。'
                  : '方案分析完成后，由你明确批准开发。'}
            </p>
            {ticket.status === 'AWAITING_APPROVAL' && current ? (
              <RegressionScope ticket value={approvalScope} onChange={setApprovalScope} />
            ) : (
              ticket.purpose === 'DEVELOPMENT' && (
                <p>回归范围 · {regressionScopeLabels[ticket.testScope ?? 'TARGETED']}</p>
              )
            )}
            {canPreauthorize && (
              <button
                className="button primary"
                disabled={authorizing}
                onClick={async () => {
                  setAuthorizing(true);
                  try {
                    await execute(
                      () =>
                        api(`/api/tickets/${ticket.id}`, 'PATCH', {
                          executionAuthorization: 'AUTHORIZED',
                        }),
                      '已授权开发',
                    );
                  } finally {
                    setAuthorizing(false);
                  }
                }}
              >
                <Check size={16} />
                提前授权开发
              </button>
            )}
            {ticket.status === 'AWAITING_APPROVAL' && current && (
              <button
                className="button primary"
                onClick={() =>
                  void execute(
                    () =>
                      api(`/api/tickets/${ticket.id}/approve`, 'POST', {
                        planId: current.id,
                        testScope: approvalScope,
                      }),
                    '已授权并入队',
                  )
                }
              >
                <Check size={16} />
                批准并执行
              </button>
            )}
          </section>
          <section>
            <h3>当前方案</h3>
            {current ? (
              <button className="issue-plan-link" onClick={() => setTab('plan')}>
                <Layers3 size={16} />
                开发方案 v{current.version}
                <ChevronRight size={14} />
              </button>
            ) : (
              <p>尚无方案</p>
            )}
            <p className="issue-muted">
              Monitor · 分析与方案
              <br />
              Developer · 开发与验证
            </p>
          </section>
          <section>
            <h3>开发工作区</h3>
            {workspace ? (
              <>
                <p>
                  <GitBranch size={14} />
                  <code>{workspace.branch}</code>
                </p>
                <code className="issue-path">{workspace.path}</code>
              </>
            ) : (
              <p className="issue-muted">开发时自动准备</p>
            )}
          </section>
          <section>
            <h3>执行状态</h3>
            {job ? (
              <button className="issue-plan-link" onClick={() => setTab('execution')}>
                <Badge status={job.status} />
                <ChevronRight size={14} />
              </button>
            ) : (
              <p className="issue-muted">暂无开发任务</p>
            )}
            {['BLOCKED', 'FAILED', 'NEEDS_INFO'].includes(ticket.status) &&
              ticket.purpose === 'DEVELOPMENT' &&
              !question &&
              !job && (
                <button
                  className="button"
                  onClick={() =>
                    void execute(() => api(`/api/tickets/${ticket.id}/analyze`, 'POST', {}))
                  }
                >
                  <RefreshCw size={15} />
                  重新分析
                </button>
              )}
          </section>
        </aside>
      </div>
    </section>
  );
}
function IssueComment({
  author,
  label,
  createdAt,
  status,
  children,
}: {
  author: TicketDiscussionEntry['author'];
  label: string;
  createdAt: number;
  status?: string;
  children: ReactNode;
}) {
  const name =
    author === 'USER'
      ? '你'
      : author === 'MONITOR'
        ? 'Monitor'
        : author === 'DEVELOPER'
          ? 'Developer'
          : '系统';
  return (
    <article className={`issue-comment issue-comment-${author.toLowerCase()}`}>
      <div className={`issue-avatar issue-avatar-${author.toLowerCase()}`} aria-hidden="true">
        {author === 'USER' ? '你' : author === 'MONITOR' ? 'M' : author === 'DEVELOPER' ? 'D' : 'S'}
      </div>
      <div className="issue-comment-card">
        <header>
          <strong>{name}</strong>
          {author !== 'USER' && <span className="issue-agent-tag">Agent</span>}
          <span className="issue-comment-kind">{label}</span>
          <time dateTime={new Date(createdAt).toISOString()}>{formatDateTime(createdAt)}</time>
          {status && <Badge status={status} />}
        </header>
        <div className="issue-comment-body">{children}</div>
      </div>
    </article>
  );
}
function TicketPlanContent({ plan }: { plan: Plan }) {
  return (
    <div className="issue-plan-content">
      <div className="plan-heading">
        <h3>
          <Layers3 size={18} />
          开发方案 <span className="subtle-tag">v{plan.version}</span>
        </h3>
        <Badge status={plan.status} />
      </div>
      <RenderMarkdown text={plan.summary} />
      <ol className="plan-steps">
        {plan.steps.map((step, i) => (
          <li key={i}>
            <span>{i + 1}</span>
            <RenderMarkdown text={step} />
          </li>
        ))}
      </ol>
      {plan.affectedFiles.length > 0 && (
        <div className="files-box">
          <h4>涉及文件</h4>
          {plan.affectedFiles.map((f) => (
            <code key={f}>
              <FileCode2 size={14} />
              {f}
            </code>
          ))}
        </div>
      )}
      {plan.risks.length > 0 && (
        <div className="risk-box">
          <h4>实施注意事项</h4>
          <ul>
            {plan.risks.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
function Diff({ text }: { text: string }) {
  return text ? (
    <pre className="diff-code">
      {text.split('\n').map((line, i) => (
        <div
          key={i}
          className={
            line.startsWith('+') && !line.startsWith('+++')
              ? 'added'
              : line.startsWith('-') && !line.startsWith('---')
                ? 'removed'
                : line.startsWith('@@')
                  ? 'hunk'
                  : ''
          }
        >
          {line || ' '}
        </div>
      ))}
    </pre>
  ) : (
    <Empty icon={GitCompareArrows} title="还没有代码差异">
      执行后将在这里显示相对 Base Commit 的完整改动。
    </Empty>
  );
}
function Timeline({ events, runs }: { events: Snapshot['events']; runs: Run[] }) {
  events = events.filter((event) => !event.type.startsWith('resource.'));
  const titles: Record<string, string> = {
    'ticket.created': '创建 Ticket',
    'ticket.changes_requested': '用户提交修改意见',
    'ticket.revision_withdrawn': '用户撤销修改意见',
    'ticket.changes_withdrawn': '已撤销的修改意见',
    'ticket.comment': '用户发表评论',
    'ticket.acceptance_queued': '验收提交已排队',
    'ticket.acceptance_failed': '验收提交失败',
    'ticket.integration_queued': '主分支合入已排队',
    'ticket.integrated': '成果已合入默认分支',
    'ticket.integration_failed': '主分支合入失败',
    'ticket.preparation_queued': '同步与重新验证已排队',
    'ticket.authorization_revoked': '撤销开发授权',
    'queue.updated': '更新执行队列',
    'job.started': '开始执行任务',
    'job.diagnosing': '继续诊断技术故障',
    'job.recovering': 'Runtime 异常，正在自动恢复',
    'job.recovered': '任务已自动恢复',
    'job.interrupting': '请求中断任务',
    'job.paused': '任务已暂停',
    'job.resumed': '任务已恢复',
    'ticket.answered': '用户已答复',
    'ticket.answer_resume_failed': '答复已保存，恢复执行需要处理',
    'job.cancelled': '取消任务',
    'job.completed': '开发完成，等待验收',
    'job.failed': '任务执行失败',
    'job.blocked': '任务需要处理',
    'workspace.locked': '准备开发工作区',
    'workspace.unlocked': '释放工作区占用',
  };
  const states: Record<string, string> = {
    ANALYZING: 'Monitor 开始分析',
    AWAITING_APPROVAL: '方案已生成，等待开发授权',
    QUEUED: '方案已批准，任务已排队',
    DONE: '用户已验收完成',
    CANCELLED: 'Ticket 已取消',
    BLOCKED: '等待用户处理',
    IN_PROGRESS: '继续执行任务',
  };
  return (
    <div className="timeline execution-timeline">
      {events.length ? (
        events.map((e) => {
          const run = runs.find((r) => r.id === e.payload.runId);
          const title =
            e.type === 'ticket.updated'
              ? (states[String(e.payload.status)] ?? '更新 Ticket')
              : e.type === 'run.updated'
                ? `${run?.role ?? 'Agent'} 执行${['completed', 'COMPLETED'].includes(String(e.payload.status)) ? '结束' : `状态：${labels[String(e.payload.status).toUpperCase()] ?? String(e.payload.status ?? '更新')}`}`
                : (titles[e.type] ?? e.type);
          return (
            <div key={e.id}>
              <span className="timeline-dot" />
              <div>
                <strong>{title}</strong>
                <small>{formatDateTime(e.createdAt)}</small>
                {typeof e.payload.feedback === 'string' && <p>{e.payload.feedback}</p>}
                {typeof e.payload.reason === 'string' && <p>{e.payload.reason}</p>}
                {e.type === 'ticket.answered' && (
                  <div className="timeline-answer">
                    {typeof e.payload.question === 'string' && (
                      <RenderMarkdown text={`**问题**\n\n${e.payload.question}`} />
                    )}
                    {typeof e.payload.answer === 'string' && (
                      <RenderMarkdown text={`**答复**\n\n${e.payload.answer}`} />
                    )}
                  </div>
                )}
                {e.payload.error != null && <p className="error-text">{String(e.payload.error)}</p>}
                {typeof e.payload.runId === 'string' && <code>Run {short(e.payload.runId)}</code>}
              </div>
            </div>
          );
        })
      ) : (
        <Empty title="暂无事件" />
      )}
    </div>
  );
}
function RunList({
  runs,
  jobs,
  newestFirst = false,
}: {
  runs: Run[];
  jobs: Job[];
  newestFirst?: boolean;
}) {
  const deploying = new Set(
    jobs.filter((j) => j.deployment?.status === 'RUNNING').map((j) => j.deployment!.runId),
  );
  const chronologicalRuns = [...runs].sort(
    (a, b) => a.startedAt - b.startedAt || a.createdAt - b.createdAt,
  );
  const latestDeveloper = chronologicalRuns.findLast((run) => run.role === 'DEVELOPER');
  return chronologicalRuns.length ? (
    <div className="run-list">
      {(newestFirst ? runs : chronologicalRuns).map((r) => (
        <div className="run-card" key={r.id}>
          <div className="run-heading">
            <div>
              <Terminal size={17} />
              <strong>{r.role}</strong>
              <code>{short(r.id)}</code>
            </div>
            <Badge status={deploying.has(r.id) ? 'DEPLOYING' : r.status} />
          </div>
          <div className="run-metadata">
            <span>{formatDateTime(r.startedAt)}</span>
            {r.finishedAt && <span>{Math.round((r.finishedAt - r.startedAt) / 1000)} 秒</span>}
            {r.resumeContext?.independentReview === true ? (
              <span>独立只读复核</span>
            ) : (
              typeof r.resumeContext?.diagnosticRound === 'number' && (
                <span>继续执行 · 第 {r.resumeContext.diagnosticRound} 轮</span>
              )
            )}
            {typeof r.resumeContext?.reasoningEffort === 'string' && (
              <span>推理强度 {r.resumeContext.reasoningEffort}</span>
            )}
            {r.threadId && <span>Thread {short(r.threadId)}</span>}
          </div>
          {r.error && (
            <div className="inline-error">
              {r.error.startsWith('任务仍有后台进程，保留工作区锁')
                ? '上次收尾检测到后台进程，旧版本未记录进程明细'
                : r.error}
            </div>
          )}
          <CleanupDetails run={r} />
          <RunActivity
            key={r.id}
            run={deploying.has(r.id) ? { ...r, status: 'DEPLOYING' } : r}
            initiallyOpen={
              r.id === latestDeveloper?.id ||
              ['STARTING', 'RUNNING', 'WAITING_USER'].includes(r.status)
            }
          />
          <TestCoverageReport run={r} />
          {r.report ? (
            <>
              {typeof r.report.summary === 'string' && (
                <RenderMarkdown text={r.report.summary} className="run-summary" />
              )}
              {typeof r.report.continuationReason === 'string' && (
                <p className="info-box">{r.report.continuationReason}</p>
              )}
              {Array.isArray(r.report.diagnostics) && r.report.diagnostics.length > 0 && (
                <details className="run-diagnostics">
                  <summary>诊断记录</summary>
                  <ul>
                    {r.report.diagnostics
                      .filter((entry): entry is string => typeof entry === 'string')
                      .map((entry, index) => (
                        <li key={index}>{entry}</li>
                      ))}
                  </ul>
                </details>
              )}
              {Array.isArray(r.report.tests) && (
                <div className="test-results">
                  {(r.report.tests as { command: string; result: string; details: string }[]).map(
                    (test, i) => (
                      <div key={i}>
                        <Badge status={test.result} />
                        <code>{test.command}</code>
                        <p>{test.details}</p>
                      </div>
                    ),
                  )}
                </div>
              )}
            </>
          ) : (
            <p className="muted run-report-status">
              {runIsActive(r.status)
                ? '等待最终报告，过程回复见上方执行记录。'
                : '未记录最终报告，可查看执行过程。'}
            </p>
          )}
          {r.resumeContext && <RunContext run={r} />}
        </div>
      ))}
    </div>
  ) : (
    <Empty icon={Terminal} title="尚无执行记录">
      Agent 开始工作后，这里会保留每次 Run 的输出、测试和日志。
    </Empty>
  );
}
function CleanupDetails({ run }: { run: Run }) {
  const record = run.resumeContext?.cleanup as CleanupRecord | undefined;
  const source = run.resumeContext?.finalizedFrom;
  if (!record && !source) return null;
  return (
    <section className="test-coverage" aria-label="收尾记录">
      {typeof source === 'string' && (
        <p>
          继续收尾 · {short(source)} ·{' '}
          {run.resumeContext?.revalidate ? '核对改动并补验' : '复用已保存报告'}
        </p>
      )}
      {record && (
        <>
          <strong>
            后台进程 ·{' '}
            {
              {
                WAITING: '等待退出',
                CLEARED: '已清理',
                BLOCKED: '未确认退出',
                CHANGED: '工作区变化待核对',
              }[record.state]
            }
          </strong>
          <span className="muted"> {formatDateTime(record.checkedAt)}</span>
          {!record.processes.length && <p>未能获取终端清单</p>}
          {record.processes.map((p, i) => (
            <p key={i}>
              <code>{p.command}</code> · PID {p.pid ?? '未知'} ·{' '}
              {p.durationMs === null ? '时长未知' : Math.round(p.durationMs / 1000) + ' 秒'} ·{' '}
              {
                {
                  WAITING: '等待退出',
                  EXITED: '自行退出',
                  TERMINATED: '已终止并复查',
                  PROTECTED: '未授权清理，已保留',
                  UNCONFIRMED: '未确认退出',
                }[p.result]
              }
            </p>
          ))}
        </>
      )}
    </section>
  );
}

function FinalizeButton({
  job,
  execute,
  disabled,
}: {
  job: Job;
  execute: Execute;
  disabled: boolean;
}) {
  const [review, setReview] = useState(''),
    [busy, setBusy] = useState(false);
  if (!job.finalizeRunId || !['FAILED', 'BLOCKED'].includes(job.status)) return null;
  async function finish(confirmChanged = false) {
    setBusy(true);
    try {
      await execute(async () => {
        try {
          await api(`/api/projects/${job.projectId}/jobs/${job.id}/finalize`, 'POST', {
            runId: job.finalizeRunId,
            confirmChanged,
          });
          setReview('');
        } catch (e) {
          if (
            !confirmChanged &&
            e instanceof ApiError &&
            ['WORKSPACE_CHANGED', 'RECOVERY_REVIEW_REQUIRED'].includes(e.code)
          ) {
            setReview(e.message + '。确认后仅核对现有成果并按原范围补验，不重新开发。');
            return;
          }
          throw e;
        }
      });
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button
        className="button primary"
        disabled={disabled || busy}
        onClick={() => void finish()}
        title="复用完成报告，继续原验收流程和已配置的本地部署"
      >
        继续收尾
      </button>
      {review && (
        <JobDiffDialog
          job={job}
          title="核对后继续收尾"
          message={review}
          close={() => setReview('')}
          resume={() => void finish(true)}
          resumeLabel="确认并补验"
          busy={busy}
        />
      )}
    </>
  );
}

function JobDiffDialog({
  job,
  title = '工作区 Diff',
  message,
  close,
  resume,
  busy = false,
  resumeLabel = '恢复任务',
}: {
  job: Job;
  title?: string;
  message?: string;
  close: () => void;
  resume: () => void;
  busy?: boolean;
  resumeLabel?: string;
}) {
  const [diff, setDiff] = useState<string | null>(null),
    [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api<{ diff: string }>(
      `/api/${job.jobType === 'TICKET' ? 'tickets' : 'actions'}/${job.targetId}/diff`,
      'GET',
      undefined,
      { signal: controller.signal },
    )
      .then((value) => {
        if (!controller.signal.aborted) setDiff(value.diff);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Diff 加载失败');
      });
    return () => controller.abort();
  }, [job.jobType, job.targetId]);
  return (
    <Modal
      title={title}
      close={() => {
        if (!busy) close();
      }}
    >
      {message && <p>{message}</p>}
      <p>已有修改会保留，可查看当前工作区差异后继续任务。</p>
      {error ? (
        <p className="inline-error">{error}</p>
      ) : diff === null ? (
        <p className="muted">正在加载工作区差异…</p>
      ) : (
        <Diff text={diff} />
      )}
      <div className="modal-actions">
        <button
          className="button primary"
          disabled={busy || diff === null || !!error}
          onClick={resume}
        >
          {resumeLabel}
        </button>
      </div>
    </Modal>
  );
}
function TicketDevelopmentControls({
  ticket,
  job,
  execute,
}: {
  ticket: Ticket;
  job?: Job;
  execute: Execute;
}) {
  const [busy, setBusy] = useState(false),
    [showDiff, setShowDiff] = useState(false),
    [review, setReview] = useState('');
  if (
    !job ||
    ticket.purpose !== 'DEVELOPMENT' ||
    ['DONE', 'CANCELLED', 'REVIEW'].includes(ticket.status)
  )
    return null;
  const pauseable = ['PENDING', 'CLAIMED', 'RUNNING', 'BLOCKED', 'INTERRUPTING'].includes(
    job.status,
  );
  const resumable =
    job.error !== '等待人工协作' && ['PAUSED', 'BLOCKED', 'FAILED'].includes(job.status);
  const resume = async (confirmChanged = false) => {
    setBusy(true);
    try {
      await execute(async () => {
        try {
          await api(`/api/tickets/${ticket.id}/resume`, 'POST', { confirmChanged });
          setShowDiff(false);
          setReview('');
        } catch (error) {
          if (
            error instanceof ApiError &&
            ['WORKSPACE_CHANGED', 'RECOVERY_REVIEW_REQUIRED'].includes(error.code)
          ) {
            setReview(error.message);
            setShowDiff(true);
          }
          throw error;
        }
      }, '开发任务已继续排队');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {pauseable && (
        <button
          className="button"
          disabled={busy || !job.interruptible || job.status === 'INTERRUPTING'}
          title={!job.interruptible ? '当前发布阶段不可安全暂停' : '保留开发授权、工作区和已有修改'}
          onClick={async () => {
            setBusy(true);
            try {
              await execute(
                () => api(`/api/tickets/${ticket.id}/pause`, 'POST', {}),
                '已请求暂停，确认执行停止后保留现场',
              );
            } finally {
              setBusy(false);
            }
          }}
        >
          <Pause size={14} />
          {job.status === 'INTERRUPTING' ? '正在暂停…' : '暂停开发'}
        </button>
      )}
      {resumable && (
        <>
          <button
            className="button"
            disabled={busy}
            onClick={() => {
              setReview('');
              setShowDiff(true);
            }}
          >
            <GitCompareArrows size={14} />
            查看 Diff
          </button>
          <FinalizeButton
            job={job}
            execute={execute}
            disabled={busy || ticket.executionAuthorization !== 'AUTHORIZED'}
          />
          <button
            className={job.finalizeRunId ? 'button' : 'button primary'}
            disabled={busy || ticket.executionAuthorization !== 'AUTHORIZED'}
            onClick={() => void resume()}
          >
            <Play size={14} />
            {job.status === 'PAUSED' ? '继续开发' : '恢复开发'}
          </button>
        </>
      )}
      {job.status === 'FAILED' && job.error?.includes('成果尚未包含最新') && (
        <span className="muted ticket-paused-hint">
          恢复开发将自动同步主分支，按原回归范围验证后重新部署
        </span>
      )}
      {job.status === 'PAUSED' && (
        <span className="muted ticket-paused-hint">
          {job.error === '等待人工协作' ? '等待人工协作，提交后自动继续' : '进度已保留，等待继续'}
        </span>
      )}
      {showDiff && (
        <JobDiffDialog
          job={job}
          title={review ? '核对后继续开发' : '工作区 Diff'}
          message={review}
          close={() => setShowDiff(false)}
          busy={busy}
          resumeLabel="确认并继续开发"
          resume={() => void resume(true)}
        />
      )}
    </>
  );
}
function JobControls({
  job,
  snapshot,
  execute,
}: {
  job?: Job;
  snapshot: Snapshot;
  execute: Execute;
}) {
  const [openBatch, setOpenBatch] = useState(false),
    [showDiff, setShowDiff] = useState(false),
    [review, setReview] = useState(''),
    [busy, setBusy] = useState(false);
  if (!job) return null;
  const projectId = snapshot.project.id;
  const batch =
    job.jobType === 'ACTION' && snapshot.actions.find((a) => a.id === job.targetId)?.reviewBatch;
  const reselect =
    batch &&
    (job.deployment ||
      (job.status === 'FAILED' &&
        (!batch.commit ||
          snapshot.actions.find((a) => a.reviewBatch)?.id !== job.targetId ||
          !snapshot.workspaces.some(
            (w) => w.id === job.workspaceId && w.resourceStatus === 'ACTIVE',
          ) ||
          Object.entries(batch.inputs).some(
            ([id, result]) =>
              !snapshot.tickets.some(
                (t) => t.id === id && t.status === 'REVIEW' && t.currentResultId === result,
              ),
          ))));
  const endpoint = `/api/projects/${projectId}/jobs/${job.id}`;
  const resume = async (confirmChanged = false) => {
    setBusy(true);
    try {
      await execute(async () => {
        try {
          await api(`${endpoint}/resume`, 'POST', { confirmChanged });
          setShowDiff(false);
          setReview('');
        } catch (error) {
          if (
            batch &&
            error instanceof ApiError &&
            ['BATCH_RETRY', 'BATCH_CHANGED', 'RESULT_CHANGED', 'REVIEW_LOCKED'].includes(error.code)
          )
            setOpenBatch(true);
          if (
            error instanceof ApiError &&
            ['WORKSPACE_CHANGED', 'RECOVERY_REVIEW_REQUIRED'].includes(error.code)
          ) {
            setReview(error.message);
            setShowDiff(true);
          }
          throw error;
        }
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="job-controls">
      <div>
        <code>{short(job.id)}</code>
        <Badge status={job.status} />
        <span className="subtle-tag">{job.executionMode}</span>
      </div>
      {job.error === '等待人工协作' ? (
        <a className="button" href={'/projects/' + job.projectId + '/tickets/' + job.targetId}>
          等待人工协作 · 打开工作集
        </a>
      ) : (
        job.error && <p className="error-text">{job.error}</p>
      )}
      {(job.error?.includes('后台进程') || job.finalizeRunId) && (
        <p className="muted">
          {job.lockHeld ? '工作区锁仍保留' : '当前任务未持有工作区锁'}
          {job.finalizeRunId ? ' · 已保留完成报告。继续收尾会按原配置执行验收和本地部署。' : ''}
        </p>
      )}
      <div>
        {['PENDING', 'RUNNING', 'CLAIMED', 'BLOCKED', 'INTERRUPTING'].includes(job.status) && (
          <button
            className="button"
            disabled={busy || !job.interruptible || job.status === 'INTERRUPTING'}
            onClick={() => void execute(() => api(`${endpoint}/pause`, 'POST', {}))}
          >
            <Pause size={14} />
            {job.status === 'INTERRUPTING' ? '正在暂停…' : '暂停任务'}
          </button>
        )}
        {job.error !== '等待人工协作' && ['PAUSED', 'BLOCKED', 'FAILED'].includes(job.status) && (
          <>
            <button
              className="button"
              disabled={busy}
              onClick={() => {
                setReview('');
                setShowDiff(true);
              }}
            >
              <GitCompareArrows size={14} />
              查看 Diff
            </button>
            {batch && (
              <button className="button" onClick={() => setOpenBatch(true)}>
                <Layers3 size={14} />
                重新选择集成成果
              </button>
            )}
            {!reselect && (
              <>
                <FinalizeButton job={job} execute={execute} disabled={busy} />
                <button
                  className={job.finalizeRunId ? 'button' : 'button primary'}
                  disabled={busy}
                  onClick={() => void resume()}
                >
                  <Play size={14} />
                  {batch ? '继续原批次' : '恢复任务'}
                </button>
              </>
            )}
          </>
        )}
        {!terminal(job.status) && (
          <button
            className="button danger-ghost"
            disabled={busy}
            onClick={() => void execute(() => api(`${endpoint}/cancel`, 'POST', {}))}
          >
            取消任务
          </button>
        )}
      </div>
      {openBatch && (
        <RecoveryBatchPanel
          snapshot={snapshot}
          execute={execute}
          close={() => setOpenBatch(false)}
        />
      )}
      {showDiff && (
        <JobDiffDialog
          job={job}
          message={review}
          close={() => setShowDiff(false)}
          busy={busy}
          resume={() => void resume(true)}
        />
      )}
    </div>
  );
}
function RecoveryBatchPanel({
  snapshot,
  execute,
  close,
}: {
  snapshot: Snapshot;
  execute: Execute;
  close: () => void;
}) {
  const review = useDeploymentReview(snapshot.project);
  return (
    <Modal title="集成验收" close={close}>
      <BatchPanel
        snapshot={snapshot}
        review={review}
        updated={() => execute(async () => {}, '')}
        close={close}
      />
    </Modal>
  );
}
function ActionsPanel({
  snapshot,
  selectedId,
  execute,
  navigate,
  create,
}: {
  snapshot: Snapshot;
  selectedId?: string;
  execute: Execute;
  navigate: (id?: string) => void;
  create: () => void;
}) {
  const pager = usePagedRows(snapshot.actions, 'Action', snapshot.project.id, 20);
  const action = snapshot.actions.find((a) => a.id === selectedId),
    [tab, setTab] = useState('execution'),
    [diff, setDiff] = useState('');
  useEffect(() => {
    if (action && tab === 'diff')
      void api<{ diff: string }>(`/api/actions/${action.id}/diff`).then((x) => setDiff(x.diff));
  }, [action?.id, action?.status, tab]);
  if (action) {
    const job = snapshot.jobs
      .filter((j) => j.jobType === 'ACTION' && j.targetId === action.id)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    return (
      <section className="full-panel">
        <button className="back-button" onClick={() => navigate()}>
          Actions <ChevronRight size={13} />
        </button>
        <div className="detail-heading">
          <h2>
            维护 Action{' '}
            <span className="issue-number">
              <ActionNumber id={action.id} />
            </span>
          </h2>
          <Badge status={action.status} />
        </div>
        <RenderMarkdown text={action.description} />
        <div className="action-meta">
          <span className="subtle-tag">{action.type}</span>
          <span className="subtle-tag">{action.executionMode}</span>
          <span className="subtle-tag">
            {action.integrationContext ? '回归范围：' : '验证范围：'}
            {action.deploymentOnly
              ? '部署配方验证（程序执行）'
              : action.testScope
                ? (action.integrationContext ? regressionScopeLabels : scopeLabels)[
                    action.testScope
                  ]
                : '原任务要求'}
          </span>
          <code>
            {snapshot.workspaces.find((w) => w.id === action.workspaceId)?.path ??
              '准备独立 Worktree'}
          </code>
        </div>
        {action.reviewBatch && (
          <div className="info-box">
            集成验收 · {Object.keys(action.reviewBatch.inputs).length} 个 Ticket
            {action.reviewBatch.incremental && (
              <div>
                增量集成 · 复用 A-
                {action.reviewBatch.incremental.actionId.slice(0, 8).toUpperCase()} · 本次变更{' '}
                {action.reviewBatch.incremental.changed
                  .map((id) => 'T-' + id.slice(0, 8).toUpperCase())
                  .join('、')}
              </div>
            )}
            {action.reviewBatch.repaired && ' · 已启动自动修复'}
            {!!action.reviewBatch.resolvedFiles?.length && (
              <details>
                <summary>已处理 {action.reviewBatch.resolvedFiles.length} 个冲突文件</summary>
                {action.reviewBatch.resolvedFiles.map((file) => (
                  <div key={file}>
                    <code>{file}</code>
                  </div>
                ))}
              </details>
            )}
            <p>工作台仅在独立工作区合并、验证和部署。验收通过后才会合入主分支。</p>
          </div>
        )}
        {action.validationOnly && !action.reviewBatch && (
          <p className="info-box">
            此 Action 仅验证预览的源码版本，不重复原操作，也不提交、推送或部署。
          </p>
        )}
        {!action.validationOnly &&
          !action.deploymentOnly &&
          action.executionMode !== 'READ_ONLY' &&
          action.testScope !== 'FULL' &&
          ['COMPLETED', 'FAILED', 'CANCELLED'].includes(action.status) && (
            <FullValidationControl
              key={action.id}
              action={action}
              execute={execute}
              navigate={navigate}
            />
          )}
        {action.interactionTicketId &&
          snapshot.tickets.some(
            (t) =>
              t.id === action.interactionTicketId &&
              t.status === 'BLOCKED' &&
              !t.pendingQuestion?.resolved,
          ) && (
            <p className="amber-text">此 Action 需要用户答复，请在 Tickets 中打开关联交互任务。</p>
          )}
        <div className="detail-tabs">
          <button
            className={tab === 'execution' ? 'active' : ''}
            onClick={() => setTab('execution')}
          >
            执行与测试
          </button>
          <button className={tab === 'diff' ? 'active' : ''} onClick={() => setTab('diff')}>
            Git Diff
          </button>
        </div>
        {tab === 'diff' ? (
          <Diff text={diff} />
        ) : (
          <>
            <JobProgress job={job} action={action} />
            <JobControls job={job} snapshot={snapshot} execute={execute} />
            <RunList jobs={snapshot.jobs} runs={snapshot.runs.filter((r) => r.jobId === job?.id)} />
          </>
        )}
      </section>
    );
  }
  return (
    <section className="full-panel">
      <div className="section-heading">
        <div>
          <h2>
            即时维护 Actions <span>{snapshot.actions.length}</span>
          </h2>
          <p>一次性调查、测试与维护，统一进入项目调度。</p>
        </div>
        <button className="button primary" onClick={create}>
          <Plus size={16} />
          创建 Action
        </button>
      </div>
      {snapshot.actions.length ? (
        <>
          {' '}
          <div ref={pager.start} className="action-list">
            {pager.rows.map((a) => (
              <div key={a.id} className="action-row ticket-clickable">
                <div className="role-icon">
                  <Zap size={18} />
                </div>
                <div>
                  <strong>{a.description}</strong>
                  <small>
                    <ActionNumber id={a.id} />
                    <span>{a.executionMode}</span>
                    <span>{time(a.createdAt)}</span>
                    {a.status === 'RUNNING' && (
                      <JobProgress
                        compact
                        job={snapshot.jobs.find(
                          (j) => j.targetId === a.id && j.status === 'RUNNING',
                        )}
                        action={a}
                      />
                    )}
                  </small>
                </div>
                <Badge status={a.status} />
                <ChevronRight size={15} />
                <button
                  type="button"
                  className="ticket-open-hit-area"
                  aria-label={`打开 A-${short(a.id)} ${a.description}`}
                  onClick={() => navigate(a.id)}
                />
              </div>
            ))}
          </div>
          {pager.controls}
        </>
      ) : (
        <Empty icon={Zap} title="让日常维护，也轻松一点">
          在这里创建测试、配置修改或一次性调查。
        </Empty>
      )}
    </section>
  );
}
function QueueJobTime({ job }: { job: Job }) {
  const [label, timestamp] =
    job.status === 'PENDING'
      ? ['入队时间', job.queuedAt ?? job.createdAt]
      : ['RUNNING', 'CLAIMED', 'INTERRUPTING'].includes(job.status)
        ? ['开始执行时间', job.startedAt]
        : job.status === 'PAUSED'
          ? ['暂停时间', job.statusChangedAt ?? job.updatedAt]
          : job.status === 'BLOCKED'
            ? ['受阻时间', job.statusChangedAt ?? job.updatedAt]
            : job.status === 'FAILED'
              ? ['失败时间', job.statusChangedAt ?? job.updatedAt]
              : ['完成时间', job.finishedAt ?? job.updatedAt];
  return (
    <p className="queue-job-time">
      <Clock3 size={13} />
      <span>
        {label}：
        {typeof timestamp === 'number' ? (
          <time dateTime={new Date(timestamp).toISOString()}>{formatDateTime(timestamp)}</time>
        ) : (
          '未记录'
        )}
      </span>
    </p>
  );
}
function QueuePanel({ snapshot, execute }: { snapshot: Snapshot; execute: Execute }) {
  const groups = [
    { title: '当前执行', statuses: ['RUNNING', 'CLAIMED', 'INTERRUPTING'] },
    { title: '等待队列', statuses: ['PENDING'] },
    { title: '暂停与受阻', statuses: ['PAUSED', 'BLOCKED', 'FAILED'] },
    { title: '执行历史', history: true, statuses: ['COMPLETED', 'CANCELLED'] },
  ];
  const target = (j: Job) =>
    j.jobType === 'TICKET'
      ? snapshot.tickets.find((t) => t.id === j.targetId)?.title
      : snapshot.actions.find((a) => a.id === j.targetId)?.description;
  return (
    <section className="full-panel">
      <div className="section-heading">
        <div>
          <h2>项目执行队列</h2>
          <p>优先级影响等待顺序。新任务不会自动中断当前执行。</p>
        </div>
        <span className="subtle-tag">
          <ShieldCheck size={13} />
          {snapshot.project.developerMode === 'DOCKER'
            ? 'Docker · 最多 ' +
              (snapshot.project.deploymentMode === 'AUTO' && !snapshot.project.reviewBatchSize
                ? 1
                : snapshot.project.parallelTickets) +
              ' 个 Ticket 并行'
            : '项目内写入串行'}
        </span>
      </div>
      {groups.map((group) => {
        const items = snapshot.jobs.filter((j) => group.statuses.includes(j.status));
        if (group.history)
          items.sort((a, b) => (b.finishedAt ?? b.updatedAt) - (a.finishedAt ?? a.updatedAt));
        return (
          <div className="queue-group" key={group.title}>
            <h3>
              {group.title}
              <span>{items.length}</span>
            </h3>
            <Paged items={items} scope={snapshot.project.id} label={group.title}>
              {(rows) =>
                rows.map((job) => (
                  <div className="queue-card" key={job.id}>
                    <div className="queue-title">
                      <span className="role-icon">
                        {job.jobType === 'TICKET' ? <TicketIcon size={18} /> : <Zap size={18} />}
                      </span>
                      <div>
                        <strong>{target(job)}</strong>
                        {job.status === 'PENDING' &&
                          snapshot.dependencyStates?.[job.targetId]?.ready === false && (
                            <p className="draft-note">
                              等待依赖：
                              {snapshot.dependencyStates[job.targetId]!.reasons.join('；')}
                            </p>
                          )}
                        {job.jobType === 'TICKET' ? (
                          <TicketNumber id={job.targetId} />
                        ) : (
                          <ActionNumber id={job.targetId} />
                        )}
                      </div>
                      {job.status === 'PENDING' && (
                        <label className="priority-select">
                          优先级
                          <select
                            aria-label={`优先级 ${short(job.id)}`}
                            value={job.priority}
                            onChange={(e) =>
                              void execute(() =>
                                api(
                                  `/api/projects/${snapshot.project.id}/jobs/${job.id}`,
                                  'PATCH',
                                  {
                                    priority: Number(e.target.value),
                                  },
                                ),
                              )
                            }
                          >
                            {[
                              [10, '低'],
                              [50, '普通'],
                              [80, '高'],
                              [100, '紧急'],
                            ].map(([n, label]) => (
                              <option key={n} value={n}>
                                {label}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                    </div>
                    <QueueJobTime job={job} />
                    {['RUNNING', 'INTERRUPTING'].includes(job.status) && (
                      <JobProgress
                        job={job}
                        action={snapshot.actions.find((a) => a.id === job.targetId)}
                      />
                    )}
                    <JobControls job={job} snapshot={snapshot} execute={execute} />
                  </div>
                ))
              }
            </Paged>
            {!items.length && <div className="queue-empty">暂无任务</div>}
          </div>
        );
      })}
      {snapshot.locks.length > 0 && (
        <div className="locks-box">
          <h3>
            <ShieldCheck size={16} />
            工作区写入锁
          </h3>
          {snapshot.locks.map((l) => (
            <div key={l.id}>
              <code>{snapshot.workspaces.find((w) => w.id === l.workspaceId)?.path}</code>
              <small>
                Job {short(l.holderJobId)} · 租约 {time(l.leaseExpiresAt)}
              </small>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
function ProjectRuns({ snapshot }: { snapshot: Snapshot }) {
  const { offset, size, controls, start } = usePagination(
    snapshot.runCount ?? snapshot.runs.length,
    'Agent Runs',
  );
  const local =
    offset + size <= snapshot.runs.length ||
    snapshot.runs.length === (snapshot.runCount ?? snapshot.runs.length);
  const path = local
    ? ''
    : '/api/projects/' + snapshot.project.id + '/runs?offset=' + offset + '&size=' + size;
  const key = path + '#' + snapshot.runCount;
  const [result, setResult] = useState<{ key: string; runs?: Run[]; error?: string }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    void api<Run[]>(path, 'GET', undefined, { signal: controller.signal }).then(
      (runs) => {
        if (!controller.signal.aborted) setResult({ key, runs });
      },
      (err) => {
        if (!controller.signal.aborted) setResult({ key, error: String(err) });
      },
    );
    return () => controller.abort();
  }, [path, key]);
  const rows = local
    ? snapshot.runs.slice(offset, offset + size)
    : result?.key === key
      ? result.runs
      : undefined;
  return (
    <div ref={start}>
      {controls}
      {rows ? (
        <RunList jobs={snapshot.jobs} runs={rows} newestFirst />
      ) : result?.key === key && result.error ? (
        <p role="alert">{result.error}</p>
      ) : (
        <p>正在加载执行记录…</p>
      )}
    </div>
  );
}
function AgentsPanel({ snapshot, execute }: { snapshot: Snapshot; execute: Execute }) {
  return (
    <section className="full-panel">
      <div className="section-heading">
        <div>
          <h2>Agents & Runtime</h2>
          <p>三个角色协作，同一项目使用独立的 Codex App Server。</p>
        </div>
        <Badge status={snapshot.runtime.runtimeStatus} />
      </div>
      <div className="agent-cards">
        {snapshot.agents.map((a) => (
          <div className="agent-card" key={a.id}>
            <div className={`role-icon large ${a.role.toLowerCase()}`}>
              {a.role === 'ASSISTANT' ? (
                <MessageSquare size={24} />
              ) : a.role === 'MONITOR' ? (
                <Search size={24} />
              ) : (
                <Code2 size={24} />
              )}
            </div>
            <h3>
              {a.role === 'ASSISTANT'
                ? 'Project Assistant'
                : a.role === 'MONITOR'
                  ? 'Monitor Agent'
                  : 'Developer Worker'}
            </h3>
            <p>
              {a.role === 'ASSISTANT'
                ? '理解意图、调查代码，组织 Ticket 与 Action。'
                : a.role === 'MONITOR'
                  ? '只读分析需求，生成和修订开发方案。'
                  : '通过项目队列执行任务，保留代码、测试与日志。'}
            </p>
            <Badge status={a.status} />
          </div>
        ))}
      </div>
      <div className="runtime-box">
        <div className="section-heading">
          <h3>
            <Terminal size={18} />
            Codex Runtime
          </h3>
          <span className="subtle-tag">自动启动 · 异常自恢复</span>
        </div>
        <dl>
          <div>
            <dt>实例 ID</dt>
            <dd>{snapshot.runtime.instanceId ?? '正在自动准备'}</dd>
          </div>
          <div>
            <dt>本机进程</dt>
            <dd>{snapshot.runtime.pid ?? '—'}</dd>
          </div>
          <div>
            <dt>模型</dt>
            <dd>{snapshot.runtime.model ?? '继承本机 Codex 配置'}</dd>
          </div>
          <div>
            <dt>审批策略</dt>
            <dd>never · 必要问题通过 Ticket 交互</dd>
          </div>
        </dl>
        {snapshot.runtime.error && <p className="inline-error">{snapshot.runtime.error}</p>}
      </div>
      <h3 className="section-subtitle">最近 Agent Runs</h3>
      <ProjectRuns snapshot={snapshot} key={snapshot.project.id} />
    </section>
  );
}
function Knowledge({ projectId }: { projectId: string }) {
  const [data, setData] = useState<{
    files: { name: string; content: string }[];
    summaries: { ticketId: string; content: string }[];
    profile: Record<string, string>;
  } | null>(null);
  useEffect(() => {
    void api<typeof data>(`/api/projects/${projectId}/knowledge`).then(setData);
  }, [projectId]);
  return (
    <section className="full-panel">
      <div className="section-heading">
        <div>
          <h2>项目知识</h2>
          <p>项目资料与已完成任务的摘要，保留在对话之外。</p>
        </div>
        <BookOpen size={22} />
      </div>
      {data && (
        <>
          <div className="runtime-box">
            <h3>{data.profile.name}</h3>
            <p>{data.profile.description || '暂无项目说明，可在设置中补充。'}</p>
            <code>{data.profile.repositoryPath}</code>
          </div>
          {data.files.length ? (
            data.files.map((file) => (
              <div className="knowledge-card" key={file.name}>
                <h3>
                  <FileCode2 size={16} />
                  {file.name}
                </h3>
                <RenderMarkdown text={file.content} />
              </div>
            ))
          ) : (
            <div className="info-box">
              在仓库 <code>.workbench/</code> 中维护
              project-profile.md、architecture.md、conventions.md，Assistant 和 Monitor
              可以直接读取。
            </div>
          )}
          {data.summaries.length > 0 && (
            <>
              <h3 className="section-subtitle">执行摘要</h3>
              {data.summaries.map((s, i) => (
                <details className="knowledge-card" key={i}>
                  <summary>
                    <TicketNumber id={s.ticketId} />
                  </summary>
                  <RenderMarkdown text={s.content} />
                </details>
              ))}
            </>
          )}
        </>
      )}
    </section>
  );
}
function Settings({ snapshot, execute }: { snapshot: Snapshot; execute: Execute }) {
  const [model, setModel] = useState(snapshot.runtime.model ?? ''),
    [effort, setEffort] = useState(snapshot.runtime.reasoningEffort),
    [sandbox, setSandbox] = useState(snapshot.runtime.sandboxMode),
    [name, setName] = useState(snapshot.project.name),
    [description, setDescription] = useState(snapshot.project.description),
    [developerMode, setDeveloperMode] = useState(snapshot.project.developerMode ?? 'NATIVE'),
    [developerImage, setDeveloperImage] = useState(
      snapshot.project.developerImage ?? 'dev-workbench/developer:1',
    ),
    [parallelTickets, setParallelTickets] = useState(snapshot.project.parallelTickets ?? 3),
    [reviewBatchSize, setReviewBatchSize] = useState(snapshot.project.reviewBatchSize ?? 3),
    [deploymentMode, setDeploymentMode] = useState(snapshot.project.deploymentMode),
    [deploymentConfigPath, setDeploymentConfigPath] = useState(
      snapshot.project.deploymentConfigPath,
    ),
    [enabled, setEnabled] = useState({
      assistantEnabled: snapshot.runtime.assistantEnabled,
      monitorEnabled: snapshot.runtime.monitorEnabled,
      developerEnabled: snapshot.runtime.developerEnabled,
    });
  return (
    <section className="full-panel settings-panel">
      <div className="section-heading">
        <div>
          <h2>项目设置</h2>
          <p>配置仅应用于当前项目，凭证继续使用本机 Codex 配置。</p>
        </div>
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void execute(
            () => api(`/api/projects/${snapshot.project.id}`, 'PATCH', { name, description }),
            '项目资料已保存',
          );
        }}
      >
        <h3>项目信息</h3>
        <label>
          项目名称
          <input required value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          项目说明
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <label>
          仓库路径
          <input readOnly value={snapshot.project.repositoryPath} />
        </label>
        <button className="button">保存项目信息</button>
      </form>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void execute(
            () =>
              api(`/api/projects/${snapshot.project.id}`, 'PATCH', {
                developerMode,
                developerImage,
                parallelTickets,
              }),
            '开发环境已保存',
          );
        }}
      >
        <h3>Ticket 开发环境</h3>
        <label>
          运行方式
          <select
            value={developerMode}
            onChange={(e) => setDeveloperMode(e.target.value as 'NATIVE' | 'DOCKER')}
          >
            <option value="NATIVE">Native · 本机串行</option>
            <option value="DOCKER">Docker · 独立容器</option>
          </select>
        </label>
        {developerMode === 'DOCKER' && (
          <>
            <label>
              开发镜像
              <input
                required
                maxLength={200}
                value={developerImage}
                onChange={(e) => setDeveloperImage(e.target.value)}
              />
            </label>
            <p>
              填写本机镜像名，或填 Dockerfile 从项目的 .workbench/Dockerfile
              构建。仅使用可信镜像和项目，容器内 Codex 将获得当前账户的访问令牌。
            </p>
            <label>
              并行 Ticket 上限
              <select
                value={parallelTickets}
                onChange={(e) => setParallelTickets(Number(e.target.value))}
              >
                {[1, 2, 3].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
            {deploymentMode === 'AUTO' && !reviewBatchSize && (
              <p>当前按单票自动部署，实际并行上限为 1。开启批量验收后可并行开发。</p>
            )}
            <p>
              工作台最多同时运行 3 个开发容器。每个容器 2 GiB / 1.5 CPU，重型任务共享一个 7 GiB / 3
              CPU 名额。集成与部署仍在本机串行执行。
            </p>
          </>
        )}
        <button className="button">保存开发环境</button>
      </form>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void execute(
            () =>
              api(`/api/projects/${snapshot.project.id}`, 'PATCH', {
                deploymentMode,
                reviewBatchSize,
                deploymentConfigPath,
              }),
            '本地部署设置已保存',
          );
        }}
      >
        <h3>本地部署</h3>
        <label>
          部署要求
          <select value={deploymentMode} onChange={(e) => setDeploymentMode(e.target.value)}>
            <option value="AUTO">自动本地部署后验收</option>
            <option value="NONE">无需运行环境（文档或库项目）</option>
          </select>
        </label>
        {deploymentMode === 'AUTO' && (
          <label>
            自动集成数量
            <input
              type="number"
              min={0}
              max={100}
              required
              value={reviewBatchSize}
              onChange={(e) => setReviewBatchSize(Number(e.target.value))}
            />
            <small>累计指定数量的新成果就集成，开发队列空闲时补齐。设为 0 恢复逐个部署。</small>
          </label>
        )}
        <label>
          部署配置路径
          <input
            required
            value={deploymentConfigPath}
            onChange={(e) => setDeploymentConfigPath(e.target.value)}
          />
        </label>
        <p className="muted">
          可在 Assistant 聊天中要求创建、修改或修复部署配置和脚本，作为维护 Action 执行。
        </p>
        <button className="button">保存本地部署设置</button>
      </form>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void execute(
            () =>
              api(`/api/projects/${snapshot.project.id}/runtime`, 'PATCH', {
                model: model || null,
                reasoningEffort: effort,
                sandboxMode: sandbox,
                ...enabled,
              }),
            'Runtime 配置已保存，应用于后续 Turn',
          );
        }}
      >
        <h3>Runtime 默认配置</h3>
        <label>
          模型
          <input
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder="留空继承本机 Codex 配置"
          />
        </label>
        <div className="form-grid">
          <label>
            推理强度
            <select value={effort} onChange={(e) => setEffort(e.target.value)}>
              {['low', 'medium', 'high', 'xhigh'].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
          <label>
            执行环境
            <select value={sandbox} onChange={(e) => setSandbox(e.target.value)}>
              <option value="workspace-write">工作区写入</option>
              <option value="danger-full-access">完整本机访问（可信环境）</option>
            </select>
          </label>
        </div>
        <div className="toggle-list">
          {(
            [
              ['assistantEnabled', 'Assistant'],
              ['monitorEnabled', 'Monitor'],
              ['developerEnabled', 'Developer'],
            ] as const
          ).map(([key, label]) => (
            <label className="checkbox-label" key={key}>
              <input
                type="checkbox"
                checked={enabled[key]}
                onChange={(e) => setEnabled((prev) => ({ ...prev, [key]: e.target.checked }))}
              />
              {label}
            </label>
          ))}
        </div>
        <button className="button primary">保存 Runtime 配置</button>
      </form>
      <ProjectMainlinePanel project={snapshot.project} />
      <div className="archive-box">
        <div>
          <h3>归档项目</h3>
          <p>保留仓库、Worktree、执行记录和代码。</p>
        </div>
        <button
          className="button danger-ghost"
          onClick={() =>
            void execute(
              () =>
                snapshot.project.status === 'ARCHIVED'
                  ? api(`/api/projects/${snapshot.project.id}`, 'PATCH', { status: 'ACTIVE' })
                  : api(`/api/projects/${snapshot.project.id}`, 'DELETE'),
              snapshot.project.status === 'ARCHIVED' ? '项目已恢复' : '项目已归档',
            )
          }
        >
          {snapshot.project.status === 'ARCHIVED' ? '恢复项目' : '归档项目'}
        </button>
      </div>
    </section>
  );
}
function ProjectForm({
  close,
  submit,
}: {
  close: () => void;
  submit: (body: unknown) => Promise<void>;
}) {
  const [name, setName] = useState(''),
    [deploymentMode, setDeploymentMode] = useState('AUTO'),
    [path, setPath] = useState(''),
    [description, setDescription] = useState(''),
    [busy, setBusy] = useState(false);
  return (
    <Modal title="注册已有 Git 项目" close={close}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          await submit({ name, repositoryPath: path, description, deploymentMode });
          setBusy(false);
        }}
      >
        <p className="form-intro">关联本机已有仓库，为它建立独立的 Assistant 与任务队列。</p>
        <label>
          项目名称
          <input
            autoFocus
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：my-app"
          />
        </label>
        <label>
          仓库绝对路径
          <input
            required
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder="/home/ubuntu/projects/my-app"
          />
          <small>仓库需包含至少一次提交，默认使用当前分支。</small>
        </label>
        <label>
          项目说明 <span className="muted">可选</span>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="这个项目在做什么？"
          />
        </label>
        <label>
          部署要求
          <select value={deploymentMode} onChange={(e) => setDeploymentMode(e.target.value)}>
            <option value="AUTO">自动本地部署后验收</option>
            <option value="NONE">无需运行环境（文档或库项目）</option>
          </select>
        </label>
        <div className="modal-actions">
          <button type="button" className="button" onClick={close}>
            取消
          </button>
          <button className="button primary" disabled={busy}>
            {busy && <Loader2 size={15} className="spin" />}注册项目
          </button>
        </div>
      </form>
    </Modal>
  );
}
function TicketForm({
  projectId,
  close,
  submit,
}: {
  projectId: string;
  close: () => void;
  submit: (body: unknown) => Promise<void>;
}) {
  const [uploading, setUploading] = useState(false);
  const [title, setTitle] = useState(''),
    [description, setDescription] = useState(''),
    [authorized, setAuthorized] = useState(false),
    [testScope, setTestScope] = useState<TestScope>('TARGETED'),
    [busy, setBusy] = useState(false);
  return (
    <Modal title="创建研发 Ticket" close={close}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (uploading) return;
          setBusy(true);
          await submit({
            title,
            description,
            testScope,
            executionAuthorization: authorized ? 'AUTHORIZED' : 'REQUIRES_APPROVAL',
          });
          setBusy(false);
        }}
      >
        <label>
          需求标题
          <input
            autoFocus
            required
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="想增加什么功能，或修复什么问题？"
          />
        </label>
        <label>
          需求与验收标准
          <textarea
            required
            rows={6}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="说明预期行为、背景和完成标准…"
          />
        </label>
        <AttachmentPicker
          projectId={projectId}
          disabled={busy}
          onUploading={setUploading}
          onInsert={(link) =>
            setDescription((text) => [text.trimEnd(), link].filter(Boolean).join('\n\n'))
          }
        />
        <RegressionScope ticket value={testScope} onChange={setTestScope} disabled={busy} />
        <label className="authorization-option">
          <input
            type="checkbox"
            checked={authorized}
            onChange={(e) => setAuthorized(e.target.checked)}
          />
          <span>
            <strong>授权后直接执行</strong>
            <small>Monitor 生成方案后自动入队；不勾选则先等你审批。</small>
          </span>
        </label>
        <div className="modal-actions">
          <button type="button" className="button" onClick={close}>
            取消
          </button>
          <button className="button primary" disabled={busy || uploading}>
            {busy && <Loader2 size={15} className="spin" />}创建 Ticket
          </button>
        </div>
      </form>
    </Modal>
  );
}
function FullValidationControl({
  action,
  execute,
  navigate,
}: {
  action: Action;
  execute: Execute;
  navigate: (id?: string) => void;
}) {
  type Preview = {
    workspace: { path: string; branch: string };
    head: string;
    workspaceHash: string;
    sourceChanged: boolean | null;
  };
  const [preview, setPreview] = useState<Preview | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const load = async () => {
    setBusy(true);
    setError('');
    try {
      setPreview(await api<Preview>(`/api/actions/${action.id}/validation-preview`));
    } catch (e) {
      setError(e instanceof Error ? e.message : '无法预览验证版本');
    } finally {
      setBusy(false);
    }
  };
  const start = async () => {
    if (!preview) return;
    setBusy(true);
    setError('');
    let createdId = '';
    await execute(async () => {
      try {
        const created = await api<Action>(`/api/actions/${action.id}/full-validation`, 'POST', {
          workspaceHash: preview.workspaceHash,
        });
        createdId = created.id;
      } catch (e) {
        setError(e instanceof Error ? e.message : '无法创建全量验证');
        throw e;
      }
    }, '全量验证已排队');
    setBusy(false);
    if (createdId) {
      setPreview(null);
      navigate(createdId);
    }
  };
  return (
    <>
      <div className="validation-controls">
        <button className="button" disabled={busy} onClick={() => void load()}>
          {busy && !preview ? <Loader2 size={14} className="spin" /> : <ShieldCheck size={14} />}
          补跑全量回归
        </button>
      </div>
      {error && !preview && <p className="inline-error">{error}</p>}
      {preview && (
        <Modal
          title="补跑全量回归"
          close={() => {
            if (!busy) {
              setPreview(null);
              setError('');
            }
          }}
        >
          <p>{scopeDescriptions.FULL}</p>
          <p>
            创建独立验证
            Action，仅测试下列当前版本，不重复原操作，也不修改业务源码、提交、推送或部署。
          </p>
          <div className="validation-version">
            <p>
              工作区：<code>{preview.workspace.path}</code>
            </p>
            <p>
              分支：<code>{preview.workspace.branch}</code> · 提交{' '}
              <code>{preview.head.slice(0, 12)}</code>
            </p>
            <p>
              快照：<code>{preview.workspaceHash.slice(0, 12)}</code>
            </p>
          </div>
          <p className={preview.sourceChanged === true ? 'amber-text' : 'muted'}>
            {preview.sourceChanged === true
              ? '当前源码已不同于原报告，本次只验证你现在预览的版本。'
              : preview.sourceChanged === false
                ? '当前源码快照与原 Action 报告一致。'
                : '原报告缺少可比较快照，本次仅验证当前工作区。'}
          </p>
          {error && <p className="inline-error">{error}</p>}
          <div className="modal-actions">
            <button className="button" disabled={busy} onClick={() => void load()}>
              刷新版本预览
            </button>
            <button className="button primary" disabled={busy} onClick={() => void start()}>
              {busy && <Loader2 size={14} className="spin" />}授权并补跑全量
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
function ActionForm({
  snapshot,
  close,
  submit,
}: {
  snapshot: Snapshot;
  close: () => void;
  submit: (body: unknown) => Promise<void>;
}) {
  const [description, setDescription] = useState(''),
    [mode, setMode] = useState('WORKSPACE_WRITE'),
    [testScope, setTestScope] = useState<TestScope>('TARGETED'),
    [workspaceId, setWorkspaceId] = useState(
      snapshot.workspaces.find((w) => w.kind === 'PRIMARY')?.id ?? '',
    ),
    [interrupt, setInterrupt] = useState(false),
    [busy, setBusy] = useState(false);
  const workspaceTicketId = snapshot.workspaces.find(
    (workspace) => workspace.id === workspaceId,
  )?.ticketId;
  return (
    <Modal title="创建维护 Action" close={close}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          await submit({
            description,
            executionMode: mode,
            testScope: mode === 'READ_ONLY' ? 'MINIMAL' : testScope,
            type: mode === 'READ_ONLY' ? 'INVESTIGATION' : 'MAINTENANCE',
            workspaceId,
            interruptCurrent: interrupt,
          });
          setBusy(false);
        }}
      >
        <label>
          操作内容
          <textarea
            autoFocus
            required
            rows={5}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="例如：运行项目测试并报告失败原因"
          />
        </label>
        <label>
          验证范围
          <select
            value={mode === 'READ_ONLY' ? 'MINIMAL' : testScope}
            disabled={mode === 'READ_ONLY'}
            onChange={(e) => setTestScope(e.target.value as TestScope)}
          >
            <option value="NONE">不回归</option>
            <option value="MINIMAL">最小验证</option>
            <option value="TARGETED">按影响范围</option>
            <option value="FULL">全量回归</option>
          </select>
          <small>
            {mode === 'READ_ONLY'
              ? '只读调查只核实目标信息，不附带会写入项目的测试。'
              : scopeDescriptions[testScope]}
          </small>
        </label>
        <label>
          执行模式
          <select value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="WORKSPACE_WRITE">当前工作区写入 · 串行排队</option>
            <option value="READ_ONLY">只读调查 · 可并行</option>
            <option value="ISOLATED_WRITE">新建独立 Worktree · 串行执行</option>
          </select>
        </label>
        {mode !== 'ISOLATED_WRITE' && (
          <div className="action-workspace-picker">
            <label>
              目标工作区
              <select value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)}>
                {snapshot.workspaces
                  .filter((w) => !w.resourceStatus || w.resourceStatus === 'ACTIVE')
                  .map((w) => (
                    <option value={w.id} key={w.id}>
                      {w.kind === 'PRIMARY'
                        ? '主仓库'
                        : w.ticketId
                          ? ticketNumber(w.ticketId)
                          : short(w.id)}{' '}
                      · {w.branch}
                    </option>
                  ))}
              </select>
            </label>
            {workspaceTicketId && <TicketNumberCopy id={workspaceTicketId} />}
          </div>
        )}
        <label className="authorization-option">
          <input
            type="checkbox"
            checked={interrupt}
            onChange={(e) => setInterrupt(e.target.checked)}
          />
          <span>
            <strong>先中断当前任务，再处理此 Action</strong>
            <small>默认排队。确认停止后执行，完成后尝试恢复原任务。</small>
          </span>
        </label>
        <div className="modal-actions">
          <button type="button" className="button" onClick={close}>
            取消
          </button>
          <button className="button primary" disabled={busy}>
            {busy && <Loader2 size={15} className="spin" />}授权并执行
          </button>
        </div>
      </form>
    </Modal>
  );
}
