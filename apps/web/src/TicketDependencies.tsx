import { useEffect, useState } from 'react';
import type { Ticket } from '@workbench/shared';
import { api } from './api';

type Summary = Pick<Ticket, 'id' | 'title' | 'status' | 'currentResultId'>;
type Detail = {
  ready: boolean;
  reasons: string[];
  stale: boolean;
  dependencies: Summary[];
  dependents: Summary[];
  usedInputs: Record<string, string>;
};
export function TicketDependencies({
  ticket,
  tickets,
  locked,
  onStale,
}: {
  ticket: Ticket;
  tickets: Ticket[];
  locked: boolean;
  onStale: (stale: boolean) => void;
}) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [selection, setSelection] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setDetail(null);
    setError('');
    setEditing(false);
    const load = async () => {
      try {
        const next = await api<Detail>(`/api/tickets/${ticket.id}/dependencies`, 'GET', undefined, {
          signal: controller.signal,
        });
        if (!disposed) {
          setDetail(next);
          setError('');
          onStale(next.stale);
        }
      } catch (e) {
        if (!disposed) setError(e instanceof Error ? e.message : '依赖加载失败');
      } finally {
        if (!disposed) timer = setTimeout(() => void load(), 2000);
      }
    };
    void load();
    return () => {
      disposed = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [ticket.id, onStale]);
  const save = async () => {
    setSaving(true);
    try {
      setDetail(
        await api<Detail>(`/api/tickets/${ticket.id}/dependencies`, 'PUT', {
          dependsOn: selection,
        }),
      );
      setEditing(false);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : '依赖保存失败');
    } finally {
      setSaving(false);
    }
  };
  const link = (item: Summary) => (
    <a href={`/projects/${ticket.projectId}/tickets/${item.id}`}>
      T-{item.id.slice(0, 8).toUpperCase()} · {item.title} · {item.status}
    </a>
  );
  return (
    <section className="ticket-dependencies" aria-label="Ticket 依赖">
      <div className="section-heading">
        <h3>Ticket 依赖</h3>
        {!locked && !['ANALYZING', 'DONE', 'CANCELLED'].includes(ticket.status) && (
          <button
            className="button"
            onClick={() => {
              setSelection(detail?.dependencies.map((t) => t.id) ?? []);
              setEditing(!editing);
            }}
          >
            {editing ? '取消修改依赖' : '修改依赖'}
          </button>
        )}
      </div>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {detail && (
        <>
          {detail.dependencies.length ? (
            <ul>
              {detail.dependencies.map((t) => (
                <li key={t.id}>{link(t)}</li>
              ))}
            </ul>
          ) : (
            <p className="muted">没有前置依赖。</p>
          )}
          {!detail.ready && (
            <div className="dependency-wait" role="status">
              <strong>等待上游成果</strong>
              <ul>
                {detail.reasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
              <p>等待期间不占开发执行位，依赖满足且已授权后自动执行。</p>
            </div>
          )}
          {detail.stale && (
            <p className="error-text" role="status">
              上游成果已更新或正在返工，当前成果基于旧版本。请提交修改意见更新此
              Ticket，再验证和验收。
            </p>
          )}
          {!!detail.dependents.length && (
            <>
              <h4>阻塞的后续 Ticket</h4>
              <ul>
                {detail.dependents.map((t) => (
                  <li key={t.id}>{link(t)}</li>
                ))}
              </ul>
            </>
          )}
          {!!Object.keys(detail.usedInputs).length && (
            <details>
              <summary>采用的上游成果版本</summary>
              <ul>
                {Object.entries(detail.usedInputs).map(([key, value]) => (
                  <li key={key}>
                    T-{key.slice(0, 8).toUpperCase()} · 成果 {value.slice(0, 8)}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      {editing && (
        <div className="dependency-editor">
          <p>选择同一项目的前置 Ticket，保存后重新分析方案。</p>
          {tickets
            .filter((t) => t.id !== ticket.id && t.purpose === 'DEVELOPMENT')
            .map((t) => (
              <label key={t.id}>
                <input
                  type="checkbox"
                  checked={selection.includes(t.id)}
                  onChange={(e) =>
                    setSelection(
                      e.target.checked
                        ? [...selection, t.id]
                        : selection.filter((id) => id !== t.id),
                    )
                  }
                />
                {t.title} · T-{t.id.slice(0, 8).toUpperCase()}
              </label>
            ))}
          <button className="button primary" disabled={saving} onClick={() => void save()}>
            保存依赖
          </button>
        </div>
      )}
    </section>
  );
}
