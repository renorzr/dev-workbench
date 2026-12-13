import { useEffect, useState } from 'react';
import type { MainlineDetail, Project } from '@workbench/shared';
import { api } from './api';
import { MainlineWorkspaceChanges } from './MainlineWorkspaceChanges';

type Detail = MainlineDetail & {
  items: (MainlineDetail & { ticketId: string; title: string; resultId: string | null })[];
};
export function ProjectMainlinePanel({ project }: { project: Project }) {
  const [detail, setDetail] = useState<Detail | null>(null),
    [selection, setSelection] = useState<string[]>([]),
    [error, setError] = useState(''),
    [sending, setSending] = useState(false);
  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const d = await api<Detail>(`/api/projects/${project.id}/mainline`, 'GET', undefined, {
          signal: controller.signal,
        });
        if (!disposed) setDetail(d);
      } catch (e) {
        if (!disposed) setError(e instanceof Error ? e.message : '合入情况加载失败');
      } finally {
        if (!disposed) timer = setTimeout(() => void load(), 3000);
      }
    };
    setDetail(null);
    setSelection([]);
    setError('');
    void load();
    return () => {
      disposed = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [project.id]);
  const pending = detail?.items.filter((item) => item.state !== 'INCLUDED') ?? [];
  const selected = pending.filter((item) => selection.includes(item.ticketId) && item.resultId);
  const submit = async () => {
    if (!detail?.head || !selected.length) return;
    setSending(true);
    setError('');
    try {
      await api(`/api/projects/${project.id}/mainline`, 'POST', {
        expectedMain: detail.head,
        items: selected.map((item) => ({ ticketId: item.ticketId, resultId: item.resultId })),
      });
      setSelection([]);
      setDetail(await api(`/api/projects/${project.id}/mainline`));
    } catch (e) {
      setError(e instanceof Error ? e.message : '补合请求失败');
    } finally {
      setSending(false);
    }
  };
  return (
    <section className="ticket-acceptance" aria-label="主分支成果整合">
      <h3>主分支成果整合</h3>
      <p>验收成功后自动合入 {project.defaultBranch}。下方可检查并补合历史遗漏的成果。</p>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {detail && !pending.length && <p>所有可确认的已验收成果均已合入默认分支。</p>}
      {!!pending.length && (
        <>
          <ul className="mainline-history">
            {pending.map((item) => (
              <li key={item.ticketId}>
                <label>
                  <input
                    type="checkbox"
                    checked={selection.includes(item.ticketId)}
                    disabled={
                      sending ||
                      !item.resultId ||
                      item.state !== 'FAST_FORWARD' ||
                      !!item.dirty ||
                      ['PENDING', 'RUNNING'].includes(item.integration?.status ?? '')
                    }
                    onChange={(e) =>
                      setSelection((ids) =>
                        e.target.checked
                          ? [...ids, item.ticketId]
                          : ids.filter((id) => id !== item.ticketId),
                      )
                    }
                  />
                  <a href={`/projects/${project.id}/tickets/${item.ticketId}`}>{item.title}</a>
                </label>
                <p>
                  {item.state === 'FAST_FORWARD'
                    ? '固定成果可直接补合'
                    : item.state === 'DIVERGED'
                      ? '存在分叉，请进入 Ticket 同步主分支并重新验证'
                      : '缺少固定成果或无法确认，请进入 Ticket 核对'}
                </p>
                {item.integration && (
                  <p>
                    {item.integration.status}
                    {item.integration.error ? `：${item.integration.error}` : ''}
                  </p>
                )}
              </li>
            ))}
          </ul>
          {!!selected.length && (
            <p>
              将补合 {selected.length}{' '}
              项固定成果；执行时逐项检查最新主分支，发生分叉的成果会保留并提示重新验证。
            </p>
          )}
          <button
            className="button"
            disabled={sending || !selected.length}
            onClick={() => void submit()}
          >
            补合所选成果
          </button>
        </>
      )}
      {detail?.dirty && (
        <>
          <p className="error-text">主分支工作区存在未提交修改，可查看并处理。</p>
          <MainlineWorkspaceChanges projectId={project.id} />
        </>
      )}
    </section>
  );
}
