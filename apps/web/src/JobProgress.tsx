import { useEffect, useState } from 'react';
import { Activity, CheckCircle2, Clock3 } from 'lucide-react';
import type { Job, Action } from '@workbench/shared';
import { duration, phases } from './deployment-time';
import { formatTime } from './time';

function agentStep(action?: Action) {
  const batch = action?.reviewBatch;
  if (!batch) return action?.executionMode === 'READ_ONLY' ? 'Agent 正在调查' : 'Agent 正在执行';
  switch (batch.step?.kind) {
    case 'CONFLICT':
      return 'Agent 正在解决合并冲突';
    case 'REGENERATE':
      return 'Agent 正在核对生成文件';
    case 'REPAIR':
      return 'Agent 正在修复集成问题';
    default:
      if (batch.recheck && batch.recheck.commit === batch.commit) return 'Agent 正在补验未通过项';
      if (batch.incremental) return 'Agent 正在验证增量集成';
      return batch.commit ? 'Agent 正在验证集成结果' : '正在整合固定成果';
  }
}

export function JobProgress({
  job,
  action,
  compact = false,
}: {
  job?: Job;
  action?: Action;
  compact?: boolean;
}) {
  const d = job?.deployment;
  const live = d?.status === 'RUNNING';
  const running = job?.status === 'RUNNING';
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live && !running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live, running]);
  if (!job || (!d && !running) || (compact && !running && !live)) return null;
  const phase = d && (phases[d.phase] ?? d.phase);
  const finished = d?.status === 'READY';
  const c = job.container;
  const state = c?.state === '普通' ? '普通开发' : c?.state === '重型' ? '重型任务' : c?.state;
  const title = c
    ? [
        'Docker',
        state,
        c.waitingSince != null ? '已等待 ' + duration(Math.max(0, now - c.waitingSince)) : null,
        c.queuePosition ? '排队第 ' + c.queuePosition + ' 位' : null,
        c.priorityWait ? '已等待满 15 分钟，优先分配' : null,
        c.grantedAt != null ? '已占用 ' + duration(Math.max(0, now - c.grantedAt)) : null,
        c.waitingCount ? c.waitingCount + ' 个任务等待' : null,
        c.requeuing
          ? '让渡后重新排队'
          : c.sliceEndsAt != null
            ? now >= c.sliceEndsAt
              ? '本轮已到期，等待安全让渡'
              : '本轮剩余 ' + duration(c.sliceEndsAt - now)
            : null,
        c.reason,
      ]
        .filter(Boolean)
        .join(' · ')
    : !d
      ? agentStep(action)
      : live
        ? '后台' + phase
        : finished
          ? '已发布到验收环境'
          : d.status === 'INTERRUPTED'
            ? '后台部署已中断'
            : '后台部署失败';
  const start = d?.createdAt ?? job.startedAt ?? job.createdAt;
  const end = d?.finishedAt ?? (live || !d ? now : job.updatedAt);
  const progress = live && d.progress;
  const steps = live && d.steps?.join(' › ');
  const stages = d?.phaseTimes ?? [];
  if (compact)
    return (
      <span className="job-step">
        {title}
        {steps && ' · ' + steps}
        {progress &&
          ' · ' +
            progress.label +
            ' ' +
            progress.completed.toLocaleString() +
            ' / ' +
            progress.total.toLocaleString()}{' '}
        · {duration(end - start)}
      </span>
    );
  const Icon = finished ? CheckCircle2 : live || !d ? Activity : Clock3;
  return (
    <section className="job-progress" aria-label="任务进度">
      <header>
        <strong>
          <Icon size={16} />
          {title}
        </strong>
        <span>
          {d ? '部署耗时' : '本轮耗时'} {duration(end - start)}
        </span>
      </header>
      {c && (
        <div className="job-phases">
          <span>
            CPU {c.cpuPercent}% / {c.cpu * 100}%
          </span>
          <span>
            内存 {c.currentMiB ?? '—'} MiB / {c.memoryMiB / 1024} GiB · 峰值 {c.peakMiB} MiB
          </span>
          {c.waitingSince != null && <span>普通配额仍可用</span>}
          {!!c.oomKills && <span>内存不足终止进程 {c.oomKills} 次</span>}
          <span>{c.name}</span>
        </div>
      )}
      {d && (
        <div className="job-phases">
          {action?.reviewBatch && <span>Agent 集成验证已通过</span>}
          {stages.map((entry, i) => (
            <span key={i} className={live && i === stages.length - 1 ? 'current' : ''}>
              {(phases[entry.phase] ?? entry.phase).replace(/中$/, '')}{' '}
              {duration((stages[i + 1]?.startedAt ?? end) - entry.startedAt)}
            </span>
          ))}
        </div>
      )}
      {steps && (
        <div>
          当前进程 <code>{steps}</code>
        </div>
      )}
      {progress && (
        <div className="job-file-count">
          <span>
            {progress.label} · {progress.completed.toLocaleString()} /{' '}
            {progress.total.toLocaleString()} 文件
          </span>
          <progress aria-label={progress.label} max={progress.total} value={progress.completed} />
        </div>
      )}
      {live && (
        <div className="job-output">
          <span>
            {d.lastOutputAt
              ? '最近输出 ' +
                formatTime(d.lastOutputAt) +
                ' · ' +
                duration(now - d.lastOutputAt) +
                '前'
              : '等待当前阶段输出'}
          </span>
          {!!d.milestones?.length && <code>{d.milestones.join('\n')}</code>}
        </div>
      )}
    </section>
  );
}
