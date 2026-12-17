import { assetLinks, assetVersions, studioAssets } from '@workbench/database';
import { z } from 'zod';
import { eq, and, desc, inArray, sql } from 'drizzle-orm';
import {
  tickets,
  projects,
  plans,
  approvals,
  jobs,
  actions,
  conversations,
  workspaces,
  events,
  messages,
  runs,
  deployments,
  ticketAcceptances,
  ticketResults,
  locks,
  projectClaims,
  type Db,
} from '@workbench/database';
import {
  ticketInput,
  testScopes,
  appendAttachments,
  ticketDraftInput,
  actionInput,
  planContentSchema,
  type PlanContent,
  type TestScope,
  ticketBatchInput,
} from '@workbench/shared';
import {
  id,
  stamp,
  emit,
  requireValue,
  DomainError,
  assertTicketTransition,
} from '@workbench/core';
import { Dependencies } from './dependencies.js';

export class Tasks {
  onTicketCreated?: (ticketId: string) => void;
  onQueued?: (projectId: string) => void;
  constructor(readonly db: Db) {}
  ticket(ticketId: string) {
    return requireValue(
      this.db.select().from(tickets).where(eq(tickets.id, ticketId)).get(),
      'Ticket',
    );
  }
  action(actionId: string) {
    return requireValue(
      this.db.select().from(actions).where(eq(actions.id, actionId)).get(),
      'Action',
    );
  }
  job(jobId: string, projectId?: string) {
    const job = requireValue(this.db.select().from(jobs).where(eq(jobs.id, jobId)).get(), 'Job');
    if (projectId && job.projectId !== projectId)
      throw new DomainError('NOT_FOUND', 'Job 不属于当前项目', 404);
    return job;
  }
  conversation(projectId: string, conversationId?: string) {
    if (!conversationId) return null;
    const c = requireValue(
      this.db.select().from(conversations).where(eq(conversations.id, conversationId)).get(),
      '对话',
    );
    if (c.projectId !== projectId)
      throw new DomainError('PROJECT_MISMATCH', '对话不属于当前项目', 400);
    return c.id;
  }
  private draftDescription(message: typeof messages.$inferSelect, description: string) {
    const receipt = this.db
      .select({ payload: events.payload })
      .from(events)
      .where(
        and(
          eq(events.projectId, message.projectId),
          eq(events.type, 'conversation.message'),
          sql`json_extract(${events.payload}, '$.messageId') = ${message.id}`,
        ),
      )
      .get();
    const sourceId = receipt?.payload.sourceMessageId;
    if (typeof sourceId !== 'string') return description;
    const source = this.db
      .select({ content: messages.content })
      .from(messages)
      .where(
        and(
          eq(messages.id, sourceId),
          eq(messages.conversationId, message.conversationId),
          eq(messages.role, 'user'),
        ),
      )
      .get();
    return appendAttachments(description, source?.content ?? '');
  }
  createTicket(projectId: string, input: unknown) {
    const parsed = ticketInput.parse(input);
    const conv = this.conversation(projectId, parsed.conversationId);
    const ticket = {
      id: id(),
      projectId,
      title: parsed.title,
      description: parsed.description,
      executionAuthorization: parsed.executionAuthorization,
      testScope: parsed.testScope,
      createdFromConversationId: conv,
      ...stamp(),
    };
    this.db.transaction((tx) => {
      tx.insert(tickets).values(ticket).run();
      for (const m of ticket.description.matchAll(/@asset\(([a-f0-9-]{36})@(\d+)\)/gi)) {
        const assetId = m[1]!,
          version = Number(m[2]);
        requireValue(
          tx
            .select({ id: studioAssets.id })
            .from(studioAssets)
            .innerJoin(assetVersions, eq(studioAssets.id, assetVersions.assetId))
            .where(
              and(
                eq(studioAssets.id, assetId),
                eq(studioAssets.projectId, projectId),
                eq(assetVersions.version, version),
              ),
            )
            .get(),
          '引用的资产版本',
        );
        tx.insert(assetLinks)
          .values({ assetId, version, ticketId: ticket.id })
          .onConflictDoNothing()
          .run();
      }
      new Dependencies(tx).set(ticket.id, parsed.dependsOn);
      emit(tx, projectId, 'ticket.created', { ticketId: ticket.id });
    });
    this.onTicketCreated?.(ticket.id);
    return this.ticket(ticket.id);
  }
  proposeTicket(projectId: string, messageId: string, input: unknown) {
    const content = ticketDraftInput.parse(input);
    const message = requireValue(
      this.db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.id, messageId),
            eq(messages.projectId, projectId),
            eq(messages.role, 'assistant'),
          ),
        )
        .get(),
      'Assistant 消息',
    );
    if (message.status !== 'RUNNING')
      throw new DomainError('MESSAGE_NOT_RUNNING', '只能为正在生成的 Assistant 回复整理草稿');
    if (message.ticketDraft?.ticketId) return message.ticketDraft;
    if (message.ticketDraftBatch || message.ticketDraft)
      throw new DomainError(
        'DRAFT_EXISTS',
        '本条回复已有草稿；多个任务请用 workbench_propose_tickets 一次整理完整草稿组',
      );
    const draft = {
      id: id(),
      ...content,
      ticketId: null,
      executionAuthorization: null,
    };
    this.db
      .update(messages)
      .set({ ticketDraft: draft, updatedAt: Date.now() })
      .where(eq(messages.id, messageId))
      .run();
    emit(this.db, projectId, 'conversation.updated', {
      conversationId: message.conversationId,
      messageId,
      draftId: draft.id,
    });
    return draft;
  }
  proposeTickets(projectId: string, messageId: string, input: unknown) {
    const parsed = ticketBatchInput.parse(input);
    const message = requireValue(
      this.db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.id, messageId),
            eq(messages.projectId, projectId),
            eq(messages.role, 'assistant'),
          ),
        )
        .get(),
      'Assistant 消息',
    );
    if (message.status !== 'RUNNING')
      throw new DomainError('MESSAGE_NOT_RUNNING', '只能为正在生成的 Assistant 回复整理草稿');
    if (message.ticketDraft?.ticketId || message.ticketDraftBatch?.tickets.some((t) => t.ticketId))
      throw new DomainError('DRAFT_CREATED', '已创建的草稿不能替换');
    const byKey = new Map(parsed.tickets.map((t) => [t.key, t]));
    if (byKey.size !== parsed.tickets.length)
      throw new DomainError('DUPLICATE_KEY', '草稿 key 不能重复');
    const visiting = new Set<string>(),
      visited = new Set<string>();
    const visit = (key: string) => {
      if (visiting.has(key))
        throw new DomainError('DEPENDENCY_CYCLE', 'Ticket 不能依赖自己或形成循环依赖');
      if (visited.has(key)) return;
      visiting.add(key);
      for (const dependency of byKey.get(key)!.dependsOn) {
        if (byKey.has(dependency)) visit(dependency);
        else {
          const existing = this.ticket(dependency);
          if (existing.projectId !== projectId || existing.purpose !== 'DEVELOPMENT')
            throw new DomainError('INVALID_DEPENDENCY', '依赖必须是同一项目的研发 Ticket');
        }
      }
      visiting.delete(key);
      visited.add(key);
    };
    for (const key of byKey.keys()) visit(key);
    const draft = {
      id: id(),
      tickets: parsed.tickets.map((t) => ({ ...t, ticketId: null })),
      executionAuthorization: null,
    };
    this.db
      .update(messages)
      .set({ ticketDraft: null, ticketDraftBatch: draft, updatedAt: Date.now() })
      .where(eq(messages.id, messageId))
      .run();
    emit(this.db, projectId, 'conversation.updated', {
      conversationId: message.conversationId,
      messageId,
      draftId: draft.id,
    });
    return draft;
  }
  createTicketsFromDraft(
    conversationId: string,
    messageId: string,
    draftId: string,
    executionAuthorization: 'REQUIRES_APPROVAL' | 'AUTHORIZED',
    testScope: TestScope = 'TARGETED',
  ) {
    let created = false;
    const result = this.db.transaction(
      (tx) => {
        const message = requireValue(
          tx
            .select()
            .from(messages)
            .where(
              and(
                eq(messages.id, messageId),
                eq(messages.conversationId, conversationId),
                eq(messages.role, 'assistant'),
              ),
            )
            .get(),
          'Assistant 消息',
        );
        const draft = message.ticketDraftBatch;
        if (!draft || draft.id !== draftId)
          throw new DomainError('STALE_DRAFT', '草稿不存在或已更新，请刷新');
        const tasks = new Tasks(tx);
        if (draft.tickets.every((t) => t.ticketId))
          return draft.tickets.map((t) => tasks.ticket(t.ticketId!));
        if (message.status !== 'COMPLETED')
          throw new DomainError('DRAFT_NOT_READY', '请等待 Assistant 完成草稿后再创建 Ticket');
        const mapping = new Map(
          draft.tickets.map((d) => [
            d.key,
            tasks.createTicket(message.projectId, {
              title: d.title,
              description: tasks.draftDescription(message, d.description),
              conversationId,
              testScope,
              executionAuthorization,
            }).id,
          ]),
        );
        for (const item of draft.tickets)
          new Dependencies(tx).set(
            mapping.get(item.key)!,
            item.dependsOn.map((key) => mapping.get(key) ?? key),
          );
        tx.update(messages)
          .set({
            ticketDraftBatch: {
              ...draft,
              tickets: draft.tickets.map((t) => ({ ...t, ticketId: mapping.get(t.key)! })),
              executionAuthorization,
            },
            updatedAt: Date.now(),
          })
          .where(eq(messages.id, messageId))
          .run();
        emit(tx, message.projectId, 'conversation.updated', {
          conversationId,
          messageId,
          ticketIds: [...mapping.values()],
          source: 'USER_BATCH_DRAFT_CLICK',
        });
        created = true;
        return [...mapping.values()].map((key) => tasks.ticket(key));
      },
      { behavior: 'immediate' },
    );
    if (created) for (const ticket of result) this.onTicketCreated?.(ticket.id);
    return result;
  }
  updateDependencies(ticketId: string, dependsOn: string[]) {
    const ticket = this.ticket(ticketId);
    if (
      this.db.select().from(workspaces).where(eq(workspaces.ticketId, ticketId)).get() ||
      ['ANALYZING', 'DONE', 'CANCELLED'].includes(ticket.status)
    )
      throw new DomainError('DEPENDENCIES_LOCKED', '开始开发后依赖固定；请在开发前调整依赖');
    this.db.transaction((tx) => {
      new Dependencies(tx).set(ticketId, dependsOn);
      const active = tx
        .select()
        .from(jobs)
        .where(eq(jobs.activeKey, `TICKET:${ticketId}`))
        .get();
      if (active && active.status !== 'PENDING')
        throw new DomainError('JOB_ACTIVE', '任务已开始，不能修改依赖');
      if (active)
        tx.update(jobs)
          .set({ status: 'CANCELLED', activeKey: null, updatedAt: Date.now() })
          .where(eq(jobs.id, active.id))
          .run();
      tx.update(tickets)
        .set({ status: 'CHANGES_REQUESTED', updatedAt: Date.now() })
        .where(eq(tickets.id, ticketId))
        .run();
      emit(tx, ticket.projectId, 'ticket.dependencies_updated', { ticketId, dependsOn });
    });
    this.onTicketCreated?.(ticketId);
    return new Dependencies(this.db).details(ticketId);
  }
  createTicketFromDraft(
    conversationId: string,
    messageId: string,
    draftId: string,
    executionAuthorization: 'REQUIRES_APPROVAL' | 'AUTHORIZED',
    testScope: TestScope = 'TARGETED',
  ) {
    let created = false;
    const ticket = this.db.transaction(
      (tx) => {
        const message = requireValue(
          tx
            .select()
            .from(messages)
            .where(
              and(
                eq(messages.id, messageId),
                eq(messages.conversationId, conversationId),
                eq(messages.role, 'assistant'),
              ),
            )
            .get(),
          'Assistant 消息',
        );
        const draft = message.ticketDraft;
        if (!draft || draft.id !== draftId)
          throw new DomainError('STALE_DRAFT', '草稿不存在或已更新，请刷新');
        if (draft.ticketId)
          return requireValue(
            tx.select().from(tickets).where(eq(tickets.id, draft.ticketId)).get(),
            '已创建 Ticket',
          );
        if (message.status !== 'COMPLETED')
          throw new DomainError('DRAFT_NOT_READY', '请等待 Assistant 完成草稿后再创建 Ticket');
        const task = new Tasks(tx).createTicket(message.projectId, {
          title: draft.title,
          description: this.draftDescription(message, draft.description),
          conversationId,
          testScope,
          executionAuthorization,
        });
        tx.update(messages)
          .set({
            ticketDraft: { ...draft, ticketId: task.id, executionAuthorization },
            updatedAt: Date.now(),
          })
          .where(eq(messages.id, messageId))
          .run();
        emit(tx, message.projectId, 'conversation.updated', {
          conversationId,
          messageId,
          ticketId: task.id,
          source: 'USER_DRAFT_CLICK',
        });
        created = true;
        return task;
      },
      { behavior: 'immediate' },
    );
    if (created) this.onTicketCreated?.(ticket.id);
    return ticket;
  }
  returnToApproval(ticketId: string) {
    const ticket = this.ticket(ticketId);
    const active = this.db
      .select()
      .from(jobs)
      .where(eq(jobs.activeKey, `TICKET:${ticketId}`))
      .get();
    if (active && !['PENDING', 'PAUSED'].includes(active.status))
      throw new DomainError('STILL_ACTIVE', '确认执行停止后才能退回待授权');
    this.db.transaction((tx) => {
      if (active)
        tx.update(jobs)
          .set({ status: 'CANCELLED', activeKey: null, updatedAt: Date.now() })
          .where(eq(jobs.id, active.id))
          .run();
      if (ticket.currentPlanId)
        tx.update(plans)
          .set({ status: 'PENDING_APPROVAL', updatedAt: Date.now() })
          .where(eq(plans.id, ticket.currentPlanId))
          .run();
      tx.update(tickets)
        .set({
          executionAuthorization: 'REQUIRES_APPROVAL',
          ...(ticket.currentPlanId ? { status: 'AWAITING_APPROVAL' as const } : {}),
          updatedAt: Date.now(),
        })
        .where(eq(tickets.id, ticketId))
        .run();
      emit(tx, ticket.projectId, 'ticket.authorization_revoked', {
        ticketId,
        previousAuthorization: ticket.executionAuthorization,
        preservedWorktree: true,
      });
    });
    return this.ticket(ticketId);
  }
  savePlan(
    ticketId: string,
    content: PlanContent,
    dependencyInputs?: Record<string, string> | null,
  ) {
    const parsed = planContentSchema.parse(content);
    this.db.transaction((tx) => {
      const ticket = requireValue(tx.select().from(tickets).where(eq(tickets.id, ticketId)).get());
      if (!['ANALYZING', 'PLAN_READY', 'CHANGES_REQUESTED'].includes(ticket.status))
        throw new DomainError('INVALID_STATE', '当前 Ticket 不能接收方案');
      const previous = tx
        .select()
        .from(plans)
        .where(eq(plans.ticketId, ticketId))
        .orderBy(desc(plans.version))
        .get();
      if (previous)
        tx.update(plans)
          .set({ status: 'SUPERSEDED', updatedAt: Date.now() })
          .where(eq(plans.id, previous.id))
          .run();
      const plan = {
        id: id(),
        projectId: ticket.projectId,
        ticketId,
        version: (previous?.version ?? 0) + 1,
        ...parsed,
        dependencyInputs:
          dependencyInputs === undefined
            ? new Dependencies(tx).state(ticketId).inputs
            : dependencyInputs,
        ...stamp(),
      };
      tx.insert(plans).values(plan).run();
      tx.update(tickets)
        .set({ status: 'AWAITING_APPROVAL', currentPlanId: plan.id, updatedAt: Date.now() })
        .where(eq(tickets.id, ticketId))
        .run();
      emit(tx, ticket.projectId, 'ticket.updated', {
        ticketId,
        planId: plan.id,
        status: 'AWAITING_APPROVAL',
      });
      if (ticket.executionAuthorization === 'AUTHORIZED')
        this.approveIn(tx, ticketId, plan.id, 'TICKET_AUTHORIZATION');
    });
    this.onQueued?.(this.ticket(ticketId).projectId);
    return this.db
      .select()
      .from(plans)
      .where(eq(plans.id, this.ticket(ticketId).currentPlanId!))
      .get()!;
  }
  private approveIn(
    db: Db,
    ticketId: string,
    planId: string,
    source: string,
    testScope?: TestScope,
  ) {
    const ticket = requireValue(db.select().from(tickets).where(eq(tickets.id, ticketId)).get());
    if (ticket.purpose !== 'DEVELOPMENT')
      throw new DomainError('INTERACTION_ONLY', '交互 Ticket 不进入开发队列');
    if (ticket.currentPlanId !== planId)
      throw new DomainError('STALE_PLAN', '方案已更新，请刷新后审批');
    const active = db
      .select()
      .from(jobs)
      .where(eq(jobs.activeKey, `TICKET:${ticketId}`))
      .get();
    if (active && testScope && ticket.testScope !== testScope)
      throw new DomainError('SCOPE_LOCKED', '已入队任务的回归范围已锁定');
    if (active) return active;
    if (!['AWAITING_APPROVAL', 'PLAN_READY', 'APPROVED'].includes(ticket.status))
      throw new DomainError('INVALID_STATE', '当前 Ticket 不能审批入队');
    const plan = requireValue(
      db
        .select()
        .from(plans)
        .where(and(eq(plans.id, planId), eq(plans.ticketId, ticketId)))
        .get(),
    );
    db.insert(approvals)
      .values({ id: id(), projectId: ticket.projectId, ticketId, planId, source, ...stamp() })
      .onConflictDoUpdate({ target: approvals.planId, set: { source, updatedAt: Date.now() } })
      .run();
    db.update(plans)
      .set({ status: 'APPROVED', updatedAt: Date.now() })
      .where(eq(plans.id, plan.id))
      .run();
    db.update(tickets)
      .set({
        status: 'QUEUED',
        executionAuthorization: 'AUTHORIZED',
        testScope: testScope ?? ticket.testScope,
        updatedAt: Date.now(),
      })
      .where(eq(tickets.id, ticketId))
      .run();
    const job = {
      id: id(),
      projectId: ticket.projectId,
      jobType: 'TICKET',
      targetId: ticketId,
      executionMode: 'WORKSPACE_WRITE' as const,
      activeKey: `TICKET:${ticketId}`,
      ...stamp(),
    };
    db.insert(jobs).values(job).run();
    emit(db, ticket.projectId, 'ticket.updated', { ticketId, status: 'QUEUED', planId });
    emit(db, ticket.projectId, 'queue.updated', { jobId: job.id });
    return db.select().from(jobs).where(eq(jobs.id, job.id)).get()!;
  }
  approve(ticketId: string, planId: string, testScope?: TestScope) {
    const job = this.db.transaction((tx) =>
      this.approveIn(tx, ticketId, planId, 'USER', testScope),
    );
    this.onQueued?.(job.projectId);
    return job;
  }
  requestChanges(ticketId: string, feedback: string, testScope: TestScope = 'TARGETED') {
    if (
      this.db
        .select()
        .from(ticketAcceptances)
        .where(
          and(
            eq(ticketAcceptances.ticketId, ticketId),
            eq(ticketAcceptances.status, 'REGISTERING'),
          ),
        )
        .get()
    )
      throw new DomainError('ACCEPTANCE_BUSY', '正在登记验收并合入主分支，请完成后再提交修改意见');
    const ticket = this.ticket(ticketId);
    if (
      this.db.select().from(projects).where(eq(projects.id, ticket.projectId)).get()
        ?.acceptingBatchId
    )
      throw new DomainError('ACCEPTANCE_BUSY', '正在登记集成验收，请稍后再提交修改意见');
    assertTicketTransition(ticket.status, 'CHANGES_REQUESTED');
    const active = this.db
      .select()
      .from(jobs)
      .where(eq(jobs.activeKey, `TICKET:${ticketId}`))
      .get();
    if (active && active.status !== 'PENDING')
      throw new DomainError('JOB_ACTIVE', '请先中断或取消正在执行的任务');
    this.db.transaction((tx) => {
      if (active)
        tx.update(jobs)
          .set({ status: 'CANCELLED', activeKey: null, updatedAt: Date.now() })
          .where(eq(jobs.id, active.id))
          .run();
      if (ticket.currentPlanId)
        tx.update(plans)
          .set({ status: 'REJECTED', updatedAt: Date.now() })
          .where(eq(plans.id, ticket.currentPlanId))
          .run();
      tx.update(tickets)
        .set({ status: 'CHANGES_REQUESTED', testScope, updatedAt: Date.now() })
        .where(eq(tickets.id, ticketId))
        .run();
      emit(tx, ticket.projectId, 'ticket.changes_requested', {
        ticketId,
        feedback,
        testScope,
        ...(ticket.status === 'REVIEW' && ticket.currentResultId
          ? {
              reviewResultId: ticket.currentResultId,
              reviewPlanId: ticket.currentPlanId,
              reviewTestScope: ticket.testScope,
            }
          : {}),
      });
    });
    this.onTicketCreated?.(ticketId);
    return this.ticket(ticketId);
  }
  withdrawChanges(ticketId: string, feedbackId: string) {
    return this.db.transaction(
      (tx) => {
        const tasks = new Tasks(tx);
        const ticket = tasks.ticket(ticketId);
        const feedback = requireValue(
          tx
            .select()
            .from(events)
            .where(
              and(
                eq(events.id, feedbackId),
                eq(events.projectId, ticket.projectId),
                sql`json_extract(${events.payload}, '$.ticketId') = ${ticketId}`,
              ),
            )
            .get(),
          '修改意见',
        );
        if (feedback.type === 'ticket.changes_withdrawn') {
          if (
            ticket.status === 'REVIEW' &&
            feedback.payload.withdrawnResultId === ticket.currentResultId
          )
            return ticket;
          throw new DomainError('REVISION_CHANGED', '修改意见已撤销，请刷新查看当前成果');
        }

        const result =
          ticket.currentResultId &&
          tx
            .select()
            .from(ticketResults)
            .where(
              and(
                eq(ticketResults.id, ticket.currentResultId),
                eq(ticketResults.ticketId, ticketId),
              ),
            )
            .get();
        if (
          !result ||
          ticket.purpose !== 'DEVELOPMENT' ||
          ![
            'CHANGES_REQUESTED',
            'ANALYZING',
            'AWAITING_APPROVAL',
            'PLAN_READY',
            'APPROVED',
            'QUEUED',
            'PAUSED',
            'FAILED',
            'BLOCKED',
            'IN_PROGRESS',
          ].includes(ticket.status)
        )
          throw new DomainError('REVISION_UNAVAILABLE', '当前没有可撤销的返修或可恢复的验收成果');

        const revision = tx
          .select()
          .from(events)
          .where(
            and(
              eq(events.projectId, ticket.projectId),
              eq(events.type, 'ticket.changes_requested'),
              sql`json_extract(${events.payload}, '$.ticketId') = ${ticketId}`,
              sql`${events.createdAt} >= ${result.createdAt}`,
            ),
          )
          .orderBy(desc(events.createdAt), desc(sql`${events}.rowid`))
          .all();
        if (
          revision[0]?.id !== feedbackId ||
          revision.some(
            ({ payload }) => payload.reviewResultId && payload.reviewResultId !== result.id,
          )
        )
          throw new DomainError('REVISION_CHANGED', '修改意见或固定成果已变化，请刷新后重试');

        const feedbackStart = revision.at(-1)!.createdAt;
        const revisionJobs = tx
          .select()
          .from(jobs)
          .where(
            and(
              eq(jobs.jobType, 'TICKET'),
              eq(jobs.targetId, ticketId),
              sql`${jobs.createdAt} >= ${feedbackStart}`,
              inArray(jobs.status, [
                'PENDING',
                'CLAIMED',
                'RUNNING',
                'PAUSED',
                'BLOCKED',
                'FAILED',
                'INTERRUPTING',
              ]),
            ),
          )
          .all();
        const active = tx
          .select()
          .from(jobs)
          .where(eq(jobs.activeKey, `TICKET:${ticketId}`))
          .get();
        if (
          (active && !revisionJobs.some((job) => job.id === active.id)) ||
          revisionJobs.some(
            (job) =>
              !['PENDING', 'PAUSED', 'FAILED'].includes(job.status) ||
              tx.select().from(projectClaims).where(eq(projectClaims.jobId, job.id)).get() ||
              tx.select().from(locks).where(eq(locks.holderJobId, job.id)).get(),
          )
        )
          throw new DomainError('JOB_ACTIVE', '请先暂停返修，确认停止后再撤销');
        if (
          tx
            .select()
            .from(runs)
            .where(
              and(
                eq(runs.ticketId, ticketId),
                inArray(runs.status, [
                  'STARTING',
                  'RUNNING',
                  'WAITING_USER',
                  'DEPLOYING',
                  'INTERRUPTING',
                ]),
              ),
            )
            .get()
        )
          throw new DomainError('REVISION_RUNNING', '请等待方案分析结束或暂停正在执行的返修');
        if (
          tx
            .select()
            .from(ticketAcceptances)
            .where(
              and(
                eq(ticketAcceptances.ticketId, ticketId),
                inArray(ticketAcceptances.status, ['PENDING', 'REGISTERING']),
              ),
            )
            .get()
        )
          throw new DomainError('ACCEPTANCE_BUSY', '正在处理验收确认，请稍后重试');

        const baseline = revision.find(
          ({ payload }) => payload.reviewResultId === result.id,
        )?.payload;
        const producer = tx.select().from(runs).where(eq(runs.id, result.runId)).get();
        const baselinePlanId =
          typeof baseline?.reviewPlanId === 'string' ? baseline.reviewPlanId : producer?.planId;
        const plan =
          (baselinePlanId &&
            tx
              .select()
              .from(plans)
              .where(and(eq(plans.id, baselinePlanId), eq(plans.ticketId, ticketId)))
              .get()) ||
          tx
            .select({ id: plans.id })
            .from(plans)
            .innerJoin(approvals, eq(approvals.planId, plans.id))
            .where(
              and(eq(plans.ticketId, ticketId), sql`${plans.createdAt} <= ${result.createdAt}`),
            )
            .orderBy(desc(plans.version))
            .get();
        if (!plan) throw new DomainError('REVISION_BASELINE_MISSING', '找不到上一次交付对应的方案');
        const savedScope =
          baseline?.reviewTestScope ??
          (producer?.resumeContext?.testPolicy as { scope?: unknown } | undefined)?.scope;
        const testScope = z.enum(testScopes).safeParse(savedScope);

        // The normal cancellation events and task state changes remain in the same transaction.
        for (const job of revisionJobs) tasks.cancelPending(job.id);
        const now = Date.now();
        if (ticket.currentPlanId && ticket.currentPlanId !== plan.id)
          tx.update(plans)
            .set({ status: 'REJECTED', updatedAt: now })
            .where(eq(plans.id, ticket.currentPlanId))
            .run();
        tx.update(plans)
          .set({ status: 'APPROVED', updatedAt: now })
          .where(eq(plans.id, plan.id))
          .run();
        tx.update(events)
          .set({
            type: 'ticket.changes_withdrawn',
            updatedAt: now,
            payload: sql`json_set(${events.payload}, '$.withdrawnResultId', ${result.id})`,
          })
          .where(
            inArray(
              events.id,
              revision.map(({ id }) => id),
            ),
          )
          .run();
        tx.update(tickets)
          .set({
            status: 'REVIEW',
            currentPlanId: plan.id,
            pendingQuestion: null,
            testScope: testScope.success ? testScope.data : ticket.testScope,
            updatedAt: now,
          })
          .where(eq(tickets.id, ticketId))
          .run();
        emit(tx, ticket.projectId, 'ticket.revision_withdrawn', {
          ticketId,
          feedbackId,
          resultId: result.id,
          planId: plan.id,
          cancelledJobIds: revisionJobs.map(({ id }) => id),
        });
        emit(tx, ticket.projectId, 'ticket.updated', {
          ticketId,
          status: 'REVIEW',
          planId: plan.id,
        });
        return tasks.ticket(ticketId);
      },
      { behavior: 'immediate' },
    );
  }
  createAction(projectId: string, input: unknown) {
    const parsed = actionInput.parse(input);
    const testScope =
      parsed.testScope ??
      (parsed.executionMode === 'READ_ONLY' || parsed.type === 'COMMAND' ? 'MINIMAL' : 'TARGETED');
    if (parsed.executionMode === 'READ_ONLY' && testScope !== 'MINIMAL')
      throw new DomainError(
        'INVALID_TEST_SCOPE',
        '只读调查不运行回归测试；请使用写入模式执行验证',
        400,
      );
    const conv = this.conversation(projectId, parsed.conversationId);
    let workspace = parsed.workspaceId
      ? this.db.select().from(workspaces).where(eq(workspaces.id, parsed.workspaceId)).get()
      : this.db
          .select()
          .from(workspaces)
          .where(and(eq(workspaces.projectId, projectId), eq(workspaces.kind, 'PRIMARY')))
          .get();
    if (!workspace || workspace.projectId !== projectId)
      throw new DomainError('INVALID_WORKSPACE', '目标工作区不属于当前项目', 400);
    if (workspace.resourceStatus !== 'ACTIVE')
      throw new DomainError('WORKSPACE_CLEANED', '目标工作区已回收或正在回收，请选择可用工作区');
    if (parsed.type === 'INVESTIGATION' && parsed.executionMode !== 'READ_ONLY')
      throw new DomainError('INVALID_MODE', '调查 Action 必须使用 READ_ONLY', 400);
    if (parsed.deployAfterTicketId) {
      const target = this.ticket(parsed.deployAfterTicketId);
      if (target.projectId !== projectId || target.status === 'CANCELLED')
        throw new DomainError('INVALID_DEPLOYMENT_TARGET', '部署目标 Ticket 不可用', 400);
      if (parsed.type !== 'MAINTENANCE' || parsed.executionMode === 'READ_ONLY')
        throw new DomainError('INVALID_MODE', '部署配置维护需要 MAINTENANCE 写入 Action', 400);
      const source = target.currentResultId
        ? this.db
            .select()
            .from(workspaces)
            .where(
              eq(
                workspaces.id,
                new Dependencies(this.db).result(target.currentResultId).workspaceId,
              ),
            )
            .get()
        : this.db
            .select()
            .from(workspaces)
            .where(eq(workspaces.ticketId, target.id))
            .orderBy(desc(workspaces.createdAt))
            .get();
      if (!source || source.resourceStatus !== 'ACTIVE')
        throw new DomainError(
          'WORKSPACE_CLEANED',
          '部署配置修复需要可用的 Ticket 工作区，请先恢复固定成果工作区',
        );
      if (
        parsed.executionMode !== 'WORKSPACE_WRITE' ||
        (parsed.workspaceId && parsed.workspaceId !== source.id)
      )
        throw new DomainError(
          'INVALID_WORKSPACE',
          '部署配置修复必须在目标 Ticket 工作区执行，不能修改主仓库或其他工作区',
          400,
        );
      workspace = source;
    }
    const action = {
      id: id(),
      projectId,
      description: parsed.description,
      type: parsed.type,
      executionMode: parsed.executionMode,
      testScope,
      workspaceId: parsed.executionMode === 'ISOLATED_WRITE' ? null : workspace.id,
      requestedByConversationId: conv,
      deploymentTicketId: parsed.deployAfterTicketId ?? null,
      ...stamp(),
    };
    this.db.transaction((tx) => {
      tx.insert(actions).values(action).run();
      const job = {
        id: id(),
        projectId,
        jobType: 'ACTION',
        targetId: action.id,
        executionMode: parsed.executionMode,
        workspaceId: action.workspaceId,
        priority: parsed.priority,
        interruptible: parsed.interruptible,
        activeKey: `ACTION:${action.id}`,
        ...stamp(),
      };
      tx.insert(jobs).values(job).run();
      emit(tx, projectId, 'action.created', {
        actionId: action.id,
        interruptCurrent: parsed.interruptCurrent,
      });
      emit(tx, projectId, 'queue.updated', { jobId: job.id });
    });
    this.onQueued?.(projectId);
    return this.action(action.id);
  }
  createDeploymentAction(
    projectId: string,
    ticketId: string,
    conversationId?: string,
    artifactId?: string,
  ) {
    const ticket = this.ticket(ticketId);
    if (ticket.projectId !== projectId)
      throw new DomainError('NOT_FOUND', 'Ticket 不属于当前项目', 404);
    if (ticket.status === 'CANCELLED')
      throw new DomainError('TICKET_CANCELLED', '已取消的 Ticket 不能部署');
    const existing = this.db
      .select()
      .from(actions)
      .where(
        and(
          eq(actions.projectId, projectId),
          eq(actions.deploymentTicketId, ticketId),
          inArray(actions.status, [
            'PENDING',
            'CLAIMED',
            'RUNNING',
            'INTERRUPTING',
            'BLOCKED',
            'PAUSED',
          ]),
        ),
      )
      .get();
    if (existing) {
      if (existing.deploymentArtifactId === (artifactId ?? null)) return existing;
      throw new DomainError('DEPLOYMENT_BUSY', '该 Ticket 正在部署其他版本，请等待完成');
    }
    let artifactWorkspaceId: string | undefined;
    let artifactExecution = false;
    if (artifactId) {
      const artifact = requireValue(
        this.db.select().from(deployments).where(eq(deployments.id, artifactId)).get(),
        '历史部署',
      );
      if (
        artifact.projectId !== projectId ||
        artifact.ticketId !== ticketId ||
        artifact.status !== 'READY' ||
        artifact.artifactStatus !== 'ACTIVE'
      )
        throw new DomainError('INVALID_ARTIFACT', '只能发布当前 Ticket 已验证通过的历史产物');
      artifactWorkspaceId = artifact.workspaceId;
      artifactExecution =
        (artifact.executionContract?.artifactExecution ?? artifact.config?.artifactExecution) ===
        true;
    }
    const workspace = requireValue(
      this.db
        .select()
        .from(workspaces)
        .where(
          artifactExecution
            ? and(eq(workspaces.projectId, projectId), eq(workspaces.kind, 'PRIMARY'))
            : artifactWorkspaceId
              ? eq(workspaces.id, artifactWorkspaceId)
              : eq(workspaces.ticketId, ticketId),
        )
        .orderBy(desc(workspaces.createdAt))
        .get(),
      'Ticket 工作区',
    );
    if (workspace.resourceStatus !== 'ACTIVE')
      throw new DomainError(
        'WORKSPACE_CLEANED',
        '工作区已回收，无法直接重新部署；固定 Git 成果与历史记录保留',
      );
    const completed = this.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.jobType, 'TICKET'), eq(jobs.targetId, ticketId)))
      .all();
    const developed = this.db
      .select()
      .from(runs)
      .where(and(eq(runs.ticketId, ticketId), eq(runs.role, 'DEVELOPER')))
      .orderBy(desc(runs.createdAt))
      .all()
      .find((r) => completed.some((j) => j.id === r.jobId));
    if (
      !artifactId &&
      (!developed ||
        (developed.report?.outcome !== 'COMPLETED' &&
          developed.resumeContext?.developmentComplete !== true))
    )
      throw new DomainError('DEVELOPMENT_NOT_COMPLETE', '当前 Ticket 尚无完成的开发产物');
    return this.db.transaction((tx) => {
      const manager = new Tasks(tx);
      const action = manager.createAction(projectId, {
        description: `本地部署 Ticket T-${ticketId.slice(0, 8).toUpperCase()} 的${artifactId ? '历史产物' : '已有工作区产物'}，不重复开发`,
        type: 'MAINTENANCE',
        executionMode: 'WORKSPACE_WRITE',
        workspaceId: workspace.id,
        conversationId,
      });
      tx.update(actions)
        .set({
          deploymentTicketId: ticketId,
          deploymentOnly: true,
          testScope: null,
          deploymentArtifactId: artifactId ?? null,
        })
        .where(eq(actions.id, action.id))
        .run();
      queueMicrotask(() => this.onQueued?.(projectId));
      return manager.action(action.id);
    });
  }
  // A stale question must never cancel a later turn or another Action.
  interactionForJob(jobId: string) {
    const job = this.job(jobId);
    if (job.jobType !== 'ACTION') return;
    const action = this.action(job.targetId);
    if (action.projectId !== job.projectId || !action.interactionTicketId) return;
    const ticket = this.ticket(action.interactionTicketId);
    const question = ticket.pendingQuestion;
    if (
      ticket.projectId !== job.projectId ||
      ticket.purpose !== 'INTERACTION' ||
      ticket.sourceActionId !== action.id ||
      !question ||
      question.resolved ||
      !['BLOCKED', 'CANCELLED'].includes(ticket.status)
    )
      return;
    const run = this.db
      .select()
      .from(runs)
      .where(eq(runs.jobId, job.id))
      .orderBy(desc(runs.createdAt), desc(sql`${runs}.rowid`))
      .get();
    if (run?.id !== question.runId || run.projectId !== job.projectId) return;
    return { ticket, run };
  }
  closeInteraction(jobId: string) {
    const pair = this.interactionForJob(jobId);
    if (!pair) return;
    const { ticket } = pair;
    this.db
      .update(tickets)
      .set({ status: 'CANCELLED', pendingQuestion: null, updatedAt: Date.now() })
      .where(eq(tickets.id, ticket.id))
      .run();
    emit(this.db, ticket.projectId, 'ticket.updated', {
      ticketId: ticket.id,
      jobId,
      status: 'CANCELLED',
    });
  }
  private releaseStoppedInteraction(jobId: string) {
    const job = this.job(jobId);
    const pair = this.interactionForJob(jobId);
    if (
      !pair ||
      job.activeKey !== `ACTION:${job.targetId}` ||
      this.action(job.targetId).status !== 'BLOCKED'
    )
      throw new DomainError('JOB_ACTIVE', '无法确认当前提问与受阻任务的关联');
    const { run } = pair;
    const recovery = run.resumeContext?.runtimeRecovery as
      { confirmedStopped?: boolean } | undefined;
    const stopped = recovery
      ? recovery.confirmedStopped === true
      : run.report?.outcome === 'BLOCKED' && !!run.resumeContext?.snapshot;
    const claim = this.db.select().from(projectClaims).where(eq(projectClaims.jobId, jobId)).get();
    const held = this.db.select().from(locks).where(eq(locks.holderJobId, jobId)).all();
    if (
      !stopped ||
      run.status !== 'BLOCKED' ||
      !run.finishedAt ||
      (claim && claim.runId !== run.id) ||
      held.some((lock) => lock.holderRunId !== run.id)
    )
      throw new DomainError('STILL_ACTIVE', '尚未确认提问所属执行已停止，保留任务和工作区');
    if (claim || held.length) {
      this.db.delete(locks).where(eq(locks.holderJobId, jobId)).run();
      this.db.delete(projectClaims).where(eq(projectClaims.jobId, jobId)).run();
      emit(this.db, job.projectId, 'workspace.unlocked', { jobId });
    }
  }
  cancelPending(jobId: string) {
    const job = this.job(jobId);
    if (['COMPLETED', 'CANCELLED'].includes(job.status)) return job;
    this.db.transaction((tx) => {
      const tasks = new Tasks(tx);
      if (job.status === 'BLOCKED') tasks.releaseStoppedInteraction(jobId);
      else if (!['PENDING', 'PAUSED', 'FAILED'].includes(job.status))
        throw new DomainError('JOB_ACTIVE', '执行任务需先确认停止');
      tx.update(jobs)
        .set({
          status: 'CANCELLED',
          activeKey: null,
          ...(job.status === 'BLOCKED' ? { error: null } : {}),
          updatedAt: Date.now(),
        })
        .where(eq(jobs.id, jobId))
        .run();
      const latest = tx
        .select()
        .from(jobs)
        .where(and(eq(jobs.jobType, job.jobType), eq(jobs.targetId, job.targetId)))
        .orderBy(desc(jobs.createdAt))
        .get();
      const otherActive = tx
        .select()
        .from(jobs)
        .where(eq(jobs.activeKey, `${job.jobType}:${job.targetId}`))
        .get();
      const updatesTarget = latest?.id === job.id && (!otherActive || otherActive.id === job.id);
      if (updatesTarget && job.jobType === 'TICKET')
        tx.update(tickets)
          .set({ status: 'CANCELLED', updatedAt: Date.now() })
          .where(eq(tickets.id, job.targetId))
          .run();
      else if (updatesTarget)
        tx.update(actions)
          .set({ status: 'CANCELLED', updatedAt: Date.now() })
          .where(eq(actions.id, job.targetId))
          .run();
      if (updatesTarget && job.jobType === 'ACTION') tasks.closeInteraction(jobId);
      emit(tx, job.projectId, 'job.cancelled', {
        jobId,
        targetId: job.targetId,
        previousStatus: job.status,
      });
      emit(tx, job.projectId, 'queue.updated', { jobId });
    });
    return this.job(jobId);
  }
}
