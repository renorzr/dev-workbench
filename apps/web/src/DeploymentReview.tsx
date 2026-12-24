import { ActionNumber } from './TicketNumber';
import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { Project, DeploymentReview, TestScope } from '@workbench/shared';
import { api, schedulePoll, ticketPollDelay } from './api';
import { RegressionScope } from './RegressionScope';
export function useDeploymentReview(project: Project, status?: string) {
  const [state, setState] = useState<DeploymentReview | null>(null);
  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();
    const load = async () => {
      try {
        const next = await api<DeploymentReview>(
          `/api/projects/${project.id}/deployment-review`,
          'GET',
          undefined,
          { signal: controller.signal },
        );
        if (!disposed) setState(next);
      } catch {
        if (!disposed) setState(null);
      } finally {
        if (!disposed) schedulePoll(controller.signal, ticketPollDelay(status, 2000), load);
      }
    };
    void load();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [project.id, project.currentDeploymentId, status]);
  return state?.projectId === project.id ? state : null;
}
export function DeploymentStateBadge({
  review,
  ticketId,
  resultId,
}: {
  review: DeploymentReview | null;
  ticketId: string;
  resultId?: string | null;
}) {
  if (review?.batch) {
    const version = review.batch.inputs[ticketId];
    return version ? (
      <span className="deployment-live-badge">
        {version === resultId ? '已集成' : '旧成果生效'}
      </span>
    ) : null;
  }
  if (review?.current?.ticketId !== ticketId) return null;
  return (
    <span className="deployment-live-badge">
      {review.current.resultId === (resultId ?? null) ? '当前生效' : '旧成果生效'}
    </span>
  );
}
export function SwitchTicketDeployment({
  candidate,
  projectId,
  compact = false,
}: {
  candidate: DeploymentReview['candidates'][number];
  projectId: string;
  compact?: boolean;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [actionId, setActionId] = useState('');
  const [testScope, setTestScope] = useState<TestScope>('TARGETED');
  useEffect(() => setTestScope('TARGETED'), [candidate.ticketId, candidate.resultId]);
  useEffect(() => {
    setError('');
    setActionId('');
  }, [candidate.ticketId, candidate.resultId, candidate.mode]);
  const switchVersion = async () => {
    if (!['ARTIFACT', 'PREPARE'].includes(candidate.mode)) return;
    setBusy(true);
    setError('');
    try {
      const result = await api<{ action?: { id: string } }>(
        `/api/tickets/${candidate.ticketId}/switch-deployment`,
        'POST',
        {
          resultId: candidate.resultId,
          mode: candidate.mode,
          artifactId: candidate.artifactId,
          ...(candidate.mode === 'PREPARE' ? { testScope } : {}),
        },
      );
      setActionId(result.action?.id ?? '');
    } catch (e) {
      setError(e instanceof Error ? e.message : '切换请求失败');
    } finally {
      setBusy(false);
    }
  };
  const pending = candidate.pending;
  const destination = pending?.actionId ?? actionId;
  return (
    <div className="deployment-switch-control">
      {candidate.mode === 'PREPARE' && (
        <RegressionScope
          value={pending ? (pending.testScope ?? '') : testScope}
          onChange={setTestScope}
          disabled={busy || !!pending}
        />
      )}
      <button
        className="button"
        disabled={
          busy || !!pending || candidate.mode === 'CURRENT' || candidate.mode === 'UNAVAILABLE'
        }
        onClick={() => void switchVersion()}
      >
        <RefreshCw size={14} />
        {busy
          ? '正在提交…'
          : pending
            ? ['PAUSED', 'BLOCKED'].includes(pending.status)
              ? '切换需要处理'
              : '切换已排队 / 执行中'
            : candidate.mode === 'CURRENT'
              ? '当前生效'
              : candidate.mode === 'PREPARE'
                ? '重新验证并部署此 Ticket'
                : '切换到此 Ticket'}
      </button>
      {candidate.mode !== 'CURRENT' &&
        (compact ? (
          <details>
            <summary>切换说明</summary>
            <p className="muted">{candidate.reason}</p>
          </details>
        ) : (
          <p className="muted">{candidate.reason}</p>
        ))}
      {destination && (candidate.mode !== 'CURRENT' || pending) && (
        <p role="status">
          切换任务：
          <ActionNumber id={destination} href={`/projects/${projectId}/actions/${destination}`} />
          {!compact && '。发布完成后生效。'}
        </p>
      )}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
