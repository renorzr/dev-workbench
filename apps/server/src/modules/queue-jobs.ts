import { ticketReportError } from './execution-policy.js';
import { and, eq, inArray, sql, desc } from 'drizzle-orm';
import { completedReport, legacyError } from './finalization.js';
import { events, jobs, runs, locks, actions, type Db } from '@workbench/database';

// Status timestamps come from durable lifecycle evidence, independent of later
// priority/metadata edits and the snapshot's limited Run/event history.
export function queueJobs(db: Db, projectId: string) {
  const lifecycle = db
    .select({
      jobId: sql<string>`json_extract(${events.payload}, '$.jobId')`,
      type: events.type,
      at: sql<number>`max(${events.createdAt})`,
    })
    .from(events)
    .where(
      and(
        eq(events.projectId, projectId),
        inArray(events.type, [
          'job.started',
          'job.resumed',
          'job.recovered',
          'job.paused',
          'job.blocked',
          'job.failed',
          'job.completed',
          'job.cancelled',
        ]),
      ),
    )
    .groupBy(sql`json_extract(${events.payload}, '$.jobId')`, events.type)
    .all();
  const times = new Map<string, Map<string, number>>();
  for (const event of lifecycle) {
    if (!event.jobId) continue;
    if (!times.has(event.jobId)) times.set(event.jobId, new Map());
    times.get(event.jobId)!.set(event.type, event.at);
  }
  const runTimes = new Map(
    db
      .select({
        jobId: runs.jobId,
        startedAt: sql<number>`min(${runs.startedAt})`,
      })
      .from(runs)
      .where(eq(runs.projectId, projectId))
      .groupBy(runs.jobId)
      .all()
      .map((run) => [run.jobId, run]),
  );
  const held = new Set(
    db
      .select({ id: locks.holderJobId })
      .from(locks)
      .where(eq(locks.projectId, projectId))
      .all()
      .map((l) => l.id),
  );
  return db
    .select()
    .from(jobs)
    .where(eq(jobs.projectId, projectId))
    .orderBy(desc(jobs.priority), jobs.createdAt)
    .all()
    .map((job) => {
      const event = times.get(job.id);
      const statusEvents: Record<string, string> = {
        PAUSED: 'job.paused',
        BLOCKED: 'job.blocked',
        FAILED: 'job.failed',
        COMPLETED: 'job.completed',
        CANCELLED: 'job.cancelled',
      };
      const statusEvent = statusEvents[job.status];
      const queuedAt = Math.max(
        job.createdAt,
        event?.get('job.resumed') ?? 0,
        event?.get('job.recovered') ?? 0,
      );
      const possible =
        ['FAILED', 'BLOCKED'].includes(job.status) &&
        !!job.workspaceId &&
        (job.error === ticketReportError ||
          job.error === legacyError ||
          job.error?.includes('后台进程') ||
          held.has(job.id));
      const last = possible
        ? db.select().from(runs).where(eq(runs.jobId, job.id)).orderBy(desc(runs.createdAt)).get()
        : null;
      const canFinalize =
        last &&
        completedReport(last) &&
        !(
          job.jobType === 'ACTION' &&
          db
            .select({ batch: actions.reviewBatch })
            .from(actions)
            .where(eq(actions.id, job.targetId))
            .get()?.batch
        );
      return {
        ...job,
        lockHeld: held.has(job.id),
        ...(canFinalize ? { finalizeRunId: last.id } : {}),
        ...(job.error === legacyError
          ? { error: '上次收尾检测到后台进程，旧版本未记录进程明细' }
          : {}),
        queuedAt,
        startedAt: event?.get('job.started') ?? runTimes.get(job.id)?.startedAt ?? null,
        statusChangedAt: (statusEvent && event?.get(statusEvent)) || job.updatedAt,
        finishedAt: ['COMPLETED', 'CANCELLED'].includes(job.status)
          ? (event?.get(statusEvent!) ?? job.updatedAt)
          : null,
      };
    });
}
