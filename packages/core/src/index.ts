import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { events, outbox, type Db } from '@workbench/database';
import type { TicketStatus, JobStatus } from '@workbench/shared';
export const id = () => randomUUID();
export const stamp = () => ({ createdAt: Date.now(), updatedAt: Date.now() });
export class DomainError extends Error {
  constructor(
    public code: string,
    message: string,
    public statusCode = 409,
  ) {
    super(message);
  }
}
export function requireValue<T>(value: T | null | undefined, label = '资源'): T {
  if (value == null) throw new DomainError('NOT_FOUND', `${label}不存在`, 404);
  return value;
}
const transitions: Record<TicketStatus, TicketStatus[]> = {
  CREATED: ['ANALYZING', 'CANCELLED'],
  ANALYZING: [
    'NEEDS_INFO',
    'PLAN_READY',
    'AWAITING_APPROVAL',
    'APPROVED',
    'FAILED',
    'BLOCKED',
    'CANCELLED',
  ],
  NEEDS_INFO: ['ANALYZING', 'CANCELLED'],
  PLAN_READY: ['AWAITING_APPROVAL', 'APPROVED', 'CHANGES_REQUESTED', 'CANCELLED'],
  AWAITING_APPROVAL: ['APPROVED', 'CHANGES_REQUESTED', 'CANCELLED'],
  CHANGES_REQUESTED: ['ANALYZING', 'CANCELLED'],
  APPROVED: ['QUEUED', 'CANCELLED'],
  QUEUED: ['IN_PROGRESS', 'CANCELLED', 'CHANGES_REQUESTED', 'AWAITING_APPROVAL'],
  IN_PROGRESS: ['REVIEW', 'PAUSED', 'BLOCKED', 'FAILED', 'CANCELLED'],
  PAUSED: ['QUEUED', 'BLOCKED', 'CANCELLED'],
  BLOCKED: ['ANALYZING', 'QUEUED', 'IN_PROGRESS', 'DONE', 'FAILED', 'CANCELLED'],
  REVIEW: ['DONE', 'CHANGES_REQUESTED', 'CANCELLED'],
  DONE: [],
  FAILED: ['ANALYZING', 'QUEUED', 'CHANGES_REQUESTED', 'CANCELLED'],
  CANCELLED: [],
};
export function assertTicketTransition(from: TicketStatus, to: TicketStatus) {
  if (from !== to && !transitions[from].includes(to))
    throw new DomainError('INVALID_TRANSITION', `Ticket 不能从 ${from} 转为 ${to}`);
}
export function isTerminal(status: JobStatus) {
  return ['COMPLETED', 'FAILED', 'CANCELLED'].includes(status);
}
export function emit(
  db: Db,
  projectId: string,
  type: string,
  payload: Record<string, unknown> = {},
) {
  const event = { id: id(), projectId, type, payload, ...stamp() };
  db.transaction((tx) => {
    tx.insert(events).values(event).run();
    tx.insert(outbox).values({ id: event.id, projectId }).run();
  });
  return event;
}
export function getEvent(db: Db, eventId: string) {
  return db.select().from(events).where(eq(events.id, eventId)).get();
}
