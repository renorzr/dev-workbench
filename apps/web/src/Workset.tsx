import { useEffect, useState, useRef } from 'react';
import type {
  StudioIndex,
  StudioSession,
  WorkItem,
  StudioAsset,
  AssetValue,
} from '@workbench/shared';
import { api } from './api';
import { Waveform, ToolFrame } from './StudioMedia';
import { ArrowLeft, Check, RotateCcw } from 'lucide-react';

const choices = {
  pending: '待处理',
  accepted: '已采纳',
  adjusted: '已调整',
  return: '退回 AI',
  issue: '异常',
  auto: 'AI 结果',
};
const filters = { pending: '待处理', handled: '已处理', all: '工作集', auto: 'AI 结果' };
type Mode = keyof typeof filters;
type Change = Pick<WorkItem, 'id' | 'decision' | 'value' | 'note'>;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
export function Workset({
  base,
  sid,
  index,
  refresh,
  back,
}: {
  base: string;
  sid: string;
  index: StudioIndex;
  refresh: () => void;
  back: () => void;
}) {
  const path = base + '/sessions/' + sid;
  const [s, set] = useState<StudioSession>(),
    [error, fail] = useState(''),
    [busy, lock] = useState(false),
    [selected, pick] = useState(''),
    [filter, mode] = useState<Mode>('pending'),
    [dirty, mark] = useState(false),
    [editorEpoch, resetEditor] = useState(0),
    [query, search] = useState(''),
    [adding, add] = useState(''),
    [saved, say] = useState(''),
    [threshold, cutoff] = useState(1);
  const [more, expand] = useState<{ assetId: string; targets: string[] }>(),
    [extra, choose] = useState('');
  const current = useRef<StudioSession | undefined>(undefined);
  function update(next: StudioSession) {
    current.current = next;
    set(next);
  }
  async function load() {
    try {
      const before = current.current;
      const next = await api<StudioSession>(path);
      if (before !== current.current) return;
      if (!before && next.state === 'SUBMITTED') mode('all');
      if (!before || before.revision !== next.revision || before.state !== next.state) {
        update(next);
        resetEditor((n) => n + 1);
        refresh();
      }
    } catch (e) {
      fail(message(e));
    }
  }
  useEffect(() => {
    void load();
  }, [path]);
  useEffect(() => {
    if (dirty || busy || !s || !['OPEN', 'SEALED'].includes(s.state)) return;
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [busy, dirty, s?.state]);
  useEffect(() => {
    if (!dirty) return;
    const fn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', fn);
    return () => window.removeEventListener('beforeunload', fn);
  }, [dirty]);
  async function act(endpoint: string, body: unknown) {
    if (busy || !s) return;
    lock(true);
    fail('');
    try {
      if (endpoint === 'save-tool') {
        const r = await api<{ path: string }>(path + '/save-tool', 'POST', {});
        say('已写入 ' + r.path + '，等待纳入 Git 提交');
        refresh();
        return;
      }
      if (endpoint === 'cancel') {
        await api(path + '/cancel', 'POST', { revision: s.revision });
        refresh();
        back();
        return;
      }
      const next = await api<StudioSession>(path + '/' + endpoint, 'POST', body);
      update(next);
      resetEditor((n) => n + 1);
      refresh();
      mark(false);
      add('');
      expand(undefined);
      mode(endpoint === 'submit' ? 'all' : 'pending');
      pick('');
      say(endpoint === 'sync' ? '已同步，冲突项需重新确认' : '');
    } catch (e) {
      fail(message(e));
    } finally {
      lock(false);
    }
  }
  const queue = useRef(Promise.resolve());
  function save(changes: Change[]) {
    lock(true);
    const job = queue.current.then(async () => {
      const before = current.current!;
      const next = await api<StudioSession>(path, 'PATCH', { revision: before.revision, changes });
      update(next);
      fail('');
      say('已保存');
      mark(false);
      if (changes.some((i) => i.decision !== 'pending')) pick('');
    });
    queue.current = job
      .catch((e) => {
        fail(message(e));
        mark(true);
      })
      .finally(() => lock(false));
    return queue.current;
  }
  if (!s) return <p>{error || '正在打开工作集…'}</p>;
  const readonly = ['SUBMITTED', 'CANCELLED'].includes(s.state);
  const automatic = s.items.filter((i) => i.decision === 'auto'),
    regular = s.items.filter((i) => i.decision !== 'auto'),
    pending = regular.filter((i) => i.decision === 'pending'),
    handled = regular.filter((i) => i.decision !== 'pending');
  const groups = { pending, all: regular, handled, auto: automatic };
  const asset = (i: WorkItem) => index.assets.find((a) => a.id === i.assetId);
  const shown = groups[filter].filter(
    (i) =>
      (!query ||
        [asset(i)?.name, i.target, i.reason]
          .join(' ')
          .toLowerCase()
          .includes(query.toLowerCase())) &&
      (i.confidence ?? 1) <= threshold,
  );
  const item = shown.find((i) => i.id === selected) ?? shown[0];
  const frozen = busy || dirty;
  const complete = () => void act('submit', { revision: s.revision });
  return (
    <section className="full-panel studio">
      <button className="back-button" disabled={frozen} onClick={back}>
        <ArrowLeft size={15} /> 协作记录
      </button>
      <div className="studio-row">
        <div>
          <div className="eyebrow">
            {s.tool.name} · v{s.tool.version} · {s.ticketId ? '人工协作' : '独立使用'}
          </div>
          <h2>{s.title}</h2>
        </div>
        {s.ticketId && (
          <a href={'/projects/' + s.projectId + '/tickets/' + s.ticketId}>
            T-{s.ticketId.slice(0, 8).toUpperCase()}
          </a>
        )}
      </div>
      <div className="studio-row">
        <span>
          {s.state === 'OPEN'
            ? 'AI 仍可追加事项，可先处理已有内容'
            : s.state === 'SUBMITTED'
              ? '已提交 · ' + s.summary
              : s.state === 'CANCELLED'
                ? '已取消'
                : '工作集已封存'}{' '}
          · AI 自动处理 {automatic.length} 项
        </span>
        <strong>
          {handled.length} / {regular.length} 已处理
        </strong>
      </div>
      <progress value={handled.length} max={regular.length || 1} />
      <div className="studio-row left">
        {(Object.keys(filters) as Mode[]).map((k) => (
          <button
            key={k}
            className={'button ' + (filter === k ? 'primary' : '')}
            disabled={frozen}
            onClick={() => {
              mode(k);
              pick('');
              search('');
              cutoff(1);
            }}
          >
            {filters[k]} {groups[k].length}
          </button>
        ))}
        {filter === 'auto' && automatic.length > 0 && (
          <button
            className="button"
            onClick={() => {
              const i = shown[Math.floor(Math.random() * shown.length)];
              if (i) pick(i.id);
            }}
          >
            随机抽查
          </button>
        )}
        <small aria-live="polite">{busy ? '正在保存…' : dirty ? '草稿待保存' : saved}</small>
      </div>
      {error && (
        <div role="alert">
          {error}{' '}
          <button
            className="button"
            onClick={() => {
              if (!dirty || window.confirm('重新载入将放弃当前未保存的修改，继续吗？'))
                location.reload();
            }}
          >
            重新载入
          </button>
        </div>
      )}
      <div className="studio-split">
        <aside>
          <input
            type="search"
            aria-label="搜索工作集"
            placeholder="搜索素材、目标或原因"
            disabled={frozen}
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          {s.items.some((i) => i.confidence !== undefined) && (
            <select
              aria-label="置信度上限"
              disabled={frozen}
              value={threshold}
              onChange={(e) => cutoff(+e.target.value)}
            >
              {[1, 0.9, 0.75, 0.5].map((v) => (
                <option key={v} value={v}>
                  {v === 1 ? '全部置信度' : '置信度 ≤ ' + Math.round(v * 100) + '%'}
                </option>
              ))}
            </select>
          )}
          <div className="studio-items">
            {shown.map((i) => (
              <button
                key={i.id}
                className={i === item ? 'chosen' : ''}
                disabled={frozen}
                onClick={() => pick(i.id)}
              >
                <b>{i.target}</b>
                <small>
                  {asset(i)?.name} · {choices[i.decision]}{' '}
                  {i.confidence !== undefined ? Math.round(i.confidence * 100) + '%' : ''}
                </small>
              </button>
            ))}
          </div>
          {filter === 'pending' && !readonly && shown.length > 1 && (
            <button
              className="button"
              disabled={frozen}
              onClick={() => {
                if (window.confirm('采纳当前筛选出的 ' + shown.length + ' 条原始建议？'))
                  void save(
                    shown.map((i) => ({
                      id: i.id,
                      decision: 'accepted',
                      value: i.suggestion,
                      note: i.note,
                    })),
                  );
              }}
            >
              批量采纳筛选结果
            </button>
          )}
        </aside>
        {item ? (
          <Editor
            key={item.id + ':' + editorEpoch + ':' + item.decision}
            s={s}
            base={base}
            item={item}
            asset={asset(item)}
            busy={busy}
            save={save}
            mark={mark}
            readonly={readonly}
            skip={() => {
              const other = shown[(shown.indexOf(item) + 1) % shown.length];
              if (other) pick(other.id);
            }}
          />
        ) : (
          <div className="studio-empty">
            {!pending.length && filter === 'pending'
              ? '所有人工事项已处理，可查看已处理结果或提交。'
              : '没有匹配的事项'}
          </div>
        )}
      </div>
      {!readonly && s.state === 'SEALED' && (
        <div className="studio-row left">
          <select
            aria-label="选择要扩展的素材"
            onChange={(e) => {
              expand(undefined);
              choose(e.target.value);
            }}
            value={extra}
          >
            <option value="">扩大复核范围…</option>
            {index.assets.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          {extra && (
            <button
              className="button"
              disabled={frozen}
              onClick={async () => {
                try {
                  const list = s.items.filter((i) => i.assetId === extra),
                    keys = new Set(list.map((i) => i.target));
                  const a = await api<{ values: Record<string, AssetValue> }>(
                    base + '/assets/' + extra + '/versions/' + list[0]!.version,
                  );
                  expand({
                    assetId: extra,
                    targets: Object.keys(a.values).filter((k) => !keys.has(k)),
                  });
                } catch (e) {
                  fail(message(e));
                }
              }}
            >
              查看其他目标
            </button>
          )}
          {more &&
            (more.targets.length ? (
              <>
                <select
                  aria-label="加入复核的目标"
                  value=""
                  disabled={frozen}
                  onChange={(e) =>
                    e.target.value &&
                    void act('include', {
                      revision: s.revision,
                      assetId: more.assetId,
                      targets: [e.target.value],
                    })
                  }
                >
                  <option value="">选择并加入复核</option>
                  {more.targets.map((t) => (
                    <option key={t}>{t}</option>
                  ))}
                </select>
                <button
                  className="button"
                  disabled={frozen}
                  onClick={() => {
                    if (confirm('再加入 ' + more.targets.length + ' 个目标？'))
                      void act('include', {
                        revision: s.revision,
                        assetId: more.assetId,
                        targets: more.targets,
                      });
                  }}
                >
                  全部加入
                </button>
              </>
            ) : (
              <small>没有其他目标</small>
            ))}
        </div>
      )}
      {!s.jobId && !readonly && (
        <div className="studio-row left">
          <input
            aria-label="新增目标"
            placeholder="另一个切分点或目标标识"
            value={adding}
            onChange={(e) => add(e.target.value)}
          />
          <button
            className="button"
            disabled={!adding.trim() || frozen}
            onClick={() =>
              void act('items', {
                items: [
                  { assetId: s.items[0]!.assetId, version: s.items[0]!.version, target: adding },
                ],
              })
            }
          >
            添加目标
          </button>
        </div>
      )}
      <div className="studio-row">
        <div className="studio-row left">
          {s.tool.origin === 'temporary' && (
            <button disabled={frozen} className="button" onClick={() => void act('save-tool', {})}>
              保存到项目工具库
            </button>
          )}
          {!readonly &&
            s.state === 'SEALED' &&
            s.items.some((i) => i.version !== (asset(i)?.version ?? i.version)) && (
              <button
                className="button"
                disabled={frozen}
                onClick={() => void act('sync', { revision: s.revision })}
              >
                同步最新版本
              </button>
            )}
          {!readonly && !s.jobId && (
            <button
              className="button"
              disabled={frozen}
              onClick={() => {
                if (confirm('取消本次独立编辑？')) void act('cancel', {});
              }}
            >
              取消编辑
            </button>
          )}
        </div>
        {!readonly && (
          <button
            className="button primary"
            disabled={frozen || s.state !== 'SEALED' || pending.some((i) => i.required)}
            onClick={complete}
          >
            {s.jobId ? '提交结果并继续开发' : '保存为资产版本'}
          </button>
        )}
      </div>
      {s.state === 'SUBMITTED' &&
        Object.entries(s.versions).map(([a, v]) => (
          <a
            className="studio-link"
            key={a}
            href={'/projects/' + s.projectId + '/assets/' + a + '?v=' + v}
          >
            查看 {index.assets.find((x) => x.id === a)?.name} · v{v}
          </a>
        ))}
    </section>
  );
}

function Editor({
  s,
  base,
  item,
  asset,
  busy,
  save,
  mark,
  readonly,
  skip,
}: {
  s: StudioSession;
  base: string;
  item: WorkItem;
  asset?: StudioAsset;
  busy: boolean;
  save: (changes: Change[]) => Promise<void>;
  mark: (v: boolean) => void;
  readonly: boolean;
  skip: () => void;
}) {
  const [raw, write] = useState(JSON.stringify(item.value, null, 2)),
    [note, explain] = useState(item.note),
    [duration, limit] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const auto = item.decision === 'auto',
    locked = readonly || auto;
  let value: unknown;
  let valid = true;
  try {
    value = JSON.parse(raw);
  } catch {
    valid = false;
  }
  const media = base + '/assets/' + item.assetId + '/media';
  const audio = s.tool.kind === 'audio';
  if (
    audio &&
    (!Number.isSafeInteger(value) ||
      Number(value) < 0 ||
      (duration > 0 && Number(value) > duration))
  )
    valid = false;
  function draft(text: string, reason: string) {
    if (locked) return;
    write(text);
    explain(reason);
    mark(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      try {
        const v = JSON.parse(text);
        if (audio && (!Number.isSafeInteger(v) || v < 0 || (duration > 0 && v > duration))) return;
        void save([{ id: item.id, decision: 'pending', value: v, note: reason }]);
      } catch {}
    }, 450);
  }
  useEffect(() => () => clearTimeout(timer.current), []);
  function decide(decision: WorkItem['decision']) {
    clearTimeout(timer.current);
    void save([{ id: item.id, decision, value: valid ? value : item.value, note }]);
  }
  return (
    <article className="studio-editor">
      <div className="studio-row">
        <h3>{item.target}</h3>
        <span>
          {asset?.name} · v{item.version}
        </span>
      </div>
      <div className="studio-suggestion">
        <b>AI 建议</b> {JSON.stringify(item.suggestion)} {item.reason && <p>{item.reason}</p>}
      </div>
      {audio ? (
        <Waveform
          size={asset?.source?.size}
          src={media}
          ms={Number(value) || 0}
          disabled={locked || busy}
          set={(n) => draft(String(n), note)}
          onDuration={limit}
        />
      ) : (
        <>
          {asset?.source && <Media mime={asset.source.mime} url={media} />}
          {s.tool.html && !locked && (
            <ToolFrame
              html={s.tool.html}
              item={item}
              save={(v) => draft(JSON.stringify(v), note)}
            />
          )}
          <label>
            结果（JSON）
            <textarea
              readOnly={locked}
              value={raw}
              onChange={(e) => draft(e.target.value, note)}
              rows={4}
            />
          </label>
        </>
      )}
      {!valid && (
        <div role="alert">
          请填写有效的{audio ? '音频位置' : ' JSON 值'}，修改尚未保存。
          <button className="button" onClick={() => draft(JSON.stringify(item.value), item.note)}>
            <RotateCcw size={14} />
            恢复
          </button>
        </div>
      )}
      {(!locked || note) && (
        <label>
          备注
          <textarea
            rows={2}
            readOnly={locked}
            value={note}
            placeholder={s.jobId ? '退回 AI 或标记异常时请填写原因' : '标记异常时请填写原因'}
            onChange={(e) => draft(raw, e.target.value)}
          />
        </label>
      )}
      {!readonly && (
        <div className="studio-row left">
          {auto ? (
            <button className="button" disabled={busy} onClick={() => decide('pending')}>
              加入人工复核
            </button>
          ) : (
            <>
              <button
                className="button primary"
                disabled={busy || !valid}
                onClick={() => decide('adjusted')}
              >
                <Check size={15} />
                确认当前值
              </button>
              <button
                className="button"
                disabled={busy || (audio && duration > 0 && Number(item.suggestion) > duration)}
                onClick={() => decide('accepted')}
              >
                采纳原建议
              </button>
              {s.jobId && (
                <button
                  className="button"
                  disabled={busy || !note.trim()}
                  onClick={() => decide('return')}
                >
                  退回 AI
                </button>
              )}
              <button
                className="button"
                disabled={busy || !note.trim()}
                onClick={() => decide('issue')}
              >
                标记异常
              </button>
              <button
                className="button"
                disabled={
                  busy ||
                  !valid ||
                  raw !== JSON.stringify(item.value, null, 2) ||
                  note !== item.note
                }
                onClick={skip}
              >
                暂时跳过
              </button>
            </>
          )}
        </div>
      )}
    </article>
  );
}
export function Media({ mime, url }: { mime: string; url: string }) {
  if (mime.startsWith('audio/')) return <audio src={url} controls preload="metadata" />;
  if (mime.startsWith('video/')) return <video src={url} controls playsInline preload="metadata" />;
  return (
    <a href={url} target="_blank" rel="noreferrer">
      <img src={url} alt="查看原图" />
    </a>
  );
}
