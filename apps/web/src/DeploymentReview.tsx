import { TicketNumber, ticketNumber } from './TicketNumber';
import { useEffect, useState } from 'react';
import { ExternalLink, RefreshCw } from 'lucide-react';
import type { Project, DeploymentReview, TestScope } from '@workbench/shared';
import { api } from './api';
import { RegressionScope } from './RegressionScope';
export function useDeploymentReview(project?: Project) {
  const [state, setState] = useState<DeploymentReview | null>(null),
    [error, setError] = useState('');
  useEffect(() => {
    if (!project) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const load = async () => {
      try {
        const next = await api<DeploymentReview>(
          `/api/projects/${project.id}/deployment-review`,
          'GET',
          undefined,
          { signal: controller.signal },
        );
        if (!disposed) {
          setState(next);
          setError('');
        }
      } catch (e) {
        if (!disposed) {
          setState(null);
          setError(e instanceof Error ? e.message : '部署信息加载失败');
        }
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
  }, [project?.id, project?.currentDeploymentId]);
  return { review: state?.projectId === project?.id ? state : null, error };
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
          compact={compact}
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
          <a href={`/projects/${projectId}/actions/${destination}`}>
            A-{destination.slice(0, 8).toUpperCase()}
          </a>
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
export function ProjectDeploymentBar({
  project,
  review,
  error,
}: {
  project: Project;
  review: DeploymentReview | null;
  error: string;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [project.id]);
  if (project.deploymentMode === 'NONE') return null;
  const current = review?.current;
  const url = current?.url ? new URL(current.url) : null;
  if (url) url.searchParams.set('workbenchDeployment', current!.id);
  return (
    <section className="project-deployment-bar" aria-label="当前生效部署">
      <div className="project-deployment-summary">
        <strong>当前生效部署</strong>
        {error ? (
          <span className="inline-error">部署信息暂不可用：{error}</span>
        ) : !review ? (
          <span className="muted">正在核对部署信息…</span>
        ) : current ? (
          <>
            <a
              className="deployment-ticket-link"
              href={`/projects/${project.id}/tickets/${current.ticketId}`}
            >
              {current.ticketTitle}
            </a>
            <TicketNumber id={current.ticketId} />
            <span className="muted">
              提交 {current.commit?.slice(0, 12) ?? '未记录'}
              {!current.latestResult ? ' · 该 Ticket 的历史成果' : ''}
            </span>
            {url && (
              <a className="button" href={url.href} target="_blank" rel="noreferrer">
                <ExternalLink size={14} />
                打开当前站点
              </a>
            )}
          </>
        ) : (
          <span className="muted">
            {project.currentDeploymentId ? '当前部署待核验' : '尚无验证通过的生效部署'}
          </span>
        )}
        <button className="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          切换验收版本
        </button>
      </div>
      {open && (
        <div className="deployment-candidates" aria-label="切换验收版本">
          <p className="muted">
            同一项目共用一个验收站点。切换会替换该站点；每个 Ticket 的验收状态独立保留。
          </p>
          {error ? (
            <p className="inline-error">请等待部署信息恢复后重试。</p>
          ) : !review ? (
            <p>正在加载可切换版本…</p>
          ) : review.candidates.length ? (
            review.candidates.map((candidate) => (
              <article
                className="deployment-candidate"
                key={candidate.ticketId}
                aria-label={ticketNumber(candidate.ticketId)}
              >
                <div>
                  <a href={`/projects/${project.id}/tickets/${candidate.ticketId}`}>
                    {candidate.title}
                  </a>
                  <TicketNumber id={candidate.ticketId} />
                  <DeploymentStateBadge
                    review={review}
                    ticketId={candidate.ticketId}
                    resultId={candidate.resultId}
                  />
                </div>
                <p className="muted">固定成果 {candidate.commit?.slice(0, 12) ?? '未记录'}</p>
                <SwitchTicketDeployment candidate={candidate} projectId={project.id} />
              </article>
            ))
          ) : (
            <p className="muted">暂无待验收的固定成果。</p>
          )}
        </div>
      )}
    </section>
  );
}
