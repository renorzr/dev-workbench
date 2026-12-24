import { recentLogOffset, maxLogEvents } from '@workbench/shared/execution-log';
import { and, asc, desc, eq, gt, lt, or, sql } from 'drizzle-orm';
import { tickets, jobs, runs, events, executionEvents, type Db } from '@workbench/database';
import { requireValue } from '@workbench/core';
import type { ExecutionLogPage, WorkbenchEvent } from '@workbench/shared';

function ticketScope(db: Db, ticketId: string) {
  const ticket = requireValue(
    db.select().from(tickets).where(eq(tickets.id, ticketId)).get(),
    'Ticket',
  );
  const jobIds = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.projectId, ticket.projectId),
        or(
          and(eq(jobs.jobType, 'TICKET'), eq(jobs.targetId, ticket.id)),
          ticket.sourceActionId
            ? and(eq(jobs.jobType, 'ACTION'), eq(jobs.targetId, ticket.sourceActionId))
            : sql`0`,
        ),
      ),
    );
  const runFilter = and(
    eq(runs.projectId, ticket.projectId),
    or(eq(runs.ticketId, ticket.id), sql`${runs.jobId} IN (${jobIds})`),
  );
  return { ticket, jobIds, runFilter };
}
export function ticketRuns(db: Db, ticketId: string) {
  const { runFilter } = ticketScope(db, ticketId);
  return db
    .select()
    .from(runs)
    .where(runFilter)
    .orderBy(desc(runs.createdAt), desc(sql`${runs}.rowid`))
    .all();
}
export function ticketTimeline(db: Db, ticketId: string): WorkbenchEvent[] {
  const { ticket, jobIds, runFilter } = ticketScope(db, ticketId);
  const runIds = db.select({ id: runs.id }).from(runs).where(runFilter);
  return db
    .select()
    .from(events)
    .where(
      and(
        eq(events.projectId, ticket.projectId),
        or(
          sql`json_extract(${events.payload}, '$.ticketId') = ${ticket.id}`,
          sql`json_extract(${events.payload}, '$.jobId') IN (${jobIds})`,
          sql`json_extract(${events.payload}, '$.runId') IN (${runIds})`,
        ),
        // Stream deltas belong in the Run log; only lifecycle events belong in the timeline.
        sql`NOT (${events.type} = 'run.updated' AND json_type(${events.payload}, '$.method') IS NOT NULL)`,
      ),
    )
    .orderBy(asc(events.createdAt), asc(sql`${events}.rowid`))
    .all();
}
export function executionLogPage(
  db: Db,
  runId: string,
  after: number,
  limit: number,
  before?: number,
): ExecutionLogPage {
  requireValue(db.select({ id: runs.id }).from(runs).where(eq(runs.id, runId)).get(), 'Run');
  // rowid is the persisted append order: timestamps and random UUIDs cannot be used as a stream cursor.
  const sequence = sql<number>`${executionEvents}.rowid`;
  const query = () =>
    db
      .select({
        id: executionEvents.id,
        runId: executionEvents.runId,
        type: executionEvents.type,
        payload: executionEvents.payload,
        createdAt: executionEvents.createdAt,
        sequence,
      })
      .from(executionEvents);
  if (before !== undefined) {
    let end = before;
    let page: ExecutionLogPage['events'] = [];
    const cap = Math.min(limit, maxLogEvents);
    // Read backwards in bounded chunks. A busy command may emit many deltas.
    for (let batch = 32; ; batch *= 2) {
      const size = Math.min(batch, cap - page.length);
      const rows = query()
        .where(and(eq(executionEvents.runId, runId), lt(sequence, end)))
        .orderBy(desc(sequence))
        .limit(size + 1)
        .all();
      page = [...rows.slice(0, size).reverse(), ...page];
      const offset = recentLogOffset(page);
      if (offset || rows.length <= size || page.length >= cap) {
        return {
          events: page.slice(offset),
          nextCursor: page.at(-1)?.sequence ?? 0,
          hasMore: offset > 0 || rows.length > size,
        };
      }
      end = page[0].sequence;
    }
  }
  const rows = query()
    .where(and(eq(executionEvents.runId, runId), gt(sequence, after)))
    .orderBy(asc(sequence))
    .limit(limit + 1)
    .all();
  const page = rows.slice(0, limit);
  return { events: page, nextCursor: page.at(-1)?.sequence ?? after, hasMore: rows.length > limit };
}
