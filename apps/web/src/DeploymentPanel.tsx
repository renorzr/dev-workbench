import { openReview } from './BatchPanel';
import { TicketNumber } from './TicketNumber';
import { useEffect, useState } from 'react';
import { ExternalLink, RefreshCw } from 'lucide-react';
import type { Project, Ticket, DeploymentReview } from '@workbench/shared';
import { api } from './api';
import { formatDateTime } from './time';
import { SwitchTicketDeployment, DeploymentStateBadge } from './DeploymentReview';
type Deployment = {
  id: string;
  batchActionId?: string | null;
  resultId: string | null;
  ticketId: string;
  runId: string;
  status: string;
  phase: string;
  url: string | null;
  error: string | null;
  createdAt: number;
  finishedAt?: number | null;
  phaseTimes?: Array<{ phase: string; startedAt: number }> | null;
  verifyEnabled?: boolean;
  rollbackDisabled?: boolean;
  progress?: { completed: number; total: number; label: string };
  configHash: string | null;
  sourceHash: string | null;
  jobId: string;
  jobStatus: string;
  artifactStatus: string;
  artifactCleanedAt: number | null;
  config?: { artifactExecution?: boolean } | null;
  executionContract?: { artifactExecution?: boolean } | null;
};
const phases: Record<string, string> = {
  CONFIGURING: '检查配置',
  BUILDING: '构建中',
  PREPARING: '准备发布目录',
  PUBLISHING: '发布中',
  VERIFYING: '验证中',
  ROLLING_BACK: '回退中',
  READY: '可验收',
};
function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60
    ? seconds + ' 秒'
    : Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒';
}
function DeploymentTiming({ record: d }: { record: Deployment }) {
  const running = d.status === 'RUNNING';
  const end = d.finishedAt ?? (running ? Date.now() : null);
  const stages = d.phaseTimes?.length ? d.phaseTimes : [{ phase: d.phase, startedAt: d.createdAt }];
  const progress = running && d.progress;
  return (
    <div className="deployment-timing" role={running ? 'status' : undefined}>
      {end !== null && (
        <div>
          <strong>{running ? (phases[d.phase] ?? d.phase) : '部署耗时'}</strong> ·{' '}
          {duration(end - d.createdAt)}
          {d.phaseTimes?.length ? (
            <div className="muted">
              {stages
                .map(
                  (stage, i) =>
                    (phases[stage.phase] ?? stage.phase).replace(/中$/, '') +
                    ' ' +
                    duration((stages[i + 1]?.startedAt ?? end) - stage.startedAt),
                )
                .join(' · ')}
            </div>
          ) : null}
        </div>
      )}
      {progress && (
        <div>
          {progress.label} · {progress.completed.toLocaleString()} /{' '}
          {progress.total.toLocaleString()} 文件{' '}
          <progress aria-label={progress.label} value={progress.completed} max={progress.total} />
        </div>
      )}
      {(d.verifyEnabled === false || d.rollbackDisabled) && (
        <small className="muted">
          {[d.verifyEnabled === false && '未启用站点验证', d.rollbackDisabled && '已关闭自动回退']
            .filter(Boolean)
            .join(' · ')}
        </small>
      )}
    </div>
  );
}
export function DeploymentPanel({
  project,
  ticket,
  onReady,
  workspaceActive = true,
  deploymentReview,
}: {
  project: Project;
  ticket: Ticket;
  onReady: (ready: boolean) => void;
  workspaceActive?: boolean;
  deploymentReview: DeploymentReview | null;
}) {
  const [records, setRecords] = useState<Deployment[]>([]);
  const [error, setError] = useState('');
  const [requesting, setRequesting] = useState(false);
  const [configuration, setConfiguration] = useState<{
    valid: boolean;
    error: string | null;
  } | null>(null);
  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const [list, config] = await Promise.all([
          api<Deployment[]>(`/api/tickets/${ticket.id}/deployments`, 'GET', undefined, {
            signal: controller.signal,
          }),
          api<{ valid: boolean; error: string | null }>(
            ticket.currentResultId
              ? `/api/tickets/${ticket.id}/deployment-config`
              : `/api/projects/${project.id}/deployment-config`,
            'GET',
            undefined,
            { signal: controller.signal },
          ),
        ]);
        if (!disposed) {
          setRecords(list);
          setConfiguration(config);
          setError('');
        }
      } catch (e) {
        if (!disposed) setError(e instanceof Error ? e.message : '部署记录加载失败');
      } finally {
        if (!disposed) timer = setTimeout(() => void load(), 2000);
      }
    }
    void load();
    return () => {
      disposed = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [ticket.id, ticket.currentResultId, project.id]);
  const ticketRecords = records.filter((d) => d.ticketId === ticket.id && !d.batchActionId);
  const batch = deploymentReview?.batch;
  const included = batch?.inputs[ticket.id] === ticket.currentResultId && !!ticket.currentResultId;
  const candidate = deploymentReview?.candidates.find((t) => t.ticketId === ticket.id);
  const current = ticketRecords.find(
    (d) => d.id === project.currentDeploymentId && d.status === 'READY',
  );
  const currentResultMatches = !!current && current.resultId === (ticket.currentResultId ?? null);
  const latest = ticketRecords.at(0);
  const reviewUrl = current?.url ? new URL(current.url) : null;
  reviewUrl?.searchParams.set('workbenchDeployment', current!.id);
  const running =
    !!candidate?.pending ||
    latest?.status === 'RUNNING' ||
    ['PENDING', 'CLAIMED', 'RUNNING', 'INTERRUPTING'].includes(latest?.jobStatus ?? '');
  useEffect(() => {
    onReady(project.deploymentMode === 'NONE' || currentResultMatches);
  }, [project.deploymentMode, currentResultMatches, current?.id, onReady]);
  const deploy = async () => {
    setRequesting(true);
    setError('');
    try {
      if (latest?.status === 'INTERRUPTED' && ['PAUSED', 'BLOCKED'].includes(latest.jobStatus))
        await api(`/api/projects/${project.id}/jobs/${latest.jobId}/resume`, 'POST', {});
      else await api(`/api/tickets/${ticket.id}/deploy`, 'POST', {});
    } catch (e) {
      setError(e instanceof Error ? e.message : '部署入队失败');
    } finally {
      setRequesting(false);
    }
  };
  const restore = async (deploymentId: string) => {
    setRequesting(true);
    setError('');
    try {
      await api(`/api/deployments/${deploymentId}/activate`, 'POST', {});
    } catch (e) {
      setError(e instanceof Error ? e.message : '历史产物部署失败');
    } finally {
      setRequesting(false);
    }
  };
  if (project.deploymentMode === 'NONE' && !records.length) return null;
  return (
    <section className="deployment-panel" aria-label="本地部署">
      <div className="section-heading">
        <h3>本地部署</h3>
        {!(ticket.status === 'REVIEW' && candidate) &&
          !['CREATED', 'ANALYZING', 'AWAITING_APPROVAL', 'IN_PROGRESS', 'CANCELLED'].includes(
            ticket.status,
          ) && (
            <button
              className="button"
              disabled={requesting || running || !workspaceActive}
              onClick={() => void deploy()}
            >
              <RefreshCw size={14} />
              {running ? '部署进行中' : records.length ? '重新部署此 Ticket' : '部署已有成果'}
            </button>
          )}
      </div>
      {latest?.status === 'RUNNING' && <DeploymentTiming record={latest} />}
      {batch && (
        <p>
          {included
            ? '当前集成已包含本成果'
            : batch.inputs[ticket.id]
              ? '已集成旧成果'
              : '当前集成未包含本成果'}{' '}
          · {Object.keys(batch.inputs).length} 个 Ticket
        </p>
      )}
      {!batch && deploymentReview?.current && deploymentReview.current.ticketId !== ticket.id && (
        <p className="deployment-owner">
          生效版本
          <a href={`/projects/${project.id}/tickets/${deploymentReview.current.ticketId}`}>
            {deploymentReview.current.ticketTitle}
          </a>
          <TicketNumber id={deploymentReview.current.ticketId} />
          <DeploymentStateBadge
            review={deploymentReview}
            ticketId={ticket.id}
            resultId={ticket.currentResultId}
          />
        </p>
      )}
      {!included &&
        !deploymentReview?.locked &&
        ticket.status === 'REVIEW' &&
        candidate &&
        candidate.mode !== 'CURRENT' && (
          <SwitchTicketDeployment compact candidate={candidate} projectId={project.id} />
        )}
      {current && !currentResultMatches && (
        <p className="amber-text">旧成果生效，尚未部署最新待验收版本。</p>
      )}
      {included ? null : current ? (
        <p>
          <a
            className="button primary"
            href={reviewUrl!.href}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => {
              if (
                !project.reviewBatchSize ||
                ticket.status !== 'REVIEW' ||
                !currentResultMatches ||
                deploymentReview?.locked
              )
                return;
              e.preventDefault();
              void openReview(reviewUrl!.href, async () => {
                await api('/api/projects/' + project.id + '/review-lock', 'POST', {
                  deploymentId: current.id,
                  locked: true,
                });
              }).catch((err) => setError(err instanceof Error ? err.message : '锁定失败'));
            }}
          >
            <ExternalLink size={14} />
            {currentResultMatches ? '打开验收页面' : '查看当前历史版本'}
          </a>
          {current.verifyEnabled === false && <span className="muted"> · 未启用站点验证</span>}
        </p>
      ) : (
        <p className="muted">
          {running
            ? latest?.status === 'RUNNING'
              ? '部署完成后可验收'
              : candidate?.pending?.status === 'PENDING'
                ? '同步或部署任务已排队'
                : candidate?.pending?.status === 'PAUSED'
                  ? '部署已暂停'
                  : candidate?.pending?.status === 'BLOCKED'
                    ? '部署受阻'
                    : '准备部署'
            : !workspaceActive || latest?.artifactStatus === 'CLEANED'
              ? '工作区或产物已回收'
              : latest?.status === 'READY'
                ? '站点已切换到其他版本'
                : latest?.status === 'INTERRUPTED'
                  ? '部署已中断'
                  : '验收环境未就绪'}
        </p>
      )}
      {configuration && !configuration.valid && workspaceActive && (
        <p className="inline-error">部署配置待修复 · {project.deploymentConfigPath}</p>
      )}
      {error && <p className="inline-error">{error}</p>}
      {ticketRecords.length > 0 && (
        <details>
          <summary>部署记录 · {ticketRecords.length}</summary>
          {ticketRecords.map((d) => (
            <div className="deployment-record" key={d.id}>
              <strong>
                {d.id.slice(0, 8).toUpperCase()} ·{' '}
                {d.status === 'READY'
                  ? d.verifyEnabled === false
                    ? '已发布'
                    : '验证通过'
                  : d.status === 'FAILED'
                    ? '部署失败'
                    : d.status === 'BLOCKED'
                      ? '需核验'
                      : (phases[d.phase] ?? d.status)}
              </strong>
              {d.artifactStatus === 'ACTIVE' &&
                (workspaceActive ||
                  (d.executionContract?.artifactExecution ?? d.config?.artifactExecution) ===
                    true) &&
                d.status === 'READY' &&
                d.ticketId === ticket.id &&
                d.id !== project.currentDeploymentId && (
                  <button
                    className="button"
                    disabled={requesting || running}
                    onClick={() => void restore(d.id)}
                  >
                    部署此历史产物
                  </button>
                )}
              <p className="muted">
                {formatDateTime(d.createdAt)} · 源码 {d.sourceHash?.slice(0, 10) ?? '未记录'} · 配置{' '}
                {d.configHash?.slice(0, 10) ?? '未记录'}
              </p>
              {d.status !== 'RUNNING' && <DeploymentTiming record={d} />}
              {d.error && <p className="inline-error">{d.error}</p>}
              <p className="muted">执行日志 · Run {d.runId.slice(0, 8).toUpperCase()}。</p>
            </div>
          ))}
        </details>
      )}
    </section>
  );
}
