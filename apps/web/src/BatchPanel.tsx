import { usePagedRows } from './Pagination';
import { JobProgress } from './JobProgress';
import { useState } from 'react';
import type { DeploymentReview, Snapshot, TestScope } from '@workbench/shared';
import { api } from './api';
import { RegressionScope } from './RegressionScope';
import { ActionNumber, TicketNumber } from './TicketNumber';
import { regressionScopeLabels } from './TestCoverage';

export async function openReview(url: string, lock?: () => Promise<void>) {
  const tab = window.open('about:blank', '_blank');
  if (tab) tab.opener = null;
  try {
    await lock?.();
    if (tab) tab.location.href = url;
    else window.location.assign(url);
  } catch (e) {
    tab?.close();
    throw e;
  }
}

export function BatchPanel({
  snapshot,
  review,
  updated,
  close,
}: {
  snapshot: Snapshot;
  review: DeploymentReview | null;
  updated: () => Promise<void>;
  close: () => void;
}) {
  const [selection, select] = useState<string[] | null>(null);
  const [scope, setScope] = useState<TestScope>('TARGETED');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState('');
  const [submitted, setSubmitted] = useState('');
  const project = snapshot.project;
  const base = '/api/projects/' + project.id;
  const items = snapshot.tickets.filter(
    (t) => t.status === 'REVIEW' && t.purpose === 'DEVELOPMENT' && t.currentResultId,
  );
  const pager = usePagedRows(items, '待验收', project.id);
  const ids = items.map((t) => t.id);
  const live = review?.current;
  const batch = review?.batch;
  const latest = review?.latestBatch;
  const pending =
    !!latest &&
    ['PENDING', 'RUNNING', 'CLAIMED', 'PAUSED', 'BLOCKED', 'INTERRUPTING'].includes(latest.status);
  const disabled = busy || pending || !review || !!(submitted && submitted !== latest?.id);
  const deployed = batch?.inputs ?? (live?.resultId ? { [live.ticketId]: live.resultId } : {});
  const waiting = review?.locked ? Object.keys(deployed).filter((id) => !ids.includes(id)) : [];
  const selected = (selection ?? (review?.locked ? Object.keys(deployed) : ids)).filter((k) =>
    ids.includes(k),
  );
  const inputs = Object.fromEntries(
    items.filter((t) => selected.includes(t.id)).map((t) => [t.id, t.currentResultId!]),
  );
  const same =
    selected.length > 0 &&
    selected.length === Object.keys(deployed).length &&
    selected.every((k) => inputs[k] === deployed[k]);
  const change = (next: string[]) => {
    select(next);
    setConfirm('');
    setError('');
  };
  const toggle = (id: string, add: boolean) => {
    const deps = (key: string) => Object.keys(snapshot.dependencyStates?.[key]?.inputs ?? {});
    change(
      add
        ? [...new Set([...selected, id, ...deps(id)])]
        : selected.filter((key) => key !== id && !deps(key).includes(id)),
    );
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
      await updated();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const lock = async (locked: boolean) => {
    await api(base + '/review-lock', 'POST', { deploymentId: live!.id, locked });
  };
  const start = () =>
    void run(async () => {
      const action = await api<{ id: string }>(base + '/review-batches', 'POST', {
        inputs,
        testScope: scope,
      });
      setSubmitted(action.id);
      setConfirm('');
    });
  const accept = () =>
    void run(async () => {
      if (!live || !same || confirm !== live.id) return;
      if (batch) await api(base + '/review-acceptance', 'POST', { deploymentId: live.id });
      else
        await api('/api/tickets/' + live.ticketId, 'PATCH', {
          status: 'DONE',
          resultId: live.resultId,
          deploymentId: live.id,
        });
      close();
    });
  const open = () => {
    if (!live?.url) return;
    const url = new URL(live.url);
    url.searchParams.set('workbenchDeployment', live.id);
    void run(() =>
      openReview(
        url.href,
        review?.locked || batch?.acceptedAt || !ids.some((k) => deployed[k])
          ? undefined
          : () => lock(true),
      ),
    );
  };
  return (
    <div className="batch-panel">
      <div className="batch-summary">
        <strong>
          {live
            ? (batch ? '集成版本' : '单项版本') + ' · ' + live.commit?.slice(0, 8)
            : '暂无生效版本'}
        </strong>
        {review?.locked && <span className="deployment-live-badge">验收已锁定</span>}
        {batch?.acceptedAt && <span>已验收</span>}
      </div>
      {live && (
        <div className="batch-buttons">
          {live.url && (
            <button className="button" disabled={disabled} onClick={open}>
              {review?.locked || batch?.acceptedAt || !ids.some((k) => deployed[k])
                ? '打开验收页面'
                : '锁定并打开验收页面'}
            </button>
          )}
          <button
            className="button"
            disabled={disabled}
            onClick={() => void run(() => lock(!review?.locked))}
          >
            {review?.locked ? '解除锁定' : '锁定版本'}
          </button>
        </div>
      )}
      {latest && (pending || latest.status === 'FAILED') && (
        <div role="status" className="batch-progress">
          <ActionNumber id={latest.id} href={base.slice(4) + '/actions/' + latest.id} /> ·{' '}
          {latest.status === 'RUNNING' ? (
            <JobProgress
              compact
              job={snapshot.jobs.find((j) => j.targetId === latest.id && j.status === 'RUNNING')}
              action={snapshot.actions.find((a) => a.id === latest.id)}
            />
          ) : latest.status === 'FAILED' ? (
            '集成失败'
          ) : latest.status === 'PAUSED' ? (
            '已暂停'
          ) : latest.status === 'BLOCKED' ? (
            '集成受阻'
          ) : latest.status === 'INTERRUPTING' ? (
            '正在停止'
          ) : (
            '等待集成'
          )}{' '}
          · {Object.keys(latest.inputs).length} 项 ·{' '}
          {latest.scope && regressionScopeLabels[latest.scope]}
          {latest.error && <p className="error-text">{latest.error}</p>}
        </div>
      )}
      {!!waiting.length && !pending && (
        <p className="muted" role="status">
          等待本批次 {waiting.length} 项恢复待验收后一起集成
          {waiting.map((id) => (
            <a key={id} href={'/projects/' + project.id + '/tickets/' + id}>
              {' '}
              T-{id.slice(0, 8).toUpperCase()}
            </a>
          ))}
        </p>
      )}
      <div className="batch-summary">
        <strong>
          待验收 · 已选 {selected.length} / {items.length}
        </strong>
        <button
          className="button"
          onClick={() => change(selected.length === ids.length ? [] : ids)}
        >
          {selected.length === ids.length ? '清空' : '全选'}
        </button>
        {live && (
          <button className="button" onClick={() => change(Object.keys(deployed))}>
            选择生效项
          </button>
        )}
      </div>
      <div ref={pager.start} className="batch-items">
        {pager.rows.map((t) => (
          <div key={t.id} className="batch-item">
            <input
              type="checkbox"
              aria-label={t.title}
              checked={selected.includes(t.id)}
              onChange={(e) => toggle(t.id, e.target.checked)}
            />
            <div>
              <a href={`/projects/${project.id}/tickets/${t.id}`}>{t.title}</a>
              <br />
              <TicketNumber id={t.id} />
            </div>
            <span
              className={deployed[t.id] === t.currentResultId ? 'deployment-live-badge' : 'muted'}
            >
              {deployed[t.id] === t.currentResultId
                ? '已生效'
                : deployed[t.id]
                  ? '成果更新'
                  : '未集成'}
            </span>
          </div>
        ))}
        {!items.length && <p className="muted">暂无待验收成果</p>}
      </div>
      {pager.controls}
      <p className="muted">
        {review?.locked
          ? '锁定期间只自动更新本批次。等所有修改完成后一起集成部署并锁定新版，其他 Ticket 暂不加入。'
          : project.reviewBatchSize
            ? '累计 ' + project.reviewBatchSize + ' 个新成果或开发队列空闲时自动集成。'
            : '当前逐个部署。'}
        合并冲突由开发 Agent
        在独立工作区处理。手动集成成功后锁定版本。勾选会带上依赖，取消上游会同时移除依赖它的项。
      </p>
      {!pending && !!items.length && (
        <RegressionScope value={scope} onChange={setScope} disabled={busy} />
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {live && confirm === live.id && same ? (
        <div className="batch-buttons">
          <span>
            将所选 {selected.length} 项合入 {project.defaultBranch} 并标记完成。
          </span>
          <button className="button" onClick={() => setConfirm('')}>
            取消
          </button>
          <button className="button primary" disabled={disabled} onClick={accept}>
            确认合入
          </button>
        </div>
      ) : (
        <div className="batch-buttons">
          <button className="button" disabled={disabled || !selected.length} onClick={start}>
            集成并部署所选项
          </button>
          <button
            className="button primary"
            disabled={disabled || !live || !same || !!batch?.acceptedAt}
            onClick={() => setConfirm(live!.id)}
          >
            全部验收通过
          </button>
        </div>
      )}
    </div>
  );
}
