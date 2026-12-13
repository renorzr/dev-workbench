import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { events, executionEvents, outbox, runs, tickets, type Db } from '@workbench/database';
import type { PendingQuestion, Ticket } from '@workbench/shared';

export function questionText(question: PendingQuestion) {
  return String(
    question.params.question ?? JSON.stringify(question.params.questions ?? question.params),
  );
}

// Both history and incremental execution logs use the same immutable answer identity.
export function recordTicketAnswer(
  db: Db,
  ticket: Ticket,
  question: PendingQuestion,
  answeredAt = question.answeredAt ?? Date.now(),
) {
  if (!question.resolved || typeof question.answer !== 'string') return;
  const run = db.select().from(runs).where(eq(runs.id, question.runId)).get();
  if (!run || run.projectId !== ticket.projectId) return;
  const id = `ticket-answer:${ticket.id}:${question.id}`;
  const payload = {
    ticketId: ticket.id,
    questionId: question.id,
    runId: run.id,
    jobId: run.jobId,
    question: questionText(question),
    answer: question.answer,
  };
  db.transaction((tx) => {
    const inserted = tx
      .insert(events)
      .values({
        id,
        projectId: ticket.projectId,
        type: 'ticket.answered',
        payload,
        createdAt: answeredAt,
        updatedAt: answeredAt,
      })
      .onConflictDoNothing()
      .run();
    if (inserted.changes) tx.insert(outbox).values({ id, projectId: ticket.projectId }).run();
    tx.insert(executionEvents)
      .values({
        id,
        projectId: ticket.projectId,
        runId: run.id,
        type: 'workbench/userAnswer',
        payload,
        createdAt: answeredAt,
        updatedAt: answeredAt,
      })
      .onConflictDoNothing()
      .run();
  });
}

export function backfillTicketAnswers(db: Db) {
  for (const ticket of db
    .select()
    .from(tickets)
    .where(sql`json_extract(${tickets.pendingQuestion}, '$.resolved') = 1`)
    .all()) {
    const question = ticket.pendingQuestion!;
    if (
      db
        .select({ id: events.id })
        .from(events)
        .where(eq(events.id, `ticket-answer:${ticket.id}:${question.id}`))
        .get()
    )
      continue;
    const original = db
      .select()
      .from(events)
      .where(
        and(
          eq(events.projectId, ticket.projectId),
          eq(events.type, 'ticket.updated'),
          sql`json_extract(${events.payload}, '$.ticketId') = ${ticket.id}`,
          sql`json_extract(${events.payload}, '$.answered') = 1`,
        ),
      )
      .orderBy(desc(events.createdAt), desc(sql`${events}.rowid`))
      .get();
    recordTicketAnswer(
      db,
      ticket,
      question,
      question.answeredAt ?? original?.createdAt ?? ticket.updatedAt,
    );
  }
}

export function ticketAnswerContext(db: Db, ticketId: string | null | undefined) {
  if (!ticketId) return '';
  const answers = db
    .select()
    .from(events)
    .where(
      and(
        eq(events.type, 'ticket.answered'),
        sql`json_extract(${events.payload}, '$.ticketId') = ${ticketId}`,
      ),
    )
    .orderBy(asc(events.createdAt), asc(sql`${events}.rowid`))
    .all();
  return answers.length
    ? `\n用户已提交的答复（按时间升序）：${JSON.stringify(answers.map((event) => ({ questionId: event.payload.questionId, question: event.payload.question, answer: event.payload.answer, answeredAt: event.createdAt })))}\n继续执行时采用这些答复，后续针对同一事项的答复优先；不要重复询问已回答的问题。`
    : '';
}
