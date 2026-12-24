import { TicketNumber } from './TicketNumber';
import { useEffect, useState } from 'react';
import type { Project, Ticket, TicketAcceptanceDetail, TestScope } from '@workbench/shared';
import { api, schedulePoll } from './api';
import { formatDateTime } from './time';
import { MainlineWorkspaceChanges } from './MainlineWorkspaceChanges';
import { RegressionScope } from './RegressionScope';
import { regressionScopeLabels } from './TestCoverage';

export function TicketAcceptance({
  ticket,
  batchMember,
  project,
  ready,
  accept,
}: {
  ticket: Ticket;
  batchMember?: boolean;
  project: Project;
  ready: boolean;
  accept: (resultId: string, deploymentId: string | null) => Promise<void>;
}) {
  const [state, setState] = useState<{ ticketId: string; detail: TicketAcceptanceDetail } | null>(
    null,
  );
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [testScope, setTestScope] = useState<TestScope>('TARGETED');
  useEffect(() => setTestScope('TARGETED'), [ticket.id]);
  const [changes, setChanges] = useState<{
    hash: string;
    resultId: string | null;
    diff: string;
  } | null>(null);
  const detail = state?.ticketId === ticket.id ? state.detail : null;
  const record = detail?.acceptance;
  const confirmedVersion =
    record?.status === 'FAILED' &&
    record.resultId === detail?.resultId &&
    (project.deploymentMode === 'NONE' || !!record.deploymentId);
  const queued = record && ['PENDING', 'REGISTERING'].includes(record.status);
  const integration =
    detail?.mainline.integration?.resultId === detail?.resultId
      ? detail?.mainline.integration
      : null;
  const integrating = integration && ['PENDING', 'RUNNING'].includes(integration.status);
  const preparing =
    detail?.preparation &&
    ['PENDING', 'CLAIMED', 'RUNNING', 'BLOCKED', 'PAUSED', 'INTERRUPTING'].includes(
      detail.preparation.status,
    );
  const monitoring = !!queued || !!integrating || !!preparing;
  const busy = sending || monitoring;
  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();
    setError('');
    setChanges(null);
    const load = async () => {
      try {
        const detail = await api<TicketAcceptanceDetail>(
          `/api/tickets/${ticket.id}/acceptance`,
          'GET',
          undefined,
          { signal: controller.signal },
        );
        if (!disposed) {
          setState({ ticketId: ticket.id, detail });
          setError('');
        }
      } catch (e) {
        if (!disposed) setError(e instanceof Error ? e.message : '验收提交加载失败');
      } finally {
        if (!disposed)
          schedulePoll(
            controller.signal,
            ticket.status === 'DONE' && !monitoring ? 5000 : 1500,
            load,
          );
      }
    };
    void load();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [ticket.id, ticket.updatedAt, ticket.status, monitoring]);
  if (ticket.purpose !== 'DEVELOPMENT') return null;
  const unaccepted = detail?.inputs.filter((input) => !input.accepted) ?? [];
  const submit = async () => {
    if (sending || !detail?.resultId) return;
    setSending(true);
    setError('');
    try {
      await accept(
        detail.resultId,
        project.deploymentMode === 'NONE'
          ? null
          : confirmedVersion && record?.deploymentId
            ? record.deploymentId
            : project.currentDeploymentId,
      );
      setState({
        ticketId: ticket.id,
        detail: await api<TicketAcceptanceDetail>(`/api/tickets/${ticket.id}/acceptance`),
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : '验收请求失败');
    } finally {
      setSending(false);
    }
  };
  const prepare = async (includeChanges: boolean) => {
    if (!detail || busy) return;
    setSending(true);
    setError('');
    try {
      await api(`/api/tickets/${ticket.id}/prepare-acceptance`, 'POST', {
        resultId: detail.resultId,
        includeChanges,
        testScope,
        ...(includeChanges ? { workspaceHash: changes?.hash } : {}),
      });
      setState({ ticketId: ticket.id, detail: await api(`/api/tickets/${ticket.id}/acceptance`) });
    } catch (e) {
      setError(e instanceof Error ? e.message : '重新验证任务创建失败');
    } finally {
      setSending(false);
    }
  };
  const backfill = async () => {
    if (!detail?.resultId || !detail.mainline.head || busy) return;
    setSending(true);
    setError('');
    try {
      await api(`/api/projects/${project.id}/mainline`, 'POST', {
        expectedMain: detail.mainline.head,
        items: [{ ticketId: ticket.id, resultId: detail.resultId }],
      });
      setState({ ticketId: ticket.id, detail: await api(`/api/tickets/${ticket.id}/acceptance`) });
    } catch (e) {
      setError(e instanceof Error ? e.message : '补合主分支失败');
    } finally {
      setSending(false);
    }
  };
  return (
    <section className="ticket-acceptance" aria-label="验收与 Git 提交">
      <div className="section-heading">
        <h3>验收与 Git 提交</h3>
        {!batchMember && ticket.status === 'REVIEW' && (
          <button
            className="button primary"
            disabled={
              (!ready && !confirmedVersion) ||
              !detail?.resultId ||
              detail.resultId !== ticket.currentResultId ||
              busy ||
              !!queued ||
              !['INCLUDED', 'FAST_FORWARD'].includes(detail?.mainline.state ?? 'UNKNOWN') ||
              (!!detail?.mainline.dirty && detail.mainline.state !== 'INCLUDED')
            }
            onClick={() => void submit()}
          >
            {queued || sending
              ? '程序正在合入…'
              : record?.status === 'FAILED'
                ? '重试验收提交'
                : '验收完成'}
          </button>
        )}
      </div>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {record?.status === 'PENDING' && (
        <p role="status">已确认验收。当前 Git 操作或资源维护结束后，工作台会自动合入。</p>
      )}
      {record?.status === 'REGISTERING' && <p role="status">程序正在将固定成果合入默认分支…</p>}
      {record?.status === 'FAILED' && (
        <p className="error-text" role="alert">
          验收提交失败 · {record.error}
        </p>
      )}
      {record?.status === 'COMPLETED' && (
        <p>已验收{record.finishedAt ? ' · ' + formatDateTime(record.finishedAt) : ''}</p>
      )}
      {detail?.registrationValid === false && (
        <p className="error-text" role="alert">
          验收分支已缺失或变更。
        </p>
      )}
      {(detail?.commit || record?.ref || record?.deploymentId) && (
        <details>
          <summary>成果与验收记录</summary>
          {detail?.commit && (
            <p>
              成果 <code className="acceptance-sha">{detail.commit}</code>
            </p>
          )}
          {record?.deploymentId && (
            <p>
              验收部署 <code>{record.deploymentId.slice(0, 8).toUpperCase()}</code>
            </p>
          )}
          {record?.status === 'COMPLETED' && (
            <p>
              验收分支{' '}
              <code className="acceptance-sha">{record.ref.replace(/^refs\/heads\//, '')}</code>
            </p>
          )}
        </details>
      )}
      {ticket.status === 'DONE' && detail && !record && (
        <p className="muted">
          历史验收记录保留。
          {detail.resultId
            ? '可核对固定成果并补合主分支。'
            : '缺少固定成果，请核对原工作区后重新验证。'}
        </p>
      )}
      {detail && (detail.resultId || detail.workspace.changed || detail.mainline.dirty) && (
        <div className="mainline-status">
          <p>
            {detail.mainline.state === 'INCLUDED'
              ? '默认分支已包含此提交'
              : detail.mainline.state === 'FAST_FORWARD'
                ? `${detail.mainline.branch} 可直接合入`
                : detail.mainline.state === 'DIVERGED'
                  ? `需同步 ${detail.mainline.branch}`
                  : '默认分支状态未确认'}
          </p>
          {detail.mainline.error && <p className="error-text">{detail.mainline.error}</p>}
          {detail.mainline.dirty && (
            <p className={detail.mainline.state === 'INCLUDED' ? 'muted' : 'error-text'}>
              主分支有未提交修改。
            </p>
          )}
          {detail.mainline.dirty && <MainlineWorkspaceChanges projectId={project.id} />}
          {integrating && <p role="status">补合任务已排队或正在合入主分支…</p>}
          {integration?.status === 'FAILED' && (
            <p className="error-text">主分支合入失败：{integration.error}</p>
          )}
          {integration?.status === 'COMPLETED' && (
            <p>
              合入提交 <code className="acceptance-sha">{integration.mergedCommit}</code>
            </p>
          )}
          {preparing && (
            <p role="status">
              同步与重新验证任务：{detail.preparation?.status} · 回归范围：
              {detail.preparation?.testScope
                ? regressionScopeLabels[detail.preparation.testScope]
                : '原任务要求'}{' '}
              ·{' '}
              <a href={`/projects/${project.id}/actions/${detail.preparation!.id}`}>
                查看任务、冲突和测试
              </a>
            </p>
          )}
          {detail.preparation?.status === 'FAILED' && (
            <p className="error-text">
              重新验证未完成，原成果保留。
              <a href={`/projects/${project.id}/actions/${detail.preparation.id}`}>
                查看原因并继续处理
              </a>
            </p>
          )}
          {!busy &&
            ['REVIEW', 'DONE'].includes(ticket.status) &&
            ((detail.resultId && detail.mainline.containsMain === false) ||
              detail.workspace.changed) && (
              <RegressionScope value={testScope} onChange={setTestScope} />
            )}
          <div className="mainline-actions">
            {ticket.status === 'DONE' &&
              detail.resultId &&
              detail.mainline.state !== 'INCLUDED' && (
                <button
                  className="button"
                  disabled={
                    busy || detail.mainline.state !== 'FAST_FORWARD' || !!detail.mainline.dirty
                  }
                  onClick={() => void backfill()}
                >
                  补合主分支
                </button>
              )}
            {['REVIEW', 'DONE'].includes(ticket.status) &&
              detail.resultId &&
              detail.mainline.containsMain === false && (
                <button className="button" disabled={busy} onClick={() => void prepare(false)}>
                  同步主分支并重新验证
                </button>
              )}
          </div>
          {detail.workspace.changed && ['REVIEW', 'DONE'].includes(ticket.status) && (
            <div className="workspace-changes">
              <p>工作区有未纳入当前成果的新修改。</p>
              <button
                className="button"
                disabled={busy}
                onClick={() => {
                  setError('');
                  void api<{ hash: string; resultId: string | null; diff: string }>(
                    `/api/tickets/${ticket.id}/acceptance/workspace-diff`,
                  )
                    .then(setChanges)
                    .catch((e) => setError(e.message));
                }}
              >
                查看新增修改
              </button>
              {changes && (
                <>
                  <pre className="mainline-files">{detail.workspace.files}</pre>
                  <pre className="mainline-diff">
                    {changes.diff || '文件内容相同，工作区提交或暂存状态与固定成果不同。'}
                  </pre>
                  <button
                    className="button"
                    disabled={
                      busy ||
                      changes.hash !== detail.workspace.hash ||
                      changes.resultId !== detail.resultId
                    }
                    onClick={() => void prepare(true)}
                  >
                    {detail.resultId ? '纳入新修改并重新验证' : '恢复历史成果并重新验证'}
                  </button>
                </>
              )}
            </div>
          )}
          {detail.workspace.error && (
            <p className="muted">原工作区暂不可读：{detail.workspace.error}</p>
          )}
        </div>
      )}
      {ticket.status === 'REVIEW' && detail && !detail.resultId && (
        <p className="muted">等待生成经过验证的固定成果后即可验收。</p>
      )}
      {!!unaccepted.length && (
        <details className="dependency-wait">
          <summary>{unaccepted.length} 项尚未验收的上游</summary>
          <ul>
            {unaccepted.map((input) => (
              <li key={input.ticketId}>
                <a href={`/projects/${ticket.projectId}/tickets/${input.ticketId}`}>
                  {input.title}
                </a>{' '}
                <TicketNumber id={input.ticketId} /> · 成果 {input.resultId.slice(0, 8)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
