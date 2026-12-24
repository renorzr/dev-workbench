import { Attachments } from './modules/attachments.js';
import { eq, and, desc, isNull, inArray, getTableColumns, sql } from 'drizzle-orm';
import * as tables from '@workbench/database';
import type { Db } from '@workbench/database';
import { emit } from '@workbench/core';
import { Projects } from './modules/projects.js';
import { Tasks } from './modules/tasks.js';
import { Runtimes, type RuntimeFactory } from './modules/runtimes.js';
import { Agents } from './modules/agents.js';
import { Scheduler } from './modules/scheduler.js';
import { Deployments } from './modules/deployments.js';
import { Dependencies } from './modules/dependencies.js';
import { backfillTicketAnswers } from './modules/answers.js';
import { Acceptances } from './modules/acceptances.js';
import { ResourceCleanup } from './modules/resource-cleanup.js';
import { Mainline } from './modules/mainline.js';
import { queueJobs } from './modules/queue-jobs.js';

export class Workbench {
  readonly projects: Projects;
  readonly tasks: Tasks;
  readonly runtimes: Runtimes;
  readonly agents: Agents;
  readonly scheduler: Scheduler;
  readonly deployments: Deployments;
  readonly attachments: Attachments;
  readonly acceptances: Acceptances;
  readonly cleanup: ResourceCleanup;
  readonly mainline: Mainline;
  private timer: NodeJS.Timeout | null = null;
  private dispatching = false;
  private recovering = false;
  constructor(
    readonly db: Db,
    readonly root: string,
    readonly broadcast: (event: unknown) => void,
    factory?: RuntimeFactory,
  ) {
    this.projects = new Projects(db);
    this.tasks = new Tasks(db);
    this.runtimes = new Runtimes(db, root, factory, (jobId) =>
      broadcast({ type: 'job.resources', jobId }),
    );
    this.attachments = new Attachments(root);
    this.agents = new Agents(db, this.projects, this.tasks, this.runtimes, this.attachments);
    this.deployments = new Deployments(db, root);
    this.mainline = new Mainline(db);
    this.acceptances = new Acceptances(db, this.deployments, this.mainline);
    this.cleanup = new ResourceCleanup(db, root);
    this.agents.onResourceCleanup = (projectId, operation, ticketId) =>
      operation === 'query'
        ? this.cleanup.detail(projectId, ticketId)
        : this.cleanup.request(projectId);
    this.scheduler = new Scheduler(
      db,
      root,
      this.tasks,
      this.projects,
      this.agents,
      this.runtimes,
      this.deployments,
      this.acceptances,
      this.cleanup,
    );
    this.agents.onControlJob = (projectId, jobId, operation) =>
      this.scheduler[operation](projectId, jobId);
    this.tasks.onTicketCreated = (ticketId) => queueMicrotask(() => this.agents.analyze(ticketId));
    this.tasks.onQueued = (projectId) => queueMicrotask(() => this.scheduler.pump(projectId));
    this.acceptances.onQueued = (projectId) => queueMicrotask(() => this.scheduler.pump(projectId));
    this.mainline.onQueued = (projectId) => queueMicrotask(() => this.scheduler.pump(projectId));
    this.cleanup.onQueued = (projectId) => queueMicrotask(() => this.scheduler.pump(projectId));
  }
  async start() {
    await this.cleanup.recover();
    this.acceptances.recover();
    this.mainline.recover();
    backfillTicketAnswers(this.db);
    await this.deployments.recover();
    const interrupted = await this.runtimes.recover();
    for (const project of interrupted)
      for (const runId of project.runIds) {
        const run = this.db.select().from(tables.runs).where(eq(tables.runs.id, runId)).get();
        if (run?.jobId)
          await this.scheduler.queueRuntimeRecovery(
            run.jobId,
            run.id,
            project.reason,
            project.stopped,
          );
      }
    this.runtimes.maintain();
    this.timer = setInterval(() => {
      void this.dispatch();
      this.runtimes.maintain();
      if (!this.recovering) {
        this.recovering = true;
        void this.scheduler
          .maintainRecovery()
          .catch(() => {})
          .finally(() => {
            this.recovering = false;
          });
      }
      for (const p of this.projects.list())
        if (p.status === 'ACTIVE') {
          this.agents.resumeAnsweredAnalyses(p.id);
          for (const ticket of this.db
            .select()
            .from(tables.tickets)
            .where(
              and(
                eq(tables.tickets.projectId, p.id),
                inArray(tables.tickets.status, ['CREATED', 'CHANGES_REQUESTED']),
              ),
            )
            .all())
            this.agents.analyze(ticket.id);
          this.scheduler.pump(p.id);
        }
    }, 400);
    this.timer.unref();
  }
  async dispatch() {
    if (this.dispatching) return;
    this.dispatching = true;
    try {
      const pending = this.db
        .select()
        .from(tables.outbox)
        .where(isNull(tables.outbox.deliveredAt))
        .limit(200)
        .all();
      for (const entry of pending) {
        const event = this.db
          .select()
          .from(tables.events)
          .where(eq(tables.events.id, entry.id))
          .get();
        if (!event) continue;
        try {
          if (
            event.type === 'action.created' &&
            event.payload.interruptCurrent &&
            typeof event.payload.actionId === 'string'
          )
            await this.scheduler.preempt(event.projectId, event.payload.actionId);
          this.broadcast(event);
          this.db
            .update(tables.outbox)
            .set({ deliveredAt: Date.now() })
            .where(eq(tables.outbox.id, event.id))
            .run();
        } catch (error) {
          this.db
            .update(tables.outbox)
            .set({ attempts: entry.attempts + 1 })
            .where(eq(tables.outbox.id, entry.id))
            .run();
          if (entry.attempts >= 2) {
            this.db
              .update(tables.outbox)
              .set({ deliveredAt: Date.now() })
              .where(eq(tables.outbox.id, entry.id))
              .run();
            emit(this.db, event.projectId, 'operation.failed', {
              error: error instanceof Error ? error.message : String(error),
              eventId: event.id,
            });
          }
        }
      }
    } finally {
      this.dispatching = false;
    }
  }
  projectRuns(projectId: string, compactRuns: boolean, offset: number, size: number) {
    const db = this.db;
    const runColumns = getTableColumns(tables.runs);
    return db
      .select(
        compactRuns
          ? {
              ...runColumns,
              report: sql`json_remove(${tables.runs.report}, '$.git')`.mapWith(tables.runs.report),
              resumeContext:
                sql`json_remove(${tables.runs.resumeContext}, '$.snapshot', '$.startSnapshot', '$.confirmedSnapshot')`.mapWith(
                  tables.runs.resumeContext,
                ),
            }
          : runColumns,
      )
      .from(tables.runs)
      .where(eq(tables.runs.projectId, projectId))
      .orderBy(desc(tables.runs.createdAt), desc(tables.runs.id))
      .limit(size)
      .offset(offset)
      .all()
      .map((run) => ({ ...run, snapshotDetailsOmitted: compactRuns }));
  }
  snapshot(projectId: string, compactRuns = false, ticketView = false) {
    const db = this.db;

    const deployments = this.deployments.jobDeployments(projectId);
    return {
      project: this.projects.get(projectId),
      collaborationCount:
        db
          .select({ n: sql<number>`count(*)` })
          .from(tables.collaborations)
          .where(
            and(
              eq(tables.collaborations.projectId, projectId),
              inArray(tables.collaborations.state, ['OPEN', 'SEALED']),
            ),
          )
          .get()?.n ?? 0,
      dependencyStates: Object.fromEntries(
        db
          .select()
          .from(tables.tickets)
          .where(eq(tables.tickets.projectId, projectId))
          .all()
          .filter((t) => new Dependencies(db).edges(t.id).length)
          .map((t) => [t.id, new Dependencies(db).state(t.id)]),
      ),
      runtime: this.runtimes.config(projectId),
      conversations: db
        .select()
        .from(tables.conversations)
        .where(eq(tables.conversations.projectId, projectId))
        .orderBy(desc(tables.conversations.updatedAt))
        .all(),
      tickets: db
        .select()
        .from(tables.tickets)
        .where(eq(tables.tickets.projectId, projectId))
        .orderBy(desc(tables.tickets.createdAt))
        .all(),
      actions: db
        .select()
        .from(tables.actions)
        .where(eq(tables.actions.projectId, projectId))
        .orderBy(desc(tables.actions.createdAt))
        .all(),
      jobs: queueJobs(db, projectId).map((job) => {
        const container = this.runtimes.docker.resources.info(job.id);
        if (container) return { ...job, container };
        const deployment = deployments.get(job.id);
        // Do not show an earlier attempt while a resumed job is validating again.
        if (!deployment || (deployment.createdAt < job.queuedAt && deployment.status !== 'RUNNING'))
          return job;
        return { ...job, deployment };
      }),
      runs: ticketView ? [] : this.projectRuns(projectId, compactRuns, 0, 100),
      runCount: db
        .select({ n: sql<number>`count(*)` })
        .from(tables.runs)
        .where(eq(tables.runs.projectId, projectId))
        .get()!.n,
      workspaces: db
        .select()
        .from(tables.workspaces)
        .where(eq(tables.workspaces.projectId, projectId))
        .orderBy(desc(tables.workspaces.createdAt))
        .all(),
      agents: db.select().from(tables.agents).where(eq(tables.agents.projectId, projectId)).all(),
      locks: db.select().from(tables.locks).where(eq(tables.locks.projectId, projectId)).all(),
      events: ticketView
        ? []
        : db
            .select()
            .from(tables.events)
            .where(eq(tables.events.projectId, projectId))
            .orderBy(desc(tables.events.createdAt))
            .limit(100)
            .all(),
    };
  }
  async close() {
    if (this.timer) clearInterval(this.timer);
    this.agents.beginClose();
    while (this.dispatching) await new Promise((r) => setTimeout(r, 20));
    await this.scheduler.close();
    await this.agents.settle();
  }
}
