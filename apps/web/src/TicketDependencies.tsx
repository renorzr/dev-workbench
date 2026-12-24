import { TicketNumber, TicketNumberCopy, ticketNumber } from './TicketNumber';
import { useEffect, useState } from 'react';
import type { Ticket } from '@workbench/shared';
import { api, schedulePoll, ticketPollDelay } from './api';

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
        if (!disposed) schedulePoll(controller.signal, ticketPollDelay(ticket.status, 2000), load);
      }
    };
    void load();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [ticket.id, ticket.status, onStale]);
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
    <>
      <a href={`/projects/${ticket.projectId}/tickets/${item.id}`}>{item.title}</a>{' '}
      <TicketNumber id={item.id} />
    </>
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
          {detail.dependencies.length || detail.dependents.length ? (
            <details>
              <summary>
                {detail.dependencies.length} 项前置 · {detail.dependents.length} 项后续
              </summary>
              {detail.dependencies.length > 0 && (
                <>
                  <h4>前置 Ticket</h4>
                  <ul>
                    {detail.dependencies.map((t) => (
                      <li key={t.id}>{link(t)}</li>
                    ))}
                  </ul>
                </>
              )}
              {detail.dependents.length > 0 && (
                <>
                  <h4>后续 Ticket</h4>
                  <ul>
                    {detail.dependents.map((t) => (
                      <li key={t.id}>{link(t)}</li>
                    ))}
                  </ul>
                </>
              )}
              {Object.keys(detail.usedInputs).length > 0 && (
                <>
                  <h4>采用的上游成果</h4>
                  <ul>
                    {Object.entries(detail.usedInputs).map(([key, value]) => (
                      <li key={key}>
                        <TicketNumber id={key} /> · {value.slice(0, 8)}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </details>
          ) : (
            <p className="muted">无依赖</p>
          )}
          {!detail.ready && (
            <div className="dependency-wait" role="status">
              <strong>等待上游成果</strong>
              <ul>
                {detail.reasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            </div>
          )}
          {detail.stale && (
            <p className="error-text" role="status">
              上游版本已变化，需要更新后再验收。
            </p>
          )}
        </>
      )}
      {editing && (
        <div className="dependency-editor">
          <p>选择前置 Ticket</p>
          <div className="dependency-options">
            {tickets
              .filter((t) => t.id !== ticket.id && t.purpose === 'DEVELOPMENT')
              .map((t) => (
                <div className="dependency-option" key={t.id}>
                  <label className="dependency-choice">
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
                    {t.title} · {ticketNumber(t.id)}
                  </label>
                  <TicketNumberCopy id={t.id} />
                </div>
              ))}
          </div>
          <button className="button primary" disabled={saving} onClick={() => void save()}>
            保存依赖
          </button>
        </div>
      )}
    </section>
  );
}
