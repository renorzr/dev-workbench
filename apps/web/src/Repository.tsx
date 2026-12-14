import { useEffect, useRef, useState, Component, type ReactNode } from 'react';
import { FileTree, useFileTree } from '@pierre/trees/react';
import type { GitStatus } from '@pierre/trees';
import { File, PatchDiff } from '@pierre/diffs/react';
import {
  Check,
  Copy,
  Download,
  Files,
  GitCommitHorizontal,
  GitPullRequest,
  History,
  Loader2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  WrapText,
} from 'lucide-react';
import type {
  RepositoryChange,
  RepositoryCommit,
  RepositoryState,
  Snapshot,
} from '@workbench/shared';
import { api } from './api';
import { ticketNumber } from './TicketNumber';
import { formatDateTime } from './time';
import { RenderMarkdown } from './MarkdownContent';
import './repository.css';

type Listing = { paths: string[]; unloadedDirectories: string[] };
type Tab = 'files' | 'changes' | 'history';
const tabs = [
  ['files', '文件', Files],
  ['changes', '更改', GitPullRequest],
  ['history', '历史', History],
] as const;
const operations = {
  stage: '暂存',
  unstage: '取消暂存',
  discard: '丢弃修改',
  commit: '提交',
  fetch: 'Fetch',
  pull: 'Pull',
  push: 'Push',
};
type Operation = keyof typeof operations;
const messageOf = (e: unknown) => (e instanceof Error ? e.message : '操作失败');
const spinner = (
  <div className="repo-empty">
    <Loader2 className="spin" size={20} /> 正在加载…
  </div>
);
function useRead<T>(url: string) {
  const [result, set] = useState<{ url: string; data?: T; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    if (url)
      void api<T>(url, 'GET', undefined, { signal: controller.signal, timeoutMs: 30000 }).then(
        (data) => {
          if (!controller.signal.aborted) set({ url, data });
        },
        (e) => {
          if (!controller.signal.aborted) set({ url, error: messageOf(e) });
        },
      );
    return () => controller.abort();
  }, [url]);
  const current = result?.url === url ? result : undefined;
  return {
    data: current?.data,
    placeholder: current?.error ? (
      <p className="repo-error" role="alert">
        {current.error}
      </p>
    ) : (
      spinner
    ),
  };
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [status, set] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => set(''), 1600);
    return () => clearTimeout(timer);
  }, [status]);
  return (
    <button
      className="icon-button"
      title={label}
      aria-label={label}
      onClick={() =>
        void navigator.clipboard.writeText(value).then(
          () => set('已复制'),
          () => set('复制失败'),
        )
      }
    >
      {status === '已复制' ? <Check size={14} /> : <Copy size={14} />} {status}
    </button>
  );
}
class ViewerBoundary extends Component<
  { children: ReactNode; source: string },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <pre>{this.props.source}</pre> : this.props.children;
  }
}
function Viewer({ base, path, kind }: { base: string; path: string; kind?: string }) {
  const [wrap, setWrap] = useState(true),
    [split, setSplit] = useState(false),
    [preview, setPreview] = useState(true);
  const fileQuery = '&path=' + encodeURIComponent(path);
  const { data, placeholder } = useRead<{
    patch?: string;
    text?: string | null;
    type?: string;
    size?: number;
  }>(
    path
      ? base.replace('/state?', kind ? '/diff?' : '/file?') +
          fileQuery +
          (kind ? '&kind=' + kind : '')
      : '',
  );
  if (!path)
    return (
      <div className="repo-empty">
        <Files size={24} />
        选择文件查看内容
      </div>
    );
  const raw = base.replace('/state?', '/raw?') + fileQuery;
  const markdown = !kind && /\.mdx?$/i.test(path);
  const source = data?.patch ?? data?.text;
  const options = {
    disableFileHeader: true,
    themeType: 'dark' as const,
    overflow: wrap ? ('wrap' as const) : ('scroll' as const),
  };
  return (
    <div className="repo-viewer">
      <div className="repo-bar">
        <strong title={path}>{path}</strong>
        <CopyButton label="复制路径" value={path} />
        {kind && (
          <button className="button" onClick={() => setSplit(!split)}>
            {split ? '单栏' : '并排'}
          </button>
        )}
        {markdown && (
          <button className="button" onClick={() => setPreview(!preview)}>
            {preview ? '源码' : '预览'}
          </button>
        )}
        {source && (
          <>
            <button
              className="icon-button"
              aria-label="自动换行"
              aria-pressed={wrap}
              onClick={() => setWrap(!wrap)}
            >
              <WrapText size={15} />
            </button>
            <CopyButton label="复制内容" value={source} />
          </>
        )}
        {!kind && data && (
          <a href={raw + '&download=1'} download className="icon-button" aria-label="下载文件">
            <Download size={15} />
          </a>
        )}
      </div>
      <div className="repo-source" key={base + path + kind}>
        {!data ? (
          placeholder
        ) : data.type?.startsWith('image/') ? (
          <img src={raw} alt={path} />
        ) : data.type?.startsWith('video/') ? (
          <video controls playsInline src={raw} />
        ) : data.type?.startsWith('audio/') ? (
          <audio controls src={raw} />
        ) : source == null ? (
          <p className="repo-empty">二进制文件或超过 512 KB，请下载查看</p>
        ) : !source ? (
          <p className="repo-empty">{kind ? '无文本差异' : '空文件'}</p>
        ) : (
          <ViewerBoundary source={source} key={source.slice(0, 80)}>
            {kind ? (
              source.includes('\n@@ ') ? (
                <PatchDiff
                  patch={source}
                  options={{ ...options, diffStyle: split ? 'split' : 'unified' }}
                />
              ) : (
                <pre>{source}</pre>
              )
            ) : markdown && preview ? (
              <RenderMarkdown className="repo-markdown" text={source} />
            ) : (
              <File file={{ name: path, contents: source }} options={options} />
            )}
          </ViewerBoundary>
        )}
      </div>
    </div>
  );
}

function Tree({
  listing,
  url,
  select,
  changes,
  search,
}: {
  listing: Listing;
  url: string;
  select: (path: string) => void;
  changes: RepositoryChange[];
  search: boolean;
}) {
  const statuses: Record<string, GitStatus> = {
    A: 'added',
    D: 'deleted',
    '?': 'untracked',
    M: 'modified',
    R: 'renamed',
  };
  const { model } = useFileTree({
    ...listing,
    initialExpansion: search ? 'open' : 'closed',
    gitStatus: changes.map((c) => ({ path: c.path, status: statuses[c.status] ?? 'modified' })),
    onSelectionChange(paths) {
      const path = paths.at(-1);
      if (path && !path.endsWith('/')) select(path);
    },
  });
  useEffect(() => {
    const connection = model.loadOnExpand((directory, { signal }) =>
      api<Listing>(
        url + '&path=' + encodeURIComponent(directory.replace(/\/$/, '')),
        'GET',
        undefined,
        { signal },
      ),
    );
    return () => connection.dispose();
  }, [model, url]);
  return <FileTree model={model} style={{ height: '100%', colorScheme: 'dark' }} />;
}

function Browser({ base, state }: { base: string; state: RepositoryState }) {
  const [search, setSearch] = useState(''),
    [filter, setFilter] = useState(''),
    [ignored, setIgnored] = useState(false),
    [path, setPath] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setFilter(search.trim()), 220);
    return () => clearTimeout(timer);
  }, [search]);
  const url =
    base.replace('/state?', '/tree?') +
    '&ignored=' +
    Number(ignored) +
    '&search=' +
    encodeURIComponent(filter);
  const { data, placeholder } = useRead<Listing>(url);
  const first =
    data?.paths.find((p) => /^readme\.md$/i.test(p)) ??
    data?.paths.find((p) => !p.endsWith('/')) ??
    '';
  return (
    <>
      <aside className="repo-side">
        <div className="repo-search">
          <Search size={15} />
          <input
            aria-label="搜索文件"
            placeholder="搜索文件名或路径"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        {!base.includes('rev=') && (
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={ignored}
              onChange={(e) => setIgnored(e.target.checked)}
            />
            显示忽略文件
          </label>
        )}
        <div className="repo-tree">
          {!data ? (
            placeholder
          ) : data.paths.length ? (
            <Tree
              key={url}
              url={url}
              listing={data}
              changes={state.changes}
              select={setPath}
              search={!!filter}
            />
          ) : (
            <div className="repo-empty">没有匹配文件</div>
          )}
        </div>
      </aside>
      <Viewer base={base} path={path || first} />
    </>
  );
}

function HistoryPanel({
  base,
  state,
  browse,
  projectId,
}: {
  base: string;
  state: RepositoryState;
  browse: (sha: string) => void;
  projectId: string;
}) {
  const [page, setPage] = useState(0),
    [selected, setSelected] = useState(''),
    [path, setPath] = useState('');
  const query = new URLSearchParams(base.split('?')[1]);
  query.set('rev', state.head);
  const { data, placeholder } = useRead<RepositoryCommit[]>(
    base.split('/state?')[0] + '/history?' + query + '&skip=' + page * 40,
  );
  const commit = data?.find((c) => c.sha === selected) ?? data?.[0];
  const sha = commit?.sha;
  if (sha) query.set('rev', sha);
  const revision = base.split('?')[0] + '?' + query;
  const detail = useRead<{ files: { path: string; status: string }[]; message: string }>(
    sha ? revision.replace('/state?', '/commit?') : '',
  );
  const ticket = state.results.find((r) => r.sha === sha);
  return (
    <>
      <aside className="repo-side">
        <div className="repo-scroll">
          {!data ? (
            placeholder
          ) : data.length === 0 ? (
            <p className="repo-empty">没有更多提交</p>
          ) : (
            data.map((c) => (
              <button
                key={c.sha}
                className={'repo-log ' + (c.sha === sha ? 'selected' : '')}
                onClick={() => {
                  setSelected(c.sha);
                  setPath('');
                }}
              >
                <strong>{c.subject}</strong>
                <span>
                  <code>{c.sha.slice(0, 8)}</code> {c.author}
                </span>
                <time>{formatDateTime(Date.parse(c.date))}</time>
              </button>
            ))
          )}
        </div>
        <div className="repo-bar">
          <button
            className="button"
            disabled={!page}
            onClick={() => {
              setPath('');
              setPage(page - 1);
            }}
          >
            上一页
          </button>
          <span>{page + 1}</span>
          <button
            className="button"
            disabled={data?.length !== 40}
            onClick={() => {
              setPath('');
              setPage(page + 1);
            }}
          >
            下一页
          </button>
        </div>
      </aside>
      <section className="repo-detail">
        {commit && (
          <>
            <div className="repo-bar">
              <code>{commit.sha.slice(0, 10)}</code>
              <CopyButton value={commit.sha} label="复制提交 SHA" />
              {ticket && (
                <a href={`/projects/${projectId}/tickets/${ticket.ticketId}`}>
                  {ticketNumber(ticket.ticketId)}
                </a>
              )}
              <button className="button" onClick={() => browse(commit.sha)}>
                浏览此版本
              </button>
            </div>
            {!detail.data ? (
              detail.placeholder
            ) : (
              <>
                <div className="repo-message">{detail.data.message}</div>
                {detail.data.files.length ? (
                  <>
                    <select
                      aria-label="变更文件"
                      value={path || detail.data.files[0].path}
                      onChange={(e) => setPath(e.target.value)}
                    >
                      {detail.data.files.map((f) => (
                        <option key={f.path} value={f.path}>
                          {f.status} · {f.path}
                        </option>
                      ))}
                    </select>
                    <Viewer
                      kind="commit"
                      base={revision}
                      path={path || detail.data.files[0].path}
                    />
                  </>
                ) : (
                  <p className="repo-empty">此提交没有文件变动</p>
                )}
              </>
            )}
          </>
        )}
      </section>
    </>
  );
}

type Run = (operation: Operation, path?: string, thenPush?: boolean) => void;
function Changes({
  state,
  base,
  run,
  busy,
  message,
  setMessage,
}: {
  state: RepositoryState;
  base: string;
  run: Run;
  busy: boolean;
  message: string;
  setMessage: (s: string) => void;
}) {
  const [selection, select] = useState<RepositoryChange>();
  const current = selection ?? state.changes[0];
  const disabled = busy || !message.trim() || !state.changes.some((c) => c.staged);
  return (
    <>
      <aside className="repo-side">
        {state.writable && (
          <div className="repo-form">
            <textarea
              aria-label="提交说明"
              placeholder="填写提交说明"
              rows={3}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
            />
            <div className="repo-actions">
              <button className="button primary" disabled={disabled} onClick={() => run('commit')}>
                <GitCommitHorizontal size={14} />
                提交
              </button>
              <button
                className="button"
                disabled={disabled || !state.remote}
                onClick={() => run('commit', undefined, true)}
              >
                提交并推送
              </button>
            </div>
          </div>
        )}
        <div className="repo-scroll">
          {[true, false].map((staged) => {
            const changes = state.changes.filter((c) => c.staged === staged);
            const op = staged ? 'unstage' : 'stage',
              Icon = staged ? Minus : Plus;
            return (
              <section key={op}>
                <div className="repo-group">
                  {staged ? '已暂存' : '未暂存'} · {changes.length}
                  {state.writable && !!changes.length && (
                    <button
                      className="icon-button"
                      disabled={busy}
                      aria-label={operations[op] + '全部'}
                      title={operations[op] + '全部'}
                      onClick={() => run(op)}
                    >
                      <Icon size={15} />
                    </button>
                  )}
                </div>
                {changes.map((c) => (
                  <div className={'repo-change ' + (current === c ? 'selected' : '')} key={c.path}>
                    <button title={c.path} onClick={() => select(c)}>
                      <code data-status={c.status}>{c.status}</code>
                      <span>{c.path}</span>
                    </button>
                    {state.writable && (
                      <>
                        {!staged && (
                          <button
                            className="icon-button"
                            disabled={busy}
                            title="丢弃修改"
                            aria-label={'丢弃修改 ' + c.path}
                            onClick={() => run('discard', c.path)}
                          >
                            <RotateCcw size={13} />
                          </button>
                        )}
                        <button
                          className="icon-button"
                          disabled={busy}
                          title={operations[op]}
                          aria-label={operations[op] + ' ' + c.path}
                          onClick={() => run(op, c.path)}
                        >
                          <Icon size={15} />
                        </button>
                      </>
                    )}
                  </div>
                ))}
              </section>
            );
          })}
        </div>
      </aside>
      {current ? (
        <Viewer path={current.path} kind={current.staged ? 'staged' : 'working'} base={base} />
      ) : (
        <div className="repo-empty">
          <Check size={22} />
          工作区干净
        </div>
      )}
    </>
  );
}

export default function Repository({ snapshot }: { snapshot: Snapshot }) {
  const { project } = snapshot;
  const [target, setTarget] = useState(''),
    [tab, setTab] = useState<Tab>('files'),
    [version, refresh] = useState(0),
    [message, setMessage] = useState('');
  const [running, setRunning] = useState<Operation>(),
    [notice, setNotice] = useState(''),
    [error, setError] = useState('');
  const [confirm, setConfirm] = useState<{ operation: Operation; path?: string }>();
  const [pushNext, setPushNext] = useState(false);
  const [width, setWidth] = useState(276);
  const panel = useRef<HTMLDivElement>(null);
  const endpoint = '/api/projects/' + project.id + '/repository';
  const base = endpoint + '/state?v=' + version + (target ? '&' + target : '');
  const { data: state, placeholder } = useRead<RepositoryState>(base);
  const busy = !!running;
  useEffect(() => {
    if (!confirm) return;
    const close = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setConfirm(undefined);
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [confirm]);
  const changeSource = (next: string) => {
    setTarget(next);
    setTab('files');
    setNotice('');
    setError('');
    setConfirm(undefined);
  };
  useEffect(() => {
    if (pushNext && state) {
      setPushNext(false);
      setConfirm({ operation: 'push' });
    }
  }, [state, pushNext]);
  const perform = async (operation: Operation, path?: string, thenPush = false) => {
    if (!state || busy) return;
    setConfirm(undefined);
    setRunning(operation);
    setNotice('');
    setError('');
    try {
      const result = await api<{ head: string }>(
        endpoint,
        'POST',
        {
          operation,
          path,
          token: state.token,
          message: operation === 'commit' ? message : undefined,
        },
        { timeoutMs: 95000 },
      );
      if (operation === 'commit') {
        setMessage('');
        setPushNext(thenPush);
      }
      setNotice(
        operations[operation] +
          '成功' +
          (operation === 'commit' ? ' · ' + result.head.slice(0, 8) : ''),
      );
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setRunning(undefined);
      refresh((v) => v + 1);
    }
  };
  const run: Run = (operation, path, thenPush) => {
    if (['discard', 'push', 'pull'].includes(operation)) setConfirm({ operation, path });
    else void perform(operation, path, thenPush);
  };
  if (!state)
    return (
      <section>
        {error && <p className="repo-error">{error}</p>}
        {placeholder}
        <button
          className="button"
          onClick={() => {
            changeSource('');
            refresh((v) => v + 1);
          }}
        >
          刷新主工作区
        </button>
      </section>
    );
  const ticketTitle = (id: string) =>
    ticketNumber(id) + ' · ' + (snapshot.tickets.find((t) => t.id === id)?.title ?? '');
  const branchChoices = state.branches.map((b) => ({
    value: 'rev=' + b.sha + '&branch=' + encodeURIComponent(b.name),
    label: b.name,
  }));
  const results = state.results.map((r) => ({
    value: 'rev=' + r.sha,
    label: ticketTitle(r.ticketId) + ' · ' + r.sha.slice(0, 8),
  }));
  const worktrees = snapshot.workspaces
    .filter(
      (w) =>
        w.kind === 'WORKTREE' && w.ticketId && (!w.resourceStatus || w.resourceStatus === 'ACTIVE'),
    )
    .map((w) => ({
      value: 'workspace=' + w.id,
      label: ticketTitle(w.ticketId!) + ' · ' + w.branch,
    }));
  const groups = [
    { name: 'Ticket 工作区', items: worktrees },
    { name: '浏览分支', items: branchChoices },
    { name: '固定成果', items: results },
  ];
  const remote = state.remote + '/' + state.target;
  return (
    <section className="repository" aria-label="代码仓库">
      <div className="repo-toolbar">
        <select
          aria-label="浏览工作区或版本"
          value={target}
          onChange={(e) => changeSource(e.target.value)}
          disabled={busy}
        >
          <option value="">
            主工作区 · {target ? project.defaultBranch : state.branch || '分离 HEAD'}
          </option>
          {target && !groups.some((g) => g.items.some((i) => i.value === target)) && (
            <option value={target}>提交 · {state.head.slice(0, 10)}</option>
          )}
          {groups
            .filter((g) => g.items.length)
            .map((g) => (
              <optgroup key={g.name} label={g.name}>
                {g.items.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </optgroup>
            ))}
        </select>
        {state.writable ? (
          state.remote ? (
            <span className="repo-tracking" title={'本地与 ' + remote + ' 的差异'}>
              {remote}　↑{state.ahead}　↓{state.behind}
            </span>
          ) : (
            <small>未配置远程仓库</small>
          )
        ) : (
          <small>{target ? '只读浏览' : '当前分支与项目默认分支不一致，仅读取'}</small>
        )}
        <div className="repo-actions">
          <button
            className="icon-button"
            title="刷新仓库"
            aria-label="刷新仓库"
            disabled={busy}
            onClick={() => {
              refresh((v) => v + 1);
              setError('');
              setNotice('');
            }}
          >
            <RefreshCw size={15} />
          </button>
          {state.writable &&
            (['fetch', 'pull', 'push'] as const).map((op) => (
              <button
                key={op}
                className={'button ' + (op === 'push' ? 'primary' : '')}
                disabled={!state.remote || busy || (op === 'pull' && !!state.changes.length)}
                title={
                  op === 'pull' && state.changes.length ? '请先处理工作区修改' : operations[op]
                }
                onClick={() => run(op)}
              >
                {operations[op]}
              </button>
            ))}
        </div>
      </div>
      <div className="repo-tabs">
        {tabs
          .filter(([id]) => id !== 'changes' || !target.startsWith('rev='))
          .map(([id, label, Icon]) => (
            <button key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>
              <Icon size={15} />
              {label}
              {id === 'changes' ? ' ' + new Set(state.changes.map((c) => c.path)).size : ''}
            </button>
          ))}
        {running ? (
          <span role="status">
            <Loader2 size={14} className="spin" /> {operations[running]}中…
          </span>
        ) : (
          notice && <span role="status">{notice}</span>
        )}
      </div>
      {error && (
        <div role="alert" className="repo-error">
          {error}
        </div>
      )}
      <div
        className="repo-grid"
        ref={panel}
        style={{ gridTemplateColumns: `min(${width}px,45%) minmax(0,1fr)` }}
        key={base + tab}
      >
        {tab === 'files' ? (
          <Browser state={state} base={base} />
        ) : tab === 'changes' ? (
          <Changes
            base={base}
            state={state}
            run={run}
            busy={busy}
            message={message}
            setMessage={setMessage}
          />
        ) : (
          <HistoryPanel
            base={base}
            state={state}
            projectId={project.id}
            browse={(sha) => changeSource('rev=' + sha)}
          />
        )}
        <div
          role="separator"
          aria-label="调整侧栏宽度"
          aria-orientation="vertical"
          className="repo-resize"
          style={{ left: `min(${width}px,45%)` }}
          onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId) && panel.current)
              setWidth(
                Math.max(
                  205,
                  Math.min(540, e.clientX - panel.current.getBoundingClientRect().left),
                ),
              );
          }}
        />
      </div>
      {confirm && (
        <div className="modal-backdrop" onClick={() => setConfirm(undefined)}>
          <section
            className="modal"
            role="dialog"
            aria-label="确认 Git 操作"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
          >
            <header>
              <h2>
                {confirm.operation === 'push'
                  ? '推送到 ' + remote
                  : confirm.operation === 'pull'
                    ? '从 ' + remote + ' 快进拉取'
                    : '丢弃修改'}
              </h2>
            </header>
            <div className="repo-confirm">
              {confirm.operation === 'push' ? (
                <>
                  <p>
                    {state.branch} · {state.head.slice(0, 10)} → {remote}
                  </p>
                  <p>{state.destination || '请先配置唯一的推送地址'}</p>
                  {state.behind > 0 && (
                    <p className="repo-error">远端跟踪分支有新提交，请先同步。</p>
                  )}
                  <div className="repo-outgoing">
                    {state.outgoing.map((c) => (
                      <p key={c.sha}>
                        <code>{c.sha.slice(0, 8)}</code> {c.subject}
                      </p>
                    ))}
                  </div>
                  {!state.outgoing.length && !state.behind && <p>与本地记录的远端版本一致。</p>}
                  {state.outgoing.length === 100 && <p>仅显示最近 100 条提交。</p>}
                </>
              ) : confirm.operation === 'pull' ? (
                <p>将获取远端更新并快进当前分支 {state.branch}。有分叉时停止。</p>
              ) : (
                <p>将永久丢弃 {confirm.path} 的未暂存修改。未跟踪文件会被删除。</p>
              )}
              <div className="modal-actions">
                <button className="button" onClick={() => setConfirm(undefined)}>
                  取消
                </button>
                <button
                  className={
                    'button ' + (confirm.operation === 'discard' ? 'danger-ghost' : 'primary')
                  }
                  disabled={confirm.operation === 'push' && !state.destination}
                  onClick={() => void perform(confirm.operation, confirm.path)}
                >
                  确认{operations[confirm.operation]}
                </button>
              </div>
            </div>
          </section>
        </div>
      )}
    </section>
  );
}
