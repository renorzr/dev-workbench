import { eq, and, asc, inArray, sql } from 'drizzle-orm';
import { tickets, events, plans, runs, type Db } from '@workbench/database';
import { emit, requireValue } from '@workbench/core';
import type { TicketDiscussionEntry, PlanContent } from '@workbench/shared';

function planBody(plan: PlanContent) {
  const parts = [
    plan.summary,
    '### 实施步骤',
    plan.steps.map((s, i) => `${i + 1}. ${s}`).join('\n'),
  ];
  if (plan.affectedFiles.length)
    parts.push('### 涉及文件', plan.affectedFiles.map((f) => `- ${f}`).join('\n'));
  if (plan.risks.length) parts.push('### 注意事项', plan.risks.map((r) => `- ${r}`).join('\n'));
  return parts.join('\n\n');
}
export function ticketDiscussion(db: Db, ticketId: string): TicketDiscussionEntry[] {
  const ticket = requireValue(
    db.select().from(tickets).where(eq(tickets.id, ticketId)).get(),
    'Ticket',
  );
  const entries: TicketDiscussionEntry[] = [];
  const feedback = db
    .select()
    .from(events)
    .where(
      and(
        eq(events.projectId, ticket.projectId),
        sql`json_extract(${events.payload}, '$.ticketId') = ${ticketId}`,
        inArray(events.type, [
          'ticket.comment',
          'ticket.changes_requested',
          'ticket.changes_withdrawn',
          'ticket.answered',
        ]),
      ),
    )
    .orderBy(asc(events.createdAt))
    .all();
  for (const event of feedback) {
    const body =
      event.type === 'ticket.answered'
        ? `**问题**\n\n${String(event.payload.question ?? '')}\n\n**答复**\n\n${String(event.payload.answer ?? '')}`
        : event.type === 'ticket.changes_requested' || event.type === 'ticket.changes_withdrawn'
          ? event.payload.feedback
          : event.payload.body;
    if (typeof body === 'string' && body.trim())
      entries.push({
        id: event.id,
        author: 'USER',
        kind:
          event.type === 'ticket.answered'
            ? 'ANSWER'
            : event.type === 'ticket.changes_requested' || event.type === 'ticket.changes_withdrawn'
              ? 'CHANGES_REQUESTED'
              : 'COMMENT',
        body,
        ...(event.type === 'ticket.changes_withdrawn' ? { status: 'WITHDRAWN' } : {}),
        createdAt: event.createdAt,
        ...(typeof event.payload.runId === 'string' ? { runId: event.payload.runId } : {}),
      });
  }
  for (const plan of db
    .select()
    .from(plans)
    .where(eq(plans.ticketId, ticketId))
    .orderBy(asc(plans.version))
    .all()) {
    entries.push({
      id: `plan:${plan.id}`,
      author: 'MONITOR',
      kind: 'PLAN',
      body: planBody(plan),
      createdAt: plan.createdAt,
      planId: plan.id,
      planVersion: plan.version,
      status: plan.status,
    });
  }
  for (const run of db
    .select()
    .from(runs)
    .where(eq(runs.ticketId, ticketId))
    .orderBy(asc(runs.createdAt))
    .all()) {
    if (run.role === 'MONITOR') {
      if (run.error && ['FAILED', 'BLOCKED'].includes(run.status))
        entries.push({
          id: `run:${run.id}`,
          author: 'MONITOR',
          kind: 'ERROR',
          body: run.error,
          createdAt: run.finishedAt ?? run.updatedAt,
          runId: run.id,
          status: run.status,
        });
      continue;
    }
    if (
      run.role !== 'DEVELOPER' ||
      !['COMPLETED', 'FAILED', 'BLOCKED', 'INTERRUPTED', 'CONTINUED'].includes(run.status)
    )
      continue;
    let body = typeof run.report?.summary === 'string' ? run.report.summary : run.output;
    if (!body && run.error) body = run.error;
    if (!body) continue;
    if (typeof run.report?.continuationReason === 'string')
      body += '\n\n' + run.report.continuationReason;
    if (Array.isArray(run.report?.diagnostics) && run.report.diagnostics.length)
      body +=
        '\n\n### 诊断记录\n' +
        run.report.diagnostics
          .filter((entry): entry is string => typeof entry === 'string')
          .map((entry) => `- ${entry}`)
          .join('\n');
    if (Array.isArray(run.report?.tests)) {
      const tests = run.report.tests.filter(
        (t): t is { command: string; result: string; details?: string } =>
          Boolean(
            t &&
            typeof t === 'object' &&
            'command' in t &&
            typeof t.command === 'string' &&
            'result' in t &&
            typeof t.result === 'string',
          ),
      );
      if (tests.length)
        body +=
          '\n\n### 测试结果\n' +
          tests
            .map((t) => `- ${t.command} — ${t.result}${t.details ? `：${t.details}` : ''}`)
            .join('\n');
    }
    entries.push({
      id: `run:${run.id}`,
      author: 'DEVELOPER',
      kind: 'EXECUTION',
      body,
      createdAt: run.finishedAt ?? run.updatedAt,
      runId: run.id,
      status: run.status,
    });
  }
  return entries.sort(
    (a, b) =>
      a.createdAt - b.createdAt ||
      Number(b.author === 'USER') - Number(a.author === 'USER') ||
      a.id.localeCompare(b.id),
  );
}
export function addTicketComment(db: Db, ticketId: string, body: string) {
  const ticket = requireValue(
    db.select().from(tickets).where(eq(tickets.id, ticketId)).get(),
    'Ticket',
  );
  return db.transaction((tx) => {
    const event = emit(tx, ticket.projectId, 'ticket.comment', { ticketId, body, author: 'USER' });
    tx.update(tickets).set({ updatedAt: Date.now() }).where(eq(tickets.id, ticketId)).run();
    return {
      id: event.id,
      author: 'USER' as const,
      kind: 'COMMENT' as const,
      body,
      createdAt: event.createdAt,
    };
  });
}
