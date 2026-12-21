import { Paged } from './Pagination';
import { useState, useEffect, useCallback } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  AudioLines,
  CheckCircle2,
  Database,
  FolderOpen,
  Plus,
  SlidersHorizontal,
} from 'lucide-react';
import type {
  StudioIndex,
  Snapshot,
  StudioAsset,
  SessionCard,
  AssetValue,
  StudioTool,
} from '@workbench/shared';
import { api } from './api';
import { formatDateTime } from './time';
import { Media, Workset } from './Workset';
import './studio.css';

function useIndex(pid: string, scope = '') {
  const [data, set] = useState<StudioIndex>(),
    [error, err] = useState('');
  const base = '/api/projects/' + pid + '/studio';
  const load = useCallback(
    () =>
      api<StudioIndex>(base + scope)
        .then((v) => {
          set(v);
          err('');
        })
        .catch((e) => err(e.message)),
    [base, scope],
  );
  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, 15000);
    return () => clearInterval(timer);
  }, [load]);
  return { data, error, load, base };
}
const active = (s: SessionCard) => ['OPEN', 'SEALED'].includes(s.state);
function Card({ s, open }: { s: SessionCard; open: () => void }) {
  return (
    <button className="studio-card" onClick={open}>
      <div className="studio-row">
        <small>
          {s.tool.name} · {s.ticketId ? 'T-' + s.ticketId.slice(0, 8).toUpperCase() : '独立使用'}
        </small>
        <ArrowUpRight size={16} />
      </div>
      <h3>{s.title}</h3>
      <div className="studio-row">
        <span>
          {
            { OPEN: 'AI 正在准备', SEALED: '等待处理', SUBMITTED: '已提交', CANCELLED: '已取消' }[
              s.state
            ]
          }
        </span>
        <b>
          {s.done} / {s.total}
        </b>
      </div>
      <progress value={s.done} max={s.total || 1} />
      <small>
        AI 已处理 {s.automatic} 项 · {formatDateTime(s.updatedAt)}
      </small>
    </button>
  );
}
export function TicketStudio({ pid, tid }: { pid: string; tid: string }) {
  const { data } = useIndex(pid, '?ticketId=' + tid);
  const sessions = data?.sessions.filter((s) => s.ticketId === tid) ?? [],
    links = data?.links.filter((l) => l.ticketId === tid) ?? [];
  if (!sessions.length && !links.length) return null;
  return (
    <div className="studio studio-ticket">
      <b>人工协作与固定资产</b>
      <div className="studio-grid">
        {sessions.map((s) => (
          <Card
            key={s.id}
            s={s}
            open={() => location.assign('/projects/' + pid + '/collaboration/' + s.id)}
          />
        ))}
      </div>
      {links.map((l) => (
        <a
          className="studio-link"
          key={l.assetId}
          href={'/projects/' + pid + '/assets/' + l.assetId + '?v=' + l.version}
        >
          {data?.assets.find((a) => a.id === l.assetId)?.name} · v{l.version}{' '}
          {data?.assets.find((a) => a.id === l.assetId)?.version !== l.version ? ' · 有新版本' : ''}
        </a>
      ))}
    </div>
  );
}

export default function Studio({
  snapshot,
  view,
  detail,
  navigate,
}: {
  snapshot: Snapshot;
  view: string;
  detail?: string;
  navigate: (path: string) => void;
}) {
  const pid = snapshot.project.id,
    root = '/projects/' + pid + '/';
  const { base, load, data, error } = useIndex(
    pid,
    view === 'collaboration' && detail ? '?sessionId=' + detail : '',
  );
  const [filter, search] = useState(''),
    [tool, pick] = useState<StudioTool>(),
    [busy, lock] = useState(false),
    [problem, fail] = useState(''),
    [message, say] = useState('');
  const [name, label] = useState(''),
    [file, choose] = useState<File>(),
    [path, source] = useState(''),
    [fromTicket, from] = useState(''),
    [upload, show] = useState(false);
  const [assetId, select] = useState(''),
    [target, identify] = useState(''),
    [json, input] = useState('');
  const open = (route: string) => navigate(root + route);
  const asset = data?.assets.find((a) => a.id === detail);
  const run = async (fn: () => Promise<void>) => {
    fail('');
    say('');
    lock(true);
    try {
      await fn();
      await load();
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      lock(false);
    }
  };
  if (!data) return <div>{error || '加载项目工具和资产…'}</div>;
  if (view === 'collaboration' && detail)
    return (
      <Workset
        key={detail}
        sid={detail}
        base={base}
        index={data}
        refresh={load}
        back={() => open('collaboration')}
      />
    );
  const assetUrl = (a: string) => base + '/assets/' + a;
  const start = async (t: StudioTool, a: string, v: number, targets: string[]) => {
    if (!a || !targets.length) throw Error('请选择资产并填写目标标识');
    const s = await api<SessionCard>(base + '/sessions', 'POST', {
      title: t.name + ' · ' + data.assets.find((x) => x.id === a)?.name,
      toolId: t.id,
      items: targets.map((target) => ({ assetId: a, version: v, target })),
    });
    open('collaboration/' + s.id);
  };
  const create = async () => {
    let uploaded;
    if (file) {
      if (file.size > 25 * 1024 * 1024) throw Error('上传不超过 25 MiB，较大文件请使用项目路径');
      const data = await new Promise<string>((res, rej) => {
        const reader = new FileReader();
        reader.onload = () => res(String(reader.result).split(',')[1]!);
        reader.onerror = () => rej(Error('无法读取素材'));
        reader.readAsDataURL(file);
      });
      uploaded = { name: file.name, data };
    }
    const values = json.trim()
      ? Object.entries(JSON.parse(json)).map(([target, value]) => ({ target, value }))
      : undefined;
    const asset = await api<StudioAsset>(base + '/assets', 'POST', {
      name: name.trim() || file?.name || path.split('/').at(-1),
      kind:
        file?.type.startsWith('audio/') || /\.(wav|mp3|ogg)$/i.test(path)
          ? '音频'
          : uploaded || path
            ? '媒体'
            : '标注',
      upload: uploaded,
      path: path || undefined,
      fromTicket: fromTicket || undefined,
      values,
    });
    await load();
    select(asset.id);
    show(false);
    label('');
    choose(undefined);
    source('');
    from('');
    input('');
    if (!tool) open('assets/' + asset.id);
  };
  const match = (text: string) => text.toLowerCase().includes(filter.toLowerCase());
  const list = data.sessions.filter(
    (s) => match(s.title + s.tool.name + (s.ticketId ?? '')) && (!tool || tool.id === s.tool.id),
  );
  const inbox = view === 'collaboration';
  return (
    <section className="studio full-panel">
      <div className="studio-row">
        <div>
          <div className="eyebrow">
            {inbox ? '人工协作' : view === 'tools' ? '项目工具' : '版本与引用'}
          </div>
          <h2>{inbox ? '待我处理' : view === 'tools' ? '工具库' : '资产库'}</h2>
        </div>
        <div className="studio-row left">
          {!detail && (
            <input
              type="search"
              aria-label="搜索"
              value={filter}
              placeholder="按名称或标识搜索"
              onChange={(e) => search(e.target.value)}
            />
          )}
          {view === 'assets' && !detail && (
            <button className="button primary" onClick={() => show(!upload)}>
              <Plus size={15} />
              新建资产
            </button>
          )}
          {inbox && (
            <button className="button" onClick={() => open('tools')}>
              打开工具库
            </button>
          )}
        </div>
      </div>
      {(problem || error) && <div role="alert">{problem || error}</div>}
      {message && <p role="status">{message}</p>}
      {upload && (
        <div className="studio-editor">
          <h3>新建资产</h3>
          <label>
            资产名称
            <input
              placeholder="例如 US1549 中文通话"
              value={name}
              onChange={(e) => label(e.target.value)}
            />
          </label>
          <label>
            上传素材（可选，最多 25 MiB）
            <input
              type="file"
              accept="audio/*,image/*,video/*"
              disabled={!!path}
              onChange={(e) => choose(e.target.files?.[0])}
            />
          </label>
          {!file && (
            <>
              <label>
                或从项目导入媒体（最多 512 MiB）
                <input
                  placeholder="相对路径，例如 public/voice.wav"
                  value={path}
                  onChange={(e) => source(e.target.value)}
                />
              </label>
              {path && (
                <select
                  aria-label="素材来源"
                  value={fromTicket}
                  onChange={(e) => from(e.target.value)}
                >
                  <option value="">项目当前目录</option>
                  {snapshot.tickets
                    .filter((t) => t.currentResultId)
                    .map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.title} · 固定成果
                      </option>
                    ))}
                </select>
              )}
            </>
          )}
          <label>
            初始标注（可选，目标标识与建议值的 JSON 对象）
            <textarea
              rows={2}
              placeholder={'{"boundary-01":3250,"boundary-02":6830}'}
              value={json}
              onChange={(e) => input(e.target.value)}
            />
          </label>
          <div className="studio-row left">
            <button
              disabled={busy || !(name.trim() || file || path)}
              className="button primary"
              onClick={() => void run(create)}
            >
              保存资产
            </button>
            <button className="button" onClick={() => show(false)}>
              取消
            </button>
          </div>
        </div>
      )}
      {inbox && (
        <>
          <Paged
            label="待处理协作"
            scope={JSON.stringify([filter, tool?.id])}
            items={list.filter(active)}
          >
            {(rows) => (
              <div className="studio-grid">
                {rows.map((s) => (
                  <Card key={s.id} s={s} open={() => open('collaboration/' + s.id)} />
                ))}
              </div>
            )}
          </Paged>
          {!list.some(active) && (
            <div className="studio-empty">
              <CheckCircle2 />
              暂无待处理协作
            </div>
          )}
          {snapshot.tickets
            .filter(
              (t) =>
                (!!t.pendingQuestion && !t.pendingQuestion.resolved) ||
                t.status === 'AWAITING_APPROVAL',
            )
            .map((t) => (
              <button key={t.id} className="studio-ref" onClick={() => open('tickets/' + t.id)}>
                {t.status === 'AWAITING_APPROVAL' ? '等待审批' : '等待答复'} · {t.title}{' '}
                <ArrowUpRight size={14} />
              </button>
            ))}
        </>
      )}
      {view === 'tools' && (
        <>
          {data.warnings.map((w) => (
            <p key={w}>{w}</p>
          ))}
          <Paged
            label="项目工具"
            scope={JSON.stringify([filter, tool?.id])}
            items={data.tools.filter((t) => match(t.name + t.description + t.id))}
          >
            {(rows) => (
              <div className="studio-grid">
                {rows.map((t) => (
                  <button
                    className={'studio-card ' + (tool?.id === t.id ? 'chosen' : '')}
                    key={t.id}
                    onClick={() => {
                      pick(t);
                      select('');
                      show(false);
                      search('');
                    }}
                  >
                    <div className="studio-row">
                      {t.kind === 'audio' ? <AudioLines /> : <SlidersHorizontal />}
                      <small>
                        {t.origin === 'builtin' ? '内置' : '项目'} · v{t.version}
                      </small>
                    </div>
                    <h3>{t.name}</h3>
                    <p>{t.description}</p>
                    <div className="studio-row">
                      <small>{data.sessions.filter((s) => s.tool.id === t.id).length} 次使用</small>
                      <b>打开工具 ↗</b>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </Paged>
          {tool && (
            <div className="studio-editor">
              <h3>{tool.name} · 新建工作集</h3>
              <div className="studio-row left">
                <select
                  aria-label="选择资产"
                  value={assetId}
                  onChange={(e) => select(e.target.value)}
                >
                  <option value="">选择项目资产</option>
                  {data.assets
                    .filter((a) => tool.kind !== 'audio' || a.source?.mime.startsWith('audio/'))
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name} · v{a.version}
                      </option>
                    ))}
                </select>
                <button className="button" onClick={() => show(!upload)}>
                  导入新素材
                </button>
              </div>
              <label>
                目标标识（每行一个，已有标识将加载原始值）
                <textarea
                  rows={2}
                  value={target}
                  placeholder="boundary-003"
                  onChange={(e) => identify(e.target.value)}
                />
              </label>
              <button
                className="button primary"
                disabled={!assetId || !target.trim() || busy}
                onClick={() =>
                  void run(() =>
                    start(
                      tool,
                      assetId,
                      data.assets.find((a) => a.id === assetId)!.version,
                      target
                        .trim()
                        .split('\n')
                        .map((t) => t.trim())
                        .filter(Boolean),
                    ),
                  )
                }
              >
                开始独立编辑
              </button>
            </div>
          )}
          <p>
            项目工具从 <code>.workbench/tools/</code> 自动加载。可让 Assistant
            为项目开发或改进工具。
          </p>
        </>
      )}
      {view === 'assets' &&
        (detail ? (
          asset ? (
            <AssetView
              key={asset.id}
              a={asset}
              base={assetUrl(asset.id)}
              data={data}
              snapshot={snapshot}
              back={() => open('assets')}
              run={run}
              start={start}
              say={say}
              busy={busy}
            />
          ) : (
            <p>没有找到该资产</p>
          )
        ) : (
          <>
            <Paged
              label="资产"
              scope={JSON.stringify([filter, tool?.id])}
              items={data.assets.filter((a) => match(a.name + a.kind + a.id + a.source?.path))}
            >
              {(rows) => (
                <div className="studio-grid">
                  {rows.map((a) => (
                    <button
                      className="studio-card"
                      key={a.id}
                      onClick={() => open('assets/' + a.id)}
                    >
                      <div className="studio-row">
                        <Database size={18} />
                        <small>
                          {a.kind} · v{a.version}
                        </small>
                      </div>
                      <h3>{a.name}</h3>
                      <small>
                        AS-{a.id.slice(0, 8).toUpperCase()} ·{' '}
                        {data.links.filter((l) => l.assetId === a.id).length} 个 Ticket 引用
                      </small>
                    </button>
                  ))}
                </div>
              )}
            </Paged>
            {!data.assets.length && (
              <div className="studio-empty">
                <FolderOpen />
                导入素材或保存一份标注，供工具与 Ticket 复用。
              </div>
            )}
          </>
        ))}
      {view !== 'assets' && (
        <>
          <h3>使用记录</h3>
          <Paged
            label="使用记录"
            scope={JSON.stringify([filter, tool?.id])}
            items={list.filter((s) => !inbox || !active(s))}
          >
            {(rows) => (
              <div className="studio-grid">
                {rows.map((s) => (
                  <Card key={s.id} s={s} open={() => open('collaboration/' + s.id)} />
                ))}
              </div>
            )}
          </Paged>
        </>
      )}
    </section>
  );
}

function AssetView({
  a,
  base,
  data,
  snapshot,
  back,
  run,
  start,
  say,
  busy,
}: {
  a: StudioAsset;
  base: string;
  data: StudioIndex;
  snapshot: Snapshot;
  back: () => void;
  run: (f: () => Promise<void>) => Promise<void>;
  start: (t: StudioTool, a: string, v: number, targets: string[]) => Promise<void>;
  say: (v: string) => void;
  busy: boolean;
}) {
  const [goal, describe] = useState('');
  const [v, version] = useState(Number(new URLSearchParams(location.search).get('v')) || a.version),
    [values, set] = useState<Record<string, AssetValue>>({}),
    [tid, ticket] = useState(''),
    [tool, pick] = useState(a.source?.mime.startsWith('audio/') ? 'audio-segmenter' : 'review'),
    [target, edit] = useState(''),
    [error, fail] = useState('');
  const ref = '@asset(' + a.id + '@' + v + ')';
  useEffect(() => {
    const ac = new AbortController();
    set({});
    fail('');
    api<{ values: Record<string, AssetValue> }>(base + '/versions/' + v, 'GET', undefined, {
      signal: ac.signal,
    })
      .then((d) => set(d.values))
      .catch((e) => {
        if (!ac.signal.aborted) fail(e.message);
      });
    return () => ac.abort();
  }, [base, v]);
  const records = data.links.filter((l) => l.assetId === a.id);
  return (
    <>
      <button className="back-button" onClick={back}>
        <ArrowLeft size={14} />
        全部资产
      </button>
      <div className="studio-row">
        <h2>{a.name}</h2>
        <select aria-label="选择版本" value={v} onChange={(e) => version(+e.target.value)}>
          {Array.from({ length: a.version }, (_, i) => (
            <option key={i} value={i + 1}>
              v{i + 1}
              {i + 1 === a.version ? ' · 最新' : ''}
            </option>
          ))}
        </select>
      </div>
      {error && <p role="alert">{error}</p>}
      {a.source && (
        <>
          <Media url={base + '/media'} mime={a.source.mime} />
          <small>
            {a.source.path || a.source.filename} · SHA-256 {a.source.sha256}
          </small>
        </>
      )}
      <div className="studio-editor">
        <div className="studio-row left">
          <code>{ref}</code>
          <button
            className="button"
            onClick={() =>
              void run(async () => {
                await navigator.clipboard.writeText(ref);
                say('已复制，可粘贴到 Ticket 描述或 Assistant');
              })
            }
          >
            复制引用
          </button>
          <a href={base + '/versions/' + v} download={a.name + '-v' + v + '.json'}>
            下载 JSON
          </a>
        </div>
        <div className="studio-row left">
          <select aria-label="关联 Ticket" value={tid} onChange={(e) => ticket(e.target.value)}>
            <option value="">选择 Ticket</option>
            {snapshot.tickets
              .filter((t) => !['DONE', 'CANCELLED', 'IN_PROGRESS'].includes(t.status))
              .map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
          </select>
          <button
            disabled={!tid || busy}
            className="button"
            onClick={() =>
              void run(async () => {
                await api(base + '/link', 'POST', { ticketId: tid, version: v });
                say('已固定引用 v' + v);
              })
            }
          >
            关联当前版本
          </button>
        </div>
        <details>
          <summary>从当前版本创建 Ticket</summary>
          <label>
            开发需求
            <textarea
              rows={3}
              value={goal}
              onChange={(e) => describe(e.target.value)}
              placeholder="说明如何使用本次结果"
            />
          </label>
          <button
            className="button primary"
            disabled={busy || !goal.trim()}
            onClick={() =>
              void run(async () => {
                const ticket = await api<{ id: string }>(
                  '/api/projects/' + a.projectId + '/tickets',
                  'POST',
                  {
                    title: goal.trim().slice(0, 80),
                    description: goal.trim() + '\n固定引用 ' + ref,
                    executionAuthorization: 'REQUIRES_APPROVAL',
                  },
                );
                location.assign('/projects/' + a.projectId + '/tickets/' + ticket.id);
              })
            }
          >
            创建并分析方案
          </button>
        </details>
        {records.map((l) => (
          <a
            key={l.ticketId}
            className="studio-link"
            href={'/projects/' + a.projectId + '/tickets/' + l.ticketId}
          >
            T-{l.ticketId.slice(0, 8).toUpperCase()} · v{l.version}{' '}
            {l.version !== a.version ? ' · 可用新版本' : ''}
          </a>
        ))}
      </div>
      <h3>业务目标 · {Object.keys(values).length}</h3>
      <div className="studio-values">
        {Object.entries(values).map(([k, x]) => (
          <button key={k} className="studio-ref" onClick={() => edit(k)}>
            <strong>{k}</strong>
            <code>{JSON.stringify(x.value).slice(0, 250)}</code>
            <small>{x.human ? '人工确认' : '初始或自动'}</small>
          </button>
        ))}
      </div>
      <div className="studio-row left">
        <select aria-label="使用工具" value={tool} onChange={(e) => pick(e.target.value)}>
          {data.tools
            .filter((t) => t.kind !== 'audio' || a.source?.mime.startsWith('audio/'))
            .map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
        </select>
        <input
          placeholder="填写或点选目标标识"
          value={target}
          onChange={(e) => edit(e.target.value)}
        />
        <button
          className="button primary"
          disabled={busy || !target.trim()}
          onClick={() =>
            void run(() =>
              start(
                data.tools.find((t) => t.id === tool)!,
                a.id,
                v,
                [target],
              ),
            )
          }
        >
          打开工具
        </button>
      </div>
    </>
  );
}
