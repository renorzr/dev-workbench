import { createHash } from 'node:crypto';
import { registerStudio } from './modules/studio-routes.js';
import { registerRepository } from './modules/repository.js';
import { attachmentBodyLimit, attachmentStream, attachmentUpload } from './modules/attachments.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { eq, and, desc, inArray, sql } from 'drizzle-orm';
import * as t from '@workbench/database';
import {
  developerSettings,
  messageInput,
  runtimeConfigInput,
  preparationInput,
  testScopes,
} from '@workbench/shared';
import { id, stamp, emit, DomainError, requireValue } from '@workbench/core';
import {
  gitSnapshot,
  git,
  workspaceDiff,
  freezeWorkingCopy,
  snapshotHash,
} from './infrastructure/git.js';
import { Preparations } from './modules/preparations.js';
import { ActionValidation } from './modules/action-validation.js';
import { deploymentReview } from './modules/deployment-review.js';
import type { Workbench } from './workbench.js';
import { ticketDiscussion, addTicketComment } from './modules/discussion.js';
import { Dependencies } from './modules/dependencies.js';
import { ticketRuns, ticketTimeline, executionLogPage } from './modules/history.js';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
const param = (request: FastifyRequest, key: string) =>
  z
    .string()
    .min(1)
    .parse((request.params as Record<string, unknown>)[key]);
export function registerRoutes(app: FastifyInstance, w: Workbench) {
  const db = w.db;
  registerRepository(app, w);
  registerStudio(app, w);
  app.post(
    '/api/projects/:projectId/attachments',
    { bodyLimit: attachmentBodyLimit },
    async (request, reply) => {
      const project = w.projects.get(param(request, 'projectId'));
      const { name, data } = attachmentUpload.parse(request.body);
      return reply
        .code(201)
        .send(await w.attachments.save(project.id, name, Buffer.from(data, 'base64')));
    },
  );
  app.get(
    '/api/projects/:projectId/attachments/:attachmentId/:filename',
    async (request, reply) => {
      const project = w.projects.get(param(request, 'projectId'));
      const file = await w.attachments.get(project.id, param(request, 'attachmentId'));
      const download = (request.query as { download?: string }).download === '1';
      const inline = !download && file.type !== 'application/octet-stream';
      reply.header(
        'Content-Disposition',
        `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))}`,
      );
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Content-Security-Policy', "sandbox; default-src 'none'");
      reply.header('Cache-Control', 'private, no-cache');
      reply.header('Accept-Ranges', 'bytes');
      reply.type(inline ? file.type : 'application/octet-stream');
      const range = request.headers.range;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        const start = match?.[1]
          ? Number(match[1])
          : Math.max(0, file.size - Number(match?.[2] ?? 0));
        const end = Math.min(
          file.size - 1,
          match?.[1] && match[2] ? Number(match[2]) : file.size - 1,
        );
        if (!match || start > end || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
          return reply.code(416).header('Content-Range', `bytes */${file.size}`).send();
        }
        return reply
          .code(206)
          .header('Content-Range', `bytes ${start}-${end}/${file.size}`)
          .header('Content-Length', end - start + 1)
          .send(await attachmentStream(file.path, start, end));
      }
      return reply.header('Content-Length', file.size).send(await attachmentStream(file.path));
    },
  );
  app.get('/api/projects', async () =>
    w.projects.list().map((project) => {
      const config = w.runtimes.config(project.id),
        queue = db
          .select()
          .from(t.jobs)
          .where(eq(t.jobs.projectId, project.id))
          .orderBy(desc(t.jobs.updatedAt))
          .all();
      const current = queue.find((j) => ['CLAIMED', 'RUNNING', 'INTERRUPTING'].includes(j.status));
      const target = current
        ? current.jobType === 'TICKET'
          ? w.tasks.ticket(current.targetId).title
          : w.tasks.action(current.targetId).description
        : null;
      return {
        ...project,
        overview: {
          runtimeStatus: config.runtimeStatus,
          queueCount: queue.filter((j) => j.status === 'PENDING').length,
          currentTask: target,
          recentResult:
            queue.find((j) => ['COMPLETED', 'FAILED', 'BLOCKED'].includes(j.status))?.status ??
            null,
        },
      };
    }),
  );
  app.post('/api/projects', async (request) => w.projects.create(request.body));
  app.get('/api/projects/:id', async (request) => w.projects.get(param(request, 'id')));
  app.get('/api/projects/:id/runs', async (request) => {
    const project = w.projects.get(param(request, 'id'));
    const { offset, size } = z
      .object({
        offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
        size: z.coerce.number().int().min(1).max(50).default(10),
      })
      .parse(request.query);
    return w.projectRuns(project.id, true, offset, size);
  });
  app.get('/api/projects/:id/snapshot', async (request, reply) => {
    const projectId = param(request, 'id');
    if ((request.query as { view?: string }).view !== 'tickets') return w.snapshot(projectId, true);
    // Ticket tabs fetch their own history. Revalidate unchanged project data without resending it.
    const body = JSON.stringify(w.snapshot(projectId, true, true));
    const tag = 'W/"' + createHash('sha256').update(body).digest('base64url') + '"';
    reply.header('Cache-Control', 'private, no-cache').header('ETag', tag);
    if (request.headers['if-none-match'] === tag) return reply.code(304).send();
    return reply.type('application/json').send(body);
  });
  app.patch('/api/projects/:id', async (request) => {
    const project = w.projects.get(param(request, 'id'));
    const input = z
      .object({
        name: z.string().trim().min(1).max(100).optional(),
        description: z.string().max(4000).optional(),
        status: z.enum(['ACTIVE', 'PAUSED', 'ARCHIVED']).optional(),
        developerMode: developerSettings.shape.developerMode.removeDefault().optional(),
        developerImage: developerSettings.shape.developerImage.removeDefault().optional(),
        parallelTickets: developerSettings.shape.parallelTickets.removeDefault().optional(),
        reviewBatchSize: z.number().int().min(0).max(100).optional(),
        deploymentMode: z.enum(['AUTO', 'NONE']).optional(),
        deploymentConfigPath: z.string().min(1).optional(),
        autoCleanupEnabled: z.boolean().optional(),
      })
      .parse(request.body);
    if (
      input.status &&
      input.status !== 'ACTIVE' &&
      (db.select().from(t.projectClaims).where(eq(t.projectClaims.projectId, project.id)).get() ||
        w.acceptances.registering(project.id) ||
        w.cleanup.busy(project.id))
    )
      throw new DomainError('PROJECT_BUSY', '请先中断当前任务');
    const environmentChanged = developerSettings
      .keyof()
      .options.some((key) => input[key] !== undefined && input[key] !== project[key]);
    const deploymentChanged =
      project.developerMode === 'DOCKER' &&
      ((input.reviewBatchSize !== undefined && input.reviewBatchSize !== project.reviewBatchSize) ||
        (input.deploymentMode !== undefined && input.deploymentMode !== project.deploymentMode));
    // Cleanup reserves the scheduler, but never uses the developer environment.
    // Only change the environment between writers: stopJob reads the active mode.
    if (environmentChanged || deploymentChanged) {
      if (db.select().from(t.projectClaims).where(eq(t.projectClaims.projectId, project.id)).get())
        throw new DomainError(
          'PROJECT_BUSY',
          '请在执行队列中暂停写入任务，或等任务完成后再修改设置',
        );
      if (w.acceptances.registering(project.id))
        throw new DomainError('PROJECT_BUSY', '项目正在验收或合入，请完成后再修改设置');
      if (deploymentChanged && w.cleanup.busy(project.id))
        throw new DomainError('PROJECT_BUSY', '正在回收资源，请稍后修改部署设置');
    }
    if (w.cleanup.busy(project.id) && input.autoCleanupEnabled !== undefined)
      throw new DomainError('PROJECT_BUSY', '正在回收资源，请稍后修改保留策略');
    db.transaction((tx) => {
      tx.update(t.projects)
        .set({ ...input, updatedAt: Date.now() })
        .where(eq(t.projects.id, project.id))
        .run();
      emit(tx, project.id, 'project.updated', { projectId: project.id });
    });
    return w.projects.get(project.id);
  });
  app.delete('/api/projects/:id', async (request) => {
    const project = w.projects.get(param(request, 'id'));
    const active = db
      .select()
      .from(t.runs)
      .where(
        and(
          eq(t.runs.projectId, project.id),
          inArray(t.runs.status, ['STARTING', 'RUNNING', 'WAITING_USER']),
        ),
      )
      .get();
    if (
      active ||
      db.select().from(t.projectClaims).where(eq(t.projectClaims.projectId, project.id)).get() ||
      w.acceptances.registering(project.id) ||
      w.cleanup.busy(project.id)
    )
      throw new DomainError('PROJECT_BUSY', '请先停止当前执行');
    db.update(t.projects)
      .set({ status: 'ARCHIVED', updatedAt: Date.now() })
      .where(eq(t.projects.id, project.id))
      .run();
    await w.runtimes.stop(project.id);
    emit(db, project.id, 'project.updated', { status: 'ARCHIVED' });
    return { archived: true };
  });
  app.get('/api/projects/:projectId/conversations', async (request) => {
    const p = w.projects.get(param(request, 'projectId'));
    return db
      .select()
      .from(t.conversations)
      .where(eq(t.conversations.projectId, p.id))
      .orderBy(desc(t.conversations.updatedAt))
      .all();
  });
  app.post('/api/projects/:projectId/conversations', async (request) => {
    const p = w.projects.get(param(request, 'projectId')),
      body = z
        .object({ title: z.string().trim().min(1).max(100).default('新的对话') })
        .parse(request.body ?? {});
    const c = { id: id(), projectId: p.id, title: body.title, ...stamp() };
    db.insert(t.conversations).values(c).run();
    emit(db, p.id, 'conversation.updated', { conversationId: c.id });
    return c;
  });
  app.get('/api/conversations/:id', async (request) =>
    requireValue(
      db
        .select()
        .from(t.conversations)
        .where(eq(t.conversations.id, param(request, 'id')))
        .get(),
      '对话',
    ),
  );
  app.get('/api/conversations/:id/messages', async (request) => {
    const c = requireValue(
      db
        .select()
        .from(t.conversations)
        .where(eq(t.conversations.id, param(request, 'id')))
        .get(),
      '对话',
    );
    const { limit, before } = z
      .object({
        limit: z.coerce.number().int().min(1).max(100).optional(),
        before: z.string().min(1).optional(),
      })
      .parse(request.query);
    const conversation = eq(t.messages.conversationId, c.id);
    // Older API clients expect the entire array. Paged clients use an exclusive
    // cursor, with SQLite insertion order breaking ties within a millisecond.
    if (!limit && !before)
      return db
        .select()
        .from(t.messages)
        .where(conversation)
        .orderBy(t.messages.createdAt, sql`rowid`)
        .all();
    const size = limit ?? 30;
    const cursor = before
      ? requireValue(
          db
            .select({ time: t.messages.createdAt, row: sql<number>`rowid` })
            .from(t.messages)
            .where(and(conversation, eq(t.messages.id, before)))
            .get(),
          '消息',
        )
      : null;
    const rows = db
      .select()
      .from(t.messages)
      .where(
        and(
          conversation,
          cursor
            ? sql`(${t.messages.createdAt}, rowid) < (${cursor.time}, ${cursor.row})`
            : undefined,
        ),
      )
      .orderBy(desc(t.messages.createdAt), sql`rowid desc`)
      .limit(size + 1)
      .all();
    return { messages: rows.slice(0, size).reverse(), hasMore: rows.length > size };
  });
  app.get('/api/conversations/:id/messages/:messageId', async (request) =>
    requireValue(
      db
        .select()
        .from(t.messages)
        .where(
          and(
            eq(t.messages.conversationId, param(request, 'id')),
            eq(t.messages.id, param(request, 'messageId')),
          ),
        )
        .get(),
      '消息',
    ),
  );
  app.post('/api/conversations/:id/messages', async (request) => {
    const input = messageInput.parse(request.body);
    return w.agents.chat(param(request, 'id'), input.content, input.clientMessageId);
  });
  app.post('/api/conversations/:id/interrupt', async (request) =>
    w.agents.interruptChat(param(request, 'id')),
  );
  app.post('/api/conversations/:id/messages/:messageId/ticket', async (request) => {
    const body = z
      .object({
        draftId: z.string().min(1),
        testScope: z.enum(testScopes).optional(),
        executionAuthorization: z.enum(['REQUIRES_APPROVAL', 'AUTHORIZED']),
      })
      .strict()
      .parse(request.body);
    return w.tasks.createTicketFromDraft(
      param(request, 'id'),
      param(request, 'messageId'),
      body.draftId,
      body.executionAuthorization,
      body.testScope,
    );
  });
  app.post('/api/conversations/:id/messages/:messageId/tickets', async (request) => {
    const body = z
      .object({
        draftId: z.string().min(1),
        testScope: z.enum(testScopes).optional(),
        executionAuthorization: z.enum(['REQUIRES_APPROVAL', 'AUTHORIZED']),
      })
      .strict()
      .parse(request.body);
    return w.tasks.createTicketsFromDraft(
      param(request, 'id'),
      param(request, 'messageId'),
      body.draftId,
      body.executionAuthorization,
      body.testScope,
    );
  });
  app.get('/api/projects/:projectId/tickets', async (request) => {
    const p = w.projects.get(param(request, 'projectId'));
    return db
      .select()
      .from(t.tickets)
      .where(eq(t.tickets.projectId, p.id))
      .orderBy(desc(t.tickets.createdAt))
      .all();
  });
  app.post('/api/projects/:projectId/tickets', async (request) => {
    const p = w.projects.get(param(request, 'projectId'));
    return w.tasks.createTicket(p.id, request.body);
  });
  app.get('/api/tickets/:id', async (request) => w.tasks.ticket(param(request, 'id')));
  app.get('/api/tickets/:id/dependencies', async (request) => {
    w.tasks.ticket(param(request, 'id'));
    return new Dependencies(db).details(param(request, 'id'));
  });
  app.put('/api/tickets/:id/dependencies', async (request) => {
    const body = z
      .object({ dependsOn: z.array(z.string().min(1)).max(50) })
      .strict()
      .parse(request.body);
    return w.tasks.updateDependencies(param(request, 'id'), body.dependsOn);
  });
  app.get('/api/tickets/:id/discussion', async (request) =>
    ticketDiscussion(db, param(request, 'id')),
  );
  app.post('/api/tickets/:id/comments', async (request) => {
    const body = z
      .object({ body: z.string().trim().min(1).max(10000) })
      .strict()
      .parse(request.body);
    return addTicketComment(db, param(request, 'id'), body.body);
  });
  app.get('/api/tickets/:id/acceptance', async (request) =>
    w.acceptances.detail(param(request, 'id')),
  );
  app.get('/api/projects/:id/mainline', async (request) =>
    w.mainline.projectDetail(param(request, 'id')),
  );
  app.get('/api/projects/:id/mainline/workspace-diff', async (request) =>
    w.mainline.workspaceChanges(param(request, 'id')),
  );
  app.post('/api/projects/:id/mainline/prepare-workspace', async (request, reply) => {
    const body = z.object({ hash: z.string().min(1) }).parse(request.body);
    const action = await w.mainline.requestWorkspaceTask(param(request, 'id'), body.hash);
    reply.code(202);
    return action;
  });
  app.post('/api/projects/:id/mainline', async (request, reply) => {
    const body = z
      .object({
        expectedMain: z.string().min(1),
        items: z
          .array(z.object({ ticketId: z.string().min(1), resultId: z.string().min(1) }))
          .min(1)
          .max(100),
      })
      .parse(request.body);
    const result = await w.mainline.requestBackfills(
      param(request, 'id'),
      body.expectedMain,
      body.items,
    );
    reply.code(202);
    return result;
  });
  app.post('/api/tickets/:id/prepare-acceptance', async (request, reply) => {
    const body = preparationInput.parse(request.body);
    const result = await new Preparations(db, w.root, w.tasks).request(param(request, 'id'), body);
    reply.code(202);
    return result;
  });
  app.get('/api/tickets/:id/acceptance/workspace-diff', async (request) => {
    const ticket = w.tasks.ticket(param(request, 'id'));
    const workspace = requireValue(
      db
        .select()
        .from(t.workspaces)
        .where(eq(t.workspaces.ticketId, ticket.id))
        .orderBy(desc(t.workspaces.createdAt))
        .get(),
      '工作区',
    );
    if (workspace.resourceStatus !== 'ACTIVE')
      throw new DomainError('WORKSPACE_CLEANED', '工作区已不可用');
    const snapshot = await gitSnapshot(workspace.path),
      hash = snapshotHash(snapshot);
    const commit = await freezeWorkingCopy(workspace.path, hash);
    const base = ticket.currentResultId
      ? new Dependencies(db).result(ticket.currentResultId).commit
      : snapshot.head;
    return {
      hash,
      resultId: ticket.currentResultId ?? null,
      diff:
        (await git(workspace.path, [
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--stat',
          base,
          commit,
        ])) +
        '\n' +
        (await git(workspace.path, ['diff', '--no-ext-diff', '--no-textconv', base, commit])),
    };
  });
  app.get('/api/projects/:id/resource-cleanup', async (request) =>
    w.cleanup.detail(param(request, 'id')),
  );
  app.post('/api/projects/:id/resource-cleanup', async (request, reply) => {
    reply.code(202);
    return w.cleanup.request(param(request, 'id'));
  });
  app.get('/api/tickets/:id/resources', async (request) => {
    const ticket = w.tasks.ticket(param(request, 'id'));
    return w.cleanup.detail(ticket.projectId, ticket.id);
  });
  app.patch('/api/tickets/:id', async (request, reply) => {
    const ticket = w.tasks.ticket(param(request, 'id')),
      body = z
        .object({
          status: z.literal('DONE').optional(),
          resultId: z.string().min(1).optional(),
          deploymentId: z.string().nullable().optional(),
          executionAuthorization: z.enum(['AUTHORIZED', 'REQUIRES_APPROVAL']).optional(),
        })
        .parse(request.body);
    if (body.status) {
      if (body.executionAuthorization)
        throw new DomainError('INVALID_REQUEST', '验收与开发授权请分别操作', 400);
      const acceptance = await w.acceptances.complete(ticket.id, body.resultId, body.deploymentId);
      reply.code(acceptance.status === 'COMPLETED' ? 200 : 202);
      return { ...w.tasks.ticket(ticket.id), acceptance };
    }
    if (body.executionAuthorization) {
      const active = db
        .select()
        .from(t.jobs)
        .where(eq(t.jobs.activeKey, `TICKET:${ticket.id}`))
        .get();
      db.update(t.tickets)
        .set({ executionAuthorization: body.executionAuthorization, updatedAt: Date.now() })
        .where(eq(t.tickets.id, ticket.id))
        .run();
      if (body.executionAuthorization === 'REQUIRES_APPROVAL' && active) {
        if (['PENDING', 'PAUSED'].includes(active.status)) w.tasks.returnToApproval(ticket.id);
        else await w.scheduler.interrupt(ticket.projectId, active.id);
      }
      if (
        body.executionAuthorization === 'AUTHORIZED' &&
        ticket.currentPlanId &&
        ['AWAITING_APPROVAL', 'PLAN_READY', 'APPROVED'].includes(ticket.status)
      )
        w.tasks.approve(ticket.id, ticket.currentPlanId);
    }
    const updated = w.tasks.ticket(ticket.id);
    emit(db, ticket.projectId, 'ticket.updated', {
      ticketId: ticket.id,
      status: updated.status,
      executionAuthorization: updated.executionAuthorization,
    });
    return updated;
  });
  app.post('/api/tickets/:id/approve', async (request) => {
    const body = z
      .object({ planId: z.string().min(1), testScope: z.enum(testScopes).optional() })
      .parse(request.body);
    return w.tasks.approve(param(request, 'id'), body.planId, body.testScope);
  });
  app.post('/api/tickets/:id/request-changes', async (request) => {
    const body = z
      .object({
        feedback: z.string().trim().min(1).max(10000),
        testScope: z.enum(testScopes).optional(),
      })
      .parse(request.body);
    return w.tasks.requestChanges(param(request, 'id'), body.feedback, body.testScope);
  });
  app.post('/api/tickets/:id/withdraw-changes', async (request) => {
    const body = z
      .object({ feedbackId: z.string().min(1) })
      .strict()
      .parse(request.body);
    return w.tasks.withdrawChanges(param(request, 'id'), body.feedbackId);
  });
  app.post('/api/tickets/:id/analyze', async (request) => {
    const ticket = w.tasks.ticket(param(request, 'id'));
    if (
      !['CREATED', 'BLOCKED', 'FAILED', 'NEEDS_INFO', 'CHANGES_REQUESTED'].includes(
        ticket.status,
      ) ||
      ticket.purpose !== 'DEVELOPMENT'
    )
      throw new DomainError('INVALID_STATE', '当前状态不能重新分析');
    w.agents.analyze(ticket.id);
    return { accepted: true };
  });
  app.post('/api/tickets/:id/respond', async (request) => {
    const body = z
      .object({ questionId: z.string().min(1), answer: z.string().trim().min(1).max(10000) })
      .parse(request.body);
    return w.agents.respond(param(request, 'id'), body.questionId, body.answer);
  });
  for (const operation of ['pause', 'resume'] as const)
    app.post(`/api/tickets/:id/${operation}`, async (request) => {
      const ticket = w.tasks.ticket(param(request, 'id'));
      if (
        ticket.purpose !== 'DEVELOPMENT' ||
        ['DONE', 'CANCELLED', 'REVIEW'].includes(ticket.status)
      )
        throw new DomainError('INVALID_STATE', '当前 Ticket 没有可暂停或继续的开发任务');
      const job = requireValue(
        db
          .select()
          .from(t.jobs)
          .where(and(eq(t.jobs.jobType, 'TICKET'), eq(t.jobs.targetId, ticket.id)))
          .orderBy(desc(t.jobs.createdAt))
          .get(),
        '开发任务',
      );
      if (operation === 'pause') return w.scheduler.pause(ticket.projectId, job.id);
      const body = z
        .object({ confirmChanged: z.boolean().default(false) })
        .parse(request.body ?? {});
      return w.scheduler.resume(ticket.projectId, job.id, body.confirmChanged);
    });
  app.post('/api/tickets/:id/cancel', async (request) => {
    const ticket = w.tasks.ticket(param(request, 'id')),
      active = db
        .select()
        .from(t.jobs)
        .where(eq(t.jobs.activeKey, `TICKET:${ticket.id}`))
        .get();
    if (ticket.status === 'DONE') throw new DomainError('INVALID_STATE', '已完成 Ticket 不能取消');
    if (w.acceptances.registering(ticket.projectId))
      throw new DomainError('PROJECT_BUSY', '正在合入主分支，请等待本次提交完成');
    if (
      ticket.purpose === 'INTERACTION' &&
      ticket.sourceActionId &&
      ticket.pendingQuestion &&
      !ticket.pendingQuestion.resolved
    ) {
      const source = db
        .select()
        .from(t.jobs)
        .where(
          and(
            eq(t.jobs.projectId, ticket.projectId),
            eq(t.jobs.activeKey, `ACTION:${ticket.sourceActionId}`),
          ),
        )
        .get();
      if (source && w.tasks.interactionForJob(source.id)?.ticket.id === ticket.id) {
        await w.scheduler.cancel(ticket.projectId, source.id);
        return w.tasks.ticket(ticket.id);
      }
    }
    const deliveries = db
      .select()
      .from(t.actions)
      .where(eq(t.actions.projectId, ticket.projectId))
      .all()
      .filter(
        (action) =>
          action.deploymentTicketId === ticket.id ||
          action.integrationContext?.ticketId === ticket.id,
      );
    for (const delivery of deliveries) {
      const deliveryJob = db
        .select()
        .from(t.jobs)
        .where(eq(t.jobs.activeKey, `ACTION:${delivery.id}`))
        .get();
      if (deliveryJob) await w.scheduler.cancel(ticket.projectId, deliveryJob.id);
    }
    if (active) return w.scheduler.cancel(ticket.projectId, active.id);
    db.update(t.tickets)
      .set({ status: 'CANCELLED', updatedAt: Date.now() })
      .where(eq(t.tickets.id, ticket.id))
      .run();
    emit(db, ticket.projectId, 'ticket.updated', { ticketId: ticket.id, status: 'CANCELLED' });
    return w.tasks.ticket(ticket.id);
  });
  app.get('/api/tickets/:id/plans', async (request) => {
    const ticket = w.tasks.ticket(param(request, 'id'));
    return db
      .select()
      .from(t.plans)
      .where(eq(t.plans.ticketId, ticket.id))
      .orderBy(desc(t.plans.version))
      .all();
  });
  app.get('/api/tickets/:id/runs', async (request) => ticketRuns(db, param(request, 'id')));
  app.get('/api/tickets/:id/timeline', async (request) => ticketTimeline(db, param(request, 'id')));
  app.get('/api/tickets/:id/diff', async (request) => w.scheduler.diff(param(request, 'id')));
  app.get('/api/tickets/:id/deployments', async (request) => {
    const ticket = w.tasks.ticket(param(request, 'id'));
    return w.deployments.list(ticket.id).map(({ config, snapshot, ...d }) => ({
      ...d,
      verifyEnabled: config?.verify !== false,
      rollbackDisabled: config?.rollback === false,
      progress: w.deployments.fileProgress(d.id),
      jobStatus: w.tasks.job(d.jobId).status,
    }));
  });
  app.post('/api/tickets/:id/deploy', async (request) => {
    const ticket = w.tasks.ticket(param(request, 'id'));
    return w.tasks.createDeploymentAction(ticket.projectId, ticket.id);
  });
  app.post('/api/deployments/:id/activate', async (request) => {
    const d = w.deployments.get(param(request, 'id'));
    return w.tasks.createDeploymentAction(d.projectId, d.ticketId, undefined, d.id);
  });
  app.get('/api/projects/:projectId/deployment-config', async (request) => {
    w.projects.get(param(request, 'projectId'));
    return w.deployments.configuration(param(request, 'projectId'));
  });
  app.get('/api/tickets/:id/deployment-config', async (request) =>
    w.deployments.ticketConfiguration(param(request, 'id')),
  );
  app.get('/api/projects/:projectId/deployment-review', async (request) =>
    deploymentReview(db, param(request, 'projectId')),
  );
  app.post('/api/projects/:id/review-batches', async (request) => {
    const body = z
      .object({
        inputs: z.record(z.string().uuid(), z.string().uuid()),
        testScope: z.enum(testScopes).default('TARGETED'),
      })
      .parse(request.body);
    return w.scheduler.batches.request(param(request, 'id'), body.inputs, body.testScope);
  });
  app.post('/api/projects/:id/review-batches/:actionId/resolve', async (request) => {
    const { commit, validationNotes } = z
      .object({ commit: z.string(), validationNotes: z.string().trim().max(2000).optional() })
      .parse(request.body);
    return w.scheduler.batches.retryResolved(
      param(request, 'id'),
      param(request, 'actionId'),
      commit,
      validationNotes,
    );
  });
  app.post('/api/projects/:id/review-lock', async (request) => {
    const { deploymentId, locked } = z
      .object({ deploymentId: z.string().uuid(), locked: z.boolean() })
      .parse(request.body);
    w.scheduler.batches.lock(param(request, 'id'), deploymentId, locked);
    return { locked };
  });
  app.post('/api/projects/:id/review-acceptance', async (request) => {
    const { deploymentId } = z.object({ deploymentId: z.string().uuid() }).parse(request.body);
    return w.scheduler.batches.accept(param(request, 'id'), deploymentId);
  });
  app.post('/api/tickets/:id/switch-deployment', async (request) => {
    const ticket = w.tasks.ticket(param(request, 'id'));
    const input = z
      .object({
        resultId: z.string().min(1),
        mode: z.enum(['ARTIFACT', 'PREPARE']),
        artifactId: z.string().min(1).nullable(),
        testScope: z.enum(testScopes).default('TARGETED'),
      })
      .strict()
      .parse(request.body);
    if (ticket.status !== 'REVIEW' || ticket.currentResultId !== input.resultId)
      throw new DomainError('RESULT_CHANGED', '待验收成果已变化，请刷新后重试');
    if (w.cleanup.busy(ticket.projectId))
      throw new DomainError('PROJECT_BUSY', '项目正在维护资源，请稍后重试');
    const candidate = deploymentReview(db, ticket.projectId).candidates.find(
      (t) => t.ticketId === ticket.id,
    );
    if (candidate?.mode === 'CURRENT') return { current: true };
    if (!candidate || candidate.mode !== input.mode || candidate.artifactId !== input.artifactId)
      throw new DomainError('DEPLOYMENT_CHANGED', '可用产物已变化，请刷新切换信息后重试');
    if (candidate.pending) {
      const active = w.tasks.action(candidate.pending.actionId);
      if (
        input.mode === 'PREPARE' &&
        active.integrationContext?.resultId === input.resultId &&
        active.testScope !== input.testScope
      )
        throw new DomainError(
          'PREPARATION_SCOPE_CHANGED',
          '已有同步任务的回归范围已锁定，请先完成或取消原任务',
        );
      if (
        input.mode === 'ARTIFACT'
          ? active.deploymentArtifactId === input.artifactId
          : active.integrationContext?.resultId === input.resultId &&
            !active.integrationContext.includeChanges
      )
        return { action: active };
      throw new DomainError('DEPLOYMENT_BUSY', '此 Ticket 已有其他部署或验证任务，请先完成该任务');
    }
    const action =
      input.mode === 'ARTIFACT'
        ? w.tasks.createDeploymentAction(ticket.projectId, ticket.id, undefined, input.artifactId!)
        : await new Preparations(db, w.root, w.tasks).request(ticket.id, {
            resultId: input.resultId,
            includeChanges: false,
            testScope: input.testScope,
          });
    return { action };
  });
  app.get('/api/projects/:projectId/deployments', async (request) => {
    w.projects.get(param(request, 'projectId'));
    return db
      .select()
      .from(t.deployments)
      .where(eq(t.deployments.projectId, param(request, 'projectId')))
      .orderBy(desc(t.deployments.createdAt))
      .all();
  });
  app.get('/api/projects/:projectId/actions', async (request) => {
    const p = w.projects.get(param(request, 'projectId'));
    return db
      .select()
      .from(t.actions)
      .where(eq(t.actions.projectId, p.id))
      .orderBy(desc(t.actions.createdAt))
      .all();
  });
  app.post('/api/projects/:projectId/actions', async (request) => {
    const p = w.projects.get(param(request, 'projectId'));
    return w.tasks.createAction(p.id, request.body);
  });
  app.get('/api/actions/:id', async (request) => w.tasks.action(param(request, 'id')));
  app.get('/api/actions/:id/validation-preview', async (request) =>
    new ActionValidation(db, w.tasks).preview(param(request, 'id')),
  );
  app.post('/api/actions/:id/full-validation', async (request) =>
    new ActionValidation(db, w.tasks).request(param(request, 'id'), request.body),
  );
  app.post('/api/actions/:id/execute', async (request) => {
    const a = w.tasks.action(param(request, 'id'));
    const job = requireValue(
      db
        .select()
        .from(t.jobs)
        .where(and(eq(t.jobs.targetId, a.id), eq(t.jobs.jobType, 'ACTION')))
        .orderBy(desc(t.jobs.createdAt))
        .get(),
    );
    if (['FAILED', 'PAUSED', 'BLOCKED'].includes(job.status))
      return w.scheduler.resume(
        a.projectId,
        job.id,
        z.object({ confirmChanged: z.boolean().default(false) }).parse(request.body ?? {})
          .confirmChanged,
      );
    w.scheduler.pump(a.projectId);
    return job;
  });
  app.post('/api/actions/:id/cancel', async (request) => {
    const a = w.tasks.action(param(request, 'id'));
    const job = requireValue(
      db
        .select()
        .from(t.jobs)
        .where(and(eq(t.jobs.targetId, a.id), eq(t.jobs.jobType, 'ACTION')))
        .orderBy(desc(t.jobs.createdAt))
        .get(),
    );
    return w.scheduler.cancel(a.projectId, job.id);
  });
  app.get('/api/actions/:id/diff', async (request) => {
    const a = w.tasks.action(param(request, 'id')),
      workspace = a.workspaceId
        ? db.select().from(t.workspaces).where(eq(t.workspaces.id, a.workspaceId)).get()
        : null;
    if (workspace && workspace.resourceStatus !== 'ACTIVE') {
      const result = workspace.cleanupResultId
        ? db
            .select()
            .from(t.ticketResults)
            .where(eq(t.ticketResults.id, workspace.cleanupResultId))
            .get()
        : null;
      if (!result) throw new DomainError('RESULT_UNAVAILABLE', '工作区已回收，历史成果暂不可用');
      return {
        workspace,
        diff: await git(w.projects.get(a.projectId).repositoryPath, [
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          workspace.baseCommit,
          result.commit,
          '--',
        ]),
        source: 'FIXED_RESULT',
      };
    }
    return {
      workspace,
      diff: workspace ? await workspaceDiff(workspace.path, workspace.baseCommit) : '',
    };
  });
  app.get(
    '/api/projects/:projectId/queue',
    async (request) => w.snapshot(param(request, 'projectId')).jobs,
  );
  app.get('/api/projects/:projectId/execution', async (request) => {
    const s = w.snapshot(param(request, 'projectId'));
    return {
      jobs: s.jobs.filter((j) =>
        ['CLAIMED', 'RUNNING', 'INTERRUPTING', 'BLOCKED'].includes(j.status),
      ),
      runs: s.runs,
      locks: s.locks,
    };
  });
  app.post('/api/projects/:projectId/jobs/:jobId/finalize', async (request) => {
    const body = z
      .object({ runId: z.string().uuid(), confirmChanged: z.boolean().default(false) })
      .parse(request.body);
    return w.scheduler.resume(
      param(request, 'projectId'),
      param(request, 'jobId'),
      body.confirmChanged,
      false,
      body.runId,
    );
  });
  for (const operation of ['pause', 'interrupt', 'resume', 'cancel'] as const)
    app.post(`/api/projects/:projectId/jobs/:jobId/${operation}`, async (request) => {
      const projectId = param(request, 'projectId'),
        jobId = param(request, 'jobId');
      w.projects.get(projectId);
      if (operation === 'resume')
        return w.scheduler.resume(
          projectId,
          jobId,
          z.object({ confirmChanged: z.boolean().default(false) }).parse(request.body ?? {})
            .confirmChanged,
        );
      return w.scheduler[operation](projectId, jobId);
    });
  app.patch('/api/projects/:projectId/jobs/:jobId', async (request) => {
    const job = w.tasks.job(param(request, 'jobId'), param(request, 'projectId'));
    if (job.status !== 'PENDING') throw new DomainError('NOT_PENDING', '只能调整待执行任务优先级');
    const body = z.object({ priority: z.number().int().min(0).max(100) }).parse(request.body);
    db.update(t.jobs)
      .set({ ...body, updatedAt: Date.now() })
      .where(eq(t.jobs.id, job.id))
      .run();
    emit(db, job.projectId, 'queue.updated', { jobId: job.id });
    return w.tasks.job(job.id);
  });
  app.get('/api/projects/:projectId/jobs/:jobId/runs', async (request) => {
    const job = w.tasks.job(param(request, 'jobId'), param(request, 'projectId'));
    return db
      .select()
      .from(t.runs)
      .where(eq(t.runs.jobId, job.id))
      .orderBy(desc(t.runs.createdAt))
      .all();
  });
  app.get('/api/runs/:id', async (request) =>
    requireValue(
      db
        .select()
        .from(t.runs)
        .where(eq(t.runs.id, param(request, 'id')))
        .get(),
      'Run',
    ),
  );
  app.get('/api/runs/:id/logs', async (request) => {
    const query = z
      .object({
        after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
        before: z
          .union([
            z.literal('latest'),
            z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER),
          ])
          .optional(),
        limit: z.coerce.number().int().min(1).max(500).default(200),
      })
      .refine((q) => q.after === undefined || q.before === undefined)
      .parse(request.query);
    return executionLogPage(
      db,
      param(request, 'id'),
      query.after ?? 0,
      query.limit,
      query.before === 'latest' ? Number.MAX_SAFE_INTEGER : query.before,
    );
  });
  app.get('/api/runs/:id/events', async (request) => {
    const run = requireValue(
      db
        .select()
        .from(t.runs)
        .where(eq(t.runs.id, param(request, 'id')))
        .get(),
      'Run',
    );
    return db
      .select()
      .from(t.executionEvents)
      .where(eq(t.executionEvents.runId, run.id))
      .orderBy(sql`${t.executionEvents}.rowid`)
      .all();
  });
  app.get(
    '/api/projects/:projectId/agents',
    async (request) => w.snapshot(param(request, 'projectId')).agents,
  );
  app.get('/api/projects/:projectId/runtime', async (request) =>
    w.runtimes.config(param(request, 'projectId')),
  );
  app.patch('/api/projects/:projectId/runtime', async (request) => {
    const p = w.projects.get(param(request, 'projectId')),
      body = runtimeConfigInput.parse(request.body);
    db.update(t.runtimeConfigs)
      .set({ ...body, updatedAt: Date.now() })
      .where(eq(t.runtimeConfigs.projectId, p.id))
      .run();
    emit(db, p.id, 'runtime.status', { configUpdated: true });
    return w.runtimes.config(p.id);
  });
  for (const operation of ['start', 'stop', 'restart'] as const)
    app.post(`/api/projects/:projectId/runtime/${operation}`, async (request) => {
      const project = w.projects.get(param(request, 'projectId'));
      if (project.status === 'ARCHIVED')
        throw new DomainError('PROJECT_ARCHIVED', '归档项目请先恢复');
      if (operation === 'stop' || operation === 'restart') {
        const claims = db
          .select()
          .from(t.projectClaims)
          .where(eq(t.projectClaims.projectId, project.id))
          .all();
        if (claims.some((claim) => !w.tasks.job(claim.jobId).interruptible))
          throw new DomainError(
            'NOT_INTERRUPTIBLE',
            '当前任务声明不可安全中断，请等待完成后停止 Runtime',
          );
      }
      if (operation === 'stop' || operation === 'restart') {
        db.update(t.projects)
          .set({ status: 'PAUSED', updatedAt: Date.now() })
          .where(eq(t.projects.id, project.id))
          .run();
        if (project.developerMode === 'DOCKER') await w.scheduler.pauseDevelopers(project.id);
        await w.runtimes.stop(project.id);
      }
      if (operation === 'start' || operation === 'restart') {
        db.update(t.projects)
          .set({ status: 'ACTIVE', updatedAt: Date.now() })
          .where(eq(t.projects.id, project.id))
          .run();
        await w.runtimes.start(project.id);
        w.scheduler.pump(project.id);
      }
      return w.runtimes.config(project.id);
    });
  app.get('/api/projects/:projectId/knowledge', async (request) => {
    const p = w.projects.get(param(request, 'projectId')),
      base = resolve(p.repositoryPath, '.workbench');
    const files: { name: string; content: string }[] = [];
    for (const name of ['project-profile.md', 'architecture.md', 'conventions.md']) {
      try {
        files.push({ name, content: await readFile(resolve(base, name), 'utf8') });
      } catch {}
    }
    const completed = db
      .select()
      .from(t.runs)
      .where(and(eq(t.runs.projectId, p.id), eq(t.runs.status, 'COMPLETED')))
      .orderBy(desc(t.runs.createdAt))
      .limit(20)
      .all();
    return {
      files,
      summaries: completed
        .filter((r) => r.ticketId && r.role === 'DEVELOPER')
        .map((r) => ({ ticketId: r.ticketId, content: String(r.report?.summary ?? r.output) })),
      profile: {
        name: p.name,
        description: p.description,
        repositoryPath: p.repositoryPath,
        defaultBranch: p.defaultBranch,
      },
    };
  });
}
