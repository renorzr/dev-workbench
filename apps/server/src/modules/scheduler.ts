import { eq, and, desc, inArray, sql } from 'drizzle-orm';
import {
  jobs,
  runs,
  locks,
  projectClaims,
  tickets,
  actions,
  plans,
  workspaces,
  projects,
  deployments,
  ticketAcceptances,
  resourceCleanupClaims,
  ticketResults,
  ticketIntegrations,
  type Db,
} from '@workbench/database';
import { type Job, type Run, type Workspace } from '@workbench/shared';
import { id, stamp, emit, DomainError, requireValue } from '@workbench/core';
import { resolve } from 'node:path';
import { realpath } from 'node:fs/promises';
import { appendAttachments, executionReportSchema } from '@workbench/shared';
import { Projects } from './projects.js';
import { Tasks } from './tasks.js';
import { Agents, questionTool } from './agents.js';
import {
  MAX_DIAGNOSTIC_FOLLOWUPS,
  executionInstructions,
  executionFileContext,
  needsDiagnosticFollowup,
  diagnosticPrompt,
  actionTestInstructions,
  ticketTestInstructions,
  validateTicketReport,
  validateActionReport,
  executionOutputSchema,
  executionResumeInstructions,
  type ExecutionReport,
} from './execution-policy.js';
import { Runtimes } from './runtimes.js';
import { RuntimeUnavailableError } from '@workbench/runtime-adapter';
import {
  addWorktree,
  gitSnapshot,
  sameSnapshot,
  workspaceDiff,
  snapshotHash,
} from '../infrastructure/git.js';
import { Deployments, DeploymentFailure, DeploymentInterrupted } from './deployments.js';
import { Dependencies } from './dependencies.js';
import { git } from '../infrastructure/git.js';
import { ticketAnswerContext } from './answers.js';
import type { Acceptances } from './acceptances.js';
import type { ResourceCleanup } from './resource-cleanup.js';
import { BatchReview } from './batch-review.js';
import { Preparations } from './preparations.js';

export class Scheduler {
  private active = new Map<string, Promise<void>>();
  private pumping = new Set<string>();
  private pumps = new Set<Promise<void>>();
  private legacyWarnings = new Map<string, string>();
  private cancelling = new Set<string>();
  private closing = false;
  private recovering = new Set<string>();
  private resuming = new Map<string, Promise<Job>>();
  private pendingRecoveries = new Map<
    string,
    { runId: string; reason: string; stopped: boolean }
  >();
  readonly batches: BatchReview;
  constructor(
    readonly db: Db,
    readonly root: string,
    readonly tasks: Tasks,
    readonly projectManager: Projects,
    readonly agents: Agents,
    readonly runtimes: Runtimes,
    readonly deployments: Deployments,
    readonly acceptances: Acceptances,
    readonly cleanup: ResourceCleanup,
  ) {
    this.batches = new BatchReview(db, root, tasks, acceptances, deployments);
  }
  claim(projectId: string): { job: Job; run: Run } | null {
    return this.db.transaction(
      (tx) => {
        const project = tx.select().from(projects).where(eq(projects.id, projectId)).get();
        if (!project || project.status !== 'ACTIVE') return null;
        if (
          tx
            .select()
            .from(resourceCleanupClaims)
            .where(eq(resourceCleanupClaims.projectId, projectId))
            .get()
        )
          return null;
        const writing = tx
          .select()
          .from(projectClaims)
          .where(eq(projectClaims.projectId, projectId))
          .get();
        const candidates = tx
          .select()
          .from(jobs)
          .where(and(eq(jobs.projectId, projectId), eq(jobs.status, 'PENDING')))
          .orderBy(
            desc(
              sql`exists (select 1 from actions where actions.id = ${jobs.targetId} and actions.review_batch is not null)`,
            ),
            desc(sql`${jobs.priority} + min(20, (unixepoch() * 1000 - ${jobs.createdAt}) / 60000)`),
            jobs.createdAt,
            jobs.id,
          )
          .all();
        const job = candidates.find((j) => {
          if (
            j.executionMode !== 'READ_ONLY' &&
            (writing ||
              this.acceptances.mainline.running(projectId) ||
              tx
                .select()
                .from(ticketAcceptances)
                .where(
                  and(
                    eq(ticketAcceptances.projectId, projectId),
                    eq(ticketAcceptances.status, 'REGISTERING'),
                  ),
                )
                .get())
          )
            return false;
          if (j.jobType !== 'TICKET') return true;
          const ticket = tx.select().from(tickets).where(eq(tickets.id, j.targetId)).get();
          if (
            !ticket ||
            ticket.executionAuthorization !== 'AUTHORIZED' ||
            ticket.status !== 'QUEUED'
          )
            return false;
          const state = new Dependencies(tx).state(ticket.id);
          if (!state.ready) return false;
          const plan = ticket.currentPlanId
            ? tx.select().from(plans).where(eq(plans.id, ticket.currentPlanId)).get()
            : null;
          return (
            !Object.keys(state.inputs).length ||
            JSON.stringify(plan?.dependencyInputs) === JSON.stringify(state.inputs)
          );
        });
        if (!job) return null;
        const ticket =
          job.jobType === 'TICKET'
            ? tx.select().from(tickets).where(eq(tickets.id, job.targetId)).get()
            : null;
        if (
          ticket &&
          (ticket.executionAuthorization !== 'AUTHORIZED' || ticket.status !== 'QUEUED')
        )
          return null;
        const oldRun =
          tx
            .select()
            .from(runs)
            .where(eq(runs.jobId, job.id))
            .orderBy(desc(runs.createdAt))
            .get() ??
          (ticket
            ? tx
                .select()
                .from(runs)
                .where(and(eq(runs.ticketId, ticket.id), eq(runs.role, 'DEVELOPER')))
                .orderBy(desc(runs.createdAt))
                .get()
            : null);
        const run = {
          id: id(),
          projectId,
          jobId: job.id,
          ticketId: ticket?.id ?? null,
          role: 'DEVELOPER' as const,
          workspaceId: job.workspaceId,
          planId: ticket?.currentPlanId ?? null,
          previousRunId: oldRun?.id ?? null,
          threadId:
            (oldRun?.resumeContext?.runtimeRecovery as { state?: string } | undefined)?.state ===
              'RESUMED' || typeof oldRun?.resumeContext?.answerResumeQuestionId === 'string'
              ? oldRun?.threadId
              : null,
          resumeContext: {
            automaticRecoveryAttempts: oldRun?.resumeContext?.automaticRecoveryAttempts ?? 0,
          },
          status: 'STARTING',
          startedAt: Date.now(),
          ...stamp(),
        };
        tx.insert(runs).values(run).run();
        if (job.executionMode !== 'READ_ONLY')
          tx.insert(projectClaims).values({ projectId, jobId: job.id, runId: run.id }).run();
        tx.update(jobs)
          .set({ status: 'CLAIMED', updatedAt: Date.now() })
          .where(and(eq(jobs.id, job.id), eq(jobs.status, 'PENDING')))
          .run();
        if (job.jobType === 'TICKET')
          tx.update(tickets)
            .set({ status: 'IN_PROGRESS', updatedAt: Date.now() })
            .where(eq(tickets.id, job.targetId))
            .run();
        else
          tx.update(actions)
            .set({ status: 'CLAIMED', executionRunId: run.id, updatedAt: Date.now() })
            .where(eq(actions.id, job.targetId))
            .run();
        emit(tx, projectId, 'job.started', { jobId: job.id, runId: run.id });
        return {
          job: tx.select().from(jobs).where(eq(jobs.id, job.id)).get()!,
          run: tx.select().from(runs).where(eq(runs.id, run.id)).get()!,
        };
      },
      { behavior: 'immediate' },
    );
  }
  pump(projectId: string) {
    const promise = this.pumpNow(projectId);
    this.pumps.add(promise);
    void promise.finally(() => this.pumps.delete(promise)).catch(() => {});
    return promise;
  }
  private async pumpNow(projectId: string) {
    if (this.closing || this.pumping.has(projectId)) return;
    this.pumping.add(projectId);
    try {
      // Acceptance is a backend Git operation, independent of the Developer runtime.
      // Its durable REGISTERING row and claim() share the project writer barrier.
      await this.acceptances.process(projectId);
      await this.acceptances.mainline.process(projectId);
      if (!this.runtimes.config(projectId).developerEnabled) {
        await this.cleanup.process(projectId);
        return;
      }
      await this.queueAnsweredQuestions(projectId);
      if (
        !this.db.select().from(projectClaims).where(eq(projectClaims.projectId, projectId)).get()
      ) {
        try {
          await new Dependencies(this.db).captureLegacy(projectId);
          this.legacyWarnings.delete(projectId);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (this.legacyWarnings.get(projectId) !== reason) {
            emit(this.db, projectId, 'ticket.legacy_result_unavailable', { error: reason });
            this.legacyWarnings.set(projectId, reason);
          }
        }
      }
      if (this.closing) return;
      for (const queued of this.db
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.projectId, projectId),
            eq(jobs.status, 'PENDING'),
            eq(jobs.jobType, 'TICKET'),
          ),
        )
        .all()) {
        const ticket = this.tasks.ticket(queued.targetId);
        const state = new Dependencies(this.db).state(ticket.id);
        const plan = ticket.currentPlanId
          ? this.db.select().from(plans).where(eq(plans.id, ticket.currentPlanId)).get()
          : null;
        if (
          state.ready &&
          Object.keys(state.inputs).length &&
          JSON.stringify(plan?.dependencyInputs) !== JSON.stringify(state.inputs)
        ) {
          this.db.transaction((tx) => {
            tx.update(jobs)
              .set({ status: 'CANCELLED', activeKey: null, updatedAt: Date.now() })
              .where(eq(jobs.id, queued.id))
              .run();
            tx.update(tickets)
              .set({ status: 'CHANGES_REQUESTED', updatedAt: Date.now() })
              .where(eq(tickets.id, ticket.id))
              .run();
            emit(tx, projectId, 'ticket.dependency_plan_refresh', {
              ticketId: ticket.id,
              inputs: state.inputs,
            });
          });
          this.tasks.onTicketCreated?.(ticket.id);
        }
      }
      if (
        !this.db.select().from(projectClaims).where(eq(projectClaims.projectId, projectId)).get()
      ) {
        try {
          this.batches.schedule(projectId);
        } catch (error) {
          emit(this.db, projectId, 'queue.error', { error: String(error) });
        }
      }
      for (let count = 0; count < 20; count++) {
        const claim = this.claim(projectId);
        if (!claim) break;
        const promise = this.execute(claim.job, claim.run).finally(() => {
          this.active.delete(claim.job.id);
          if (!this.closing) this.pump(projectId);
        });
        this.active.set(claim.job.id, promise);
        void promise.catch(() => {});
      }
      if (!this.closing) await this.cleanup.process(projectId);
    } catch (error) {
      emit(this.db, projectId, 'queue.error', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.pumping.delete(projectId);
    }
  }
  private async mergeMain(path: string, main: string) {
    try {
      await git(path, ['merge', '--no-overwrite-ignore', '--no-edit', '--no-ff', main], undefined, {
        GIT_AUTHOR_NAME: 'Workbench',
        GIT_AUTHOR_EMAIL: 'workbench@localhost',
        GIT_COMMITTER_NAME: 'Workbench',
        GIT_COMMITTER_EMAIL: 'workbench@localhost',
      });
    } catch (error) {
      if (!(await git(path, ['ls-files', '--unmerged']))) throw error;
    }
  }
  private async prepare(job: Job, run: Run): Promise<Workspace> {
    let workspace = job.workspaceId
      ? this.db.select().from(workspaces).where(eq(workspaces.id, job.workspaceId)).get()
      : null;
    if (!workspace && job.jobType === 'ACTION' && this.tasks.action(job.targetId).reviewBatch)
      workspace = await this.batches.workspace(job.targetId);
    if (
      !workspace &&
      job.jobType === 'ACTION' &&
      this.tasks.action(job.targetId).integrationContext
    )
      workspace = await new Preparations(this.db, this.root, this.tasks).workspace(job.targetId);
    if (!workspace && job.jobType === 'TICKET')
      workspace = this.db
        .select()
        .from(workspaces)
        .where(eq(workspaces.ticketId, job.targetId))
        .orderBy(desc(workspaces.createdAt))
        .get();
    const dependencies = new Dependencies(this.db);
    const inputs = job.jobType === 'TICKET' ? dependencies.state(job.targetId).inputs : {};
    const previous = workspace;
    if (
      workspace &&
      job.jobType === 'TICKET' &&
      !job.workspaceId &&
      JSON.stringify(workspace.dependencyInputs ?? {}) !== JSON.stringify(inputs)
    ) {
      const resultId = this.tasks.ticket(job.targetId).currentResultId;
      if (
        !resultId ||
        !sameSnapshot(dependencies.result(resultId).snapshot, await gitSnapshot(workspace.path))
      )
        throw new DomainError(
          'WORKSPACE_CHANGED',
          '更新依赖前发现未验证的旧工作区修改，原工作区已保留，请先核对',
        );
      workspace = undefined;
    }
    if (!workspace) {
      const project = this.projectManager.get(job.projectId),
        workspaceId = id(),
        branch = `workbench/${job.jobType.toLowerCase()}-${job.targetId.slice(0, 8)}${previous ? '-' + job.id.slice(0, 8) : ''}`;
      const path = resolve(
        this.root,
        'workspaces',
        job.projectId,
        job.targetId + (previous ? '-' + job.id.slice(0, 8) : ''),
      );
      const seed =
        previous && job.jobType === 'TICKET'
          ? this.tasks.ticket(job.targetId).currentResultId
          : Object.values(inputs)[0];
      const baseCommit = await addWorktree(
        project.repositoryPath,
        path,
        branch,
        seed ? dependencies.result(seed).commit : project.defaultBranch,
      );
      workspace = {
        id: workspaceId,
        projectId: job.projectId,
        ticketId: job.jobType === 'TICKET' ? job.targetId : null,
        path,
        branch,
        baseCommit,
        kind: 'WORKTREE',
        resourceStatus: 'ACTIVE',
        cleanupReason: null,
        cleanupCheckedAt: null,
        cleanedAt: null,
        cleanupResultId: null,
        cleanupEvidence: null,
        dependencyInputs: inputs,
        ...stamp(),
      };
      this.db.insert(workspaces).values(workspace).run();
      await dependencies.mergeInputs(path, inputs);
      if (job.jobType === 'TICKET' && !(await git(path, ['ls-files', '--unmerged']))) {
        const main = await git(project.repositoryPath, [
          'rev-parse',
          `refs/heads/${project.defaultBranch}^{commit}`,
        ]);
        await this.mergeMain(path, main);
      }
      const integratedBase = await git(path, ['rev-parse', 'HEAD']);
      this.db
        .update(workspaces)
        .set({ baseCommit: integratedBase })
        .where(eq(workspaces.id, workspace.id))
        .run();
      workspace.baseCommit = integratedBase;
    }
    if (workspace.projectId !== job.projectId) throw new Error('工作区归属不一致');
    if (workspace.resourceStatus !== 'ACTIVE')
      throw new DomainError('WORKSPACE_CLEANED', '目标工作区已回收或不可用，请使用可用工作区');
    await realpath(workspace.path);
    const validationSnapshot =
      job.jobType === 'ACTION' ? this.tasks.action(job.targetId).validationSnapshot : null;
    if (
      validationSnapshot &&
      (snapshotHash(await gitSnapshot(workspace.path)) !== validationSnapshot.hash ||
        (await git(workspace.path, ['symbolic-ref', '--short', 'HEAD'])) !==
          validationSnapshot.branch)
    )
      throw new DomainError('WORKSPACE_CHANGED', '补测工作区已变化，请重新预览并创建验证 Action');
    const reviewed =
      job.jobType === 'ACTION' ? this.tasks.action(job.targetId).reviewedWorkspace : null;
    if (reviewed) {
      if ((await git(workspace.path, ['symbolic-ref', '--short', 'HEAD'])) !== reviewed.branch)
        throw new DomainError('MAINLINE_CHANGED', '待处理工作区已切换分支');
      const previous = run.previousRunId
        ? this.db.select().from(runs).where(eq(runs.id, run.previousRunId)).get()
        : null;
      if (
        !previous?.resumeContext?.startSnapshot &&
        snapshotHash(await gitSnapshot(workspace.path)) !== reviewed.hash
      )
        throw new DomainError('WORKSPACE_CHANGED', '主分支修改已变化，请重新预览后创建处理任务');
    }
    this.db.transaction((tx) => {
      const currentStatus = new Tasks(tx).job(job.id).status;
      tx.update(jobs)
        .set({
          workspaceId: workspace!.id,
          status: currentStatus === 'INTERRUPTING' ? 'INTERRUPTING' : 'RUNNING',
          updatedAt: Date.now(),
        })
        .where(eq(jobs.id, job.id))
        .run();
      tx.update(runs)
        .set({ workspaceId: workspace!.id, updatedAt: Date.now() })
        .where(eq(runs.id, run.id))
        .run();
      if (job.jobType === 'ACTION')
        tx.update(actions)
          .set({ workspaceId: workspace!.id, status: 'RUNNING', updatedAt: Date.now() })
          .where(eq(actions.id, job.targetId))
          .run();
      if (job.executionMode !== 'READ_ONLY') {
        tx.insert(locks)
          .values({
            id: id(),
            projectId: job.projectId,
            workspaceId: workspace!.id,
            holderJobId: job.id,
            holderRunId: run.id,
            leaseExpiresAt: Date.now() + 30000,
            ...stamp(),
          })
          .run();
        emit(tx, job.projectId, 'workspace.locked', { workspaceId: workspace!.id, jobId: job.id });
      }
    });
    return workspace;
  }
  private release(db: Db, job: Job) {
    db.delete(locks).where(eq(locks.holderJobId, job.id)).run();
    db.delete(projectClaims).where(eq(projectClaims.jobId, job.id)).run();
    emit(db, job.projectId, 'workspace.unlocked', { jobId: job.id });
  }
  private async execute(job: Job, initialRun: Run) {
    let run = initialRun;
    let workspace: Workspace | undefined, lease: NodeJS.Timeout | undefined;
    let started = false;
    try {
      workspace = await this.prepare(job, run);
      lease = setInterval(() => {
        this.db
          .update(locks)
          .set({ leaseExpiresAt: Date.now() + 30000, updatedAt: Date.now() })
          .where(eq(locks.holderRunId, run.id))
          .run();
      }, 10000);
      const snapshot = await gitSnapshot(workspace.path);
      this.db
        .update(runs)
        .set({
          resumeContext: {
            ...run.resumeContext,
            originalBaseCommit: workspace.baseCommit,
            startSnapshot: snapshot,
          },
          updatedAt: Date.now(),
        })
        .where(eq(runs.id, run.id))
        .run();
      const current = this.tasks.job(job.id);
      if (current.status === 'INTERRUPTING') {
        await this.runtimes.stop(job.projectId);
        await this.paused(job, run, workspace);
        return;
      }
      if (job.jobType === 'ACTION') {
        const action = this.tasks.action(job.targetId);
        if (action.integrationContext) {
          this.db
            .update(runs)
            .set({ ticketId: action.integrationContext.ticketId })
            .where(eq(runs.id, run.id))
            .run();
          run = { ...run, ticketId: action.integrationContext.ticketId };
        }
        if (action.deploymentTicketId && action.deploymentOnly) {
          this.db
            .update(runs)
            .set({ ticketId: action.deploymentTicketId })
            .where(eq(runs.id, run.id))
            .run();
          await this.deliverOnly(job, run, workspace, action.deploymentTicketId);
          return;
        }
      }
      const target =
        job.jobType === 'TICKET'
          ? this.tasks.ticket(job.targetId)
          : this.tasks.action(job.targetId);
      const action = job.jobType === 'ACTION' ? this.tasks.action(job.targetId) : null;
      const ticket = 'currentResultId' in target ? target : null;
      const ticketPolicy = ticket
        ? {
            type: 'TICKET',
            scope: ticket.testScope,
            willDeploy: this.deployments.required(job.projectId),
          }
        : null;
      const testPolicy = action?.testScope
        ? {
            scope: action.testScope,
            type: action.type,
            readOnly: job.executionMode === 'READ_ONLY',
            validationOnly: action.validationOnly,
            integration: !!action.integrationContext,
            willDeploy:
              !!action.reviewBatch ||
              !!action.deploymentTicketId ||
              (!!action.integrationContext && this.deployments.required(job.projectId)),
          }
        : null;
      if (testPolicy || ticketPolicy)
        this.db
          .update(runs)
          .set({
            resumeContext: {
              ...this.db.select().from(runs).where(eq(runs.id, run.id)).get()?.resumeContext,
              testPolicy: testPolicy ?? ticketPolicy,
              ...(action?.validationSnapshot
                ? { validationSnapshot: action.validationSnapshot }
                : {}),
            },
          })
          .where(eq(runs.id, run.id))
          .run();
      const plan = run.planId
        ? this.db.select().from(plans).where(eq(plans.id, run.planId)).get()
        : null;
      const previous = run.previousRunId
        ? this.db.select().from(runs).where(eq(runs.id, run.previousRunId)).get()
        : null;
      let syncInstructions = '';
      if (ticket && previous?.jobId === job.id && previous.resumeContext?.syncOnResume) {
        const project = this.projectManager.get(job.projectId);
        if (
          workspace.branch === project.defaultBranch ||
          (await git(workspace.path, ['symbolic-ref', '--short', 'HEAD'])) !== workspace.branch
        )
          throw new DomainError('WORKSPACE_CHANGED', '当前分支与 Ticket 工作区不符，已停止同步');
        const main = await git(workspace.path, [
          'rev-parse',
          '--verify',
          `refs/heads/${project.defaultBranch}^{commit}`,
        ]);
        // Let the developer integrate overlapping or staged edits without resetting the index.
        if (
          !snapshot.status.split('\n').some((line) => line && !line.startsWith('?? ')) &&
          !(await this.acceptances.mainline.ancestor(workspace.path, main, snapshot.head))
        )
          await this.mergeMain(workspace.path, main);
        syncInstructions = `上次部署的成果已落后。本轮只在当前 Ticket 工作区核对并完成同步最新主分支 refs/heads/${project.defaultBranch}（当前为 ${main}），如尚未合入请执行合并，保留全部已有修改，解决冲突并按原回归范围验证整合结果。不得重做已完成的开发、丢弃修改、切换或写入主分支。\n`;
      }
      const fileContext = executionFileContext({
        projectRoot: this.projectManager.get(job.projectId).repositoryPath,
        workspaceRoot: workspace.path,
        readOnly: job.executionMode === 'READ_ONLY',
      });
      const answerContext = ticketAnswerContext(
        this.db,
        job.jobType === 'TICKET'
          ? job.targetId
          : this.tasks.action(job.targetId).interactionTicketId,
      );
      const sourceRequirements =
        !testPolicy || action?.integrationContext
          ? '这些上游源码已集成到当前独立工作区。如存在合并冲突，解决并在当前 Ticket 分支提交合并，然后合并其余缺失的依赖 commit；不要只在上游目录完成修改而遗漏当前工作区的成果，不自动合并或切换主分支。完成前会校验依赖提交均在当前 HEAD 的祖先中。\n交付要求：当前独立工作区必须包含项目最新默认分支；必要时只在当前工作区合并默认分支提交，解决冲突后测试整合版本，不修改或切换默认分支本身。Backend 会在保存成果、部署和验收时再次检查。'
          : action?.validationOnly
            ? '本轮只验证已预览的工作区源码版本；不得同步或合并其他分支，不产生新源码提交。'
            : '按本维护目标使用当前工作区；不因通用交付流程额外同步、合并或切换分支。用户明确要求的同步或提交按本次任务执行。';
      const scopedSourceRequirements =
        ticketPolicy || (testPolicy && action?.integrationContext)
          ? sourceRequirements.replace(
              '解决冲突后测试整合版本',
              '解决冲突后按用户选择的回归范围处理（NONE 不执行回归测试）',
            )
          : sourceRequirements;
      let evidence = '';
      if (ticket?.currentResultId) {
        const baseline = new Dependencies(this.db).result(ticket.currentResultId);
        const prior = this.db
          .select({ report: runs.report })
          .from(runs)
          .where(and(eq(runs.id, baseline.runId), eq(runs.ticketId, ticket.id)))
          .get();
        evidence =
          '上次交付基线：' +
          JSON.stringify({
            commit: baseline.commit,
            runId: baseline.runId,
            tests: prior?.report?.tests,
            coverage: prior?.report?.coverage,
          }).slice(0, 10000);
      }
      const basePrompt = `你是当前任务的${job.executionMode === 'READ_ONLY' ? '只读调查者' : 'Developer'}，执行模式 ${job.executionMode}。按下述目录规则工作，不自动合并或推送，不创建子 Agent，不操作工作台数据库或调度。\n${fileContext}\n任务 ${job.id} (${job.jobType})：\n${'title' in target ? target.title : ''}\n${target.description}\n固定上游成果：${JSON.stringify(workspace.dependencyInputs ?? {})}。${Object.values(
        workspace.dependencyInputs ?? {},
      )
        .map((key) => {
          const r = new Dependencies(this.db).result(key);
          return `依赖 ${r.ticketId}：commit=${r.commit}，ref=refs/workbench/results/${r.id}`;
        })
        .join(
          '; ',
        )}。${scopedSourceRequirements}\n批准的方案：${JSON.stringify(plan)}\n${ticketPolicy && !ticketPolicy.willDeploy ? '本项目不自动部署。' : testPolicy && !testPolicy.willDeploy ? '本维护 Action 不自动部署；完成本次操作与所选验证范围即可，不自行扩展为研发或发布。' : '本地部署由 Backend 在开发或维护完成后执行；你负责源码、配置和本轮策略要求的验证，不自行替换验收站点或启动额外部署。返回 COMPLETED 后工作台会自动构建、部署并验证。'}\n${previous ? executionResumeInstructions(previous) : ''}\n${job.executionMode === 'READ_ONLY' ? '不得修改项目、安装依赖或运行会写入项目的测试。' : testPolicy && !testPolicy.willDeploy ? '仅执行本次授权操作和所选验证，不自动配置部署或发布。' : '请完成任务并遵守本轮验证策略；未附策略时运行适当测试，保留修改供用户验收。配置本地部署时，部署配置及 scripts 必须位于当前 Ticket 工作区的已登记相对路径（默认 .workbench/deploy.json），纳入 Git 成果。Backend 从该固定成果读取配置和脚本，不读取主仓库的文件；只修改当前工作区，不修改主仓库。配置为 JSON：version=1、url、build、deploy、verify、可选 rollback（verify 和 rollback 各自可显式设为布尔值 false，测试环境按要求关闭后不得补跑 HTTPS 探测或回滚）、scripts（相对配置目录的脚本列表）、versionPath（默认 /.workbench-deployment.json）、timeoutSeconds（默认1800）。部署命令由 Backend 在 Ticket 源码目录运行，脚本用 WORKBENCH_DEPLOY_SCRIPTS_DIR 定位冻结副本；WORKBENCH_SOURCE_DIR 是源码，WORKBENCH_ARTIFACT_DIR 是产物，WORKBENCH_DEPLOYMENT_MANIFEST 是待发布的版本标识，deploy 将其发布到 versionPath。按配方决定是否验证实际地址及资源。当前维护 Action 声明了后续部署时，由 Backend 在你完成配置后执行，不自行启动其他任务或访问工作台数据库。可复用工作台 docs/templates/local-static-deploy.mjs 模板。'}\n${syncInstructions}${answerContext}\n${executionInstructions}${ticketPolicy ? '\n' + evidence + '\n' + ticketTestInstructions(ticketPolicy.scope, ticketPolicy.willDeploy) : testPolicy ? '\n' + actionTestInstructions(testPolicy) : ''}`;
      let prompt = basePrompt;
      for (let round = 0; ; round++) {
        if (this.closing) throw new Error('工作台正在关闭，停止执行');
        const batch = action?.reviewBatch ? this.tasks.action(action.id).reviewBatch : null;
        const stage = batch?.step;
        if (batch) {
          const instructions = this.batches.instructions(batch);
          prompt = stage
            ? `你是集成 Developer，任务 ${job.id} (ACTION)。不得操作工作台数据库或调度，不创建子 Agent。\n${fileContext}\n${executionInstructions}\n${instructions}\n本次验证范围：NONE（仅此准备阶段，后续按原范围验证）。coverage.scope 填 NONE，如实记录准备工作，tests 不包含后续阶段的检查。`
            : basePrompt + '\n' + instructions;
        }
        started = true;
        const result = await this.agents.invoke({
          projectId: job.projectId,
          role: job.executionMode === 'READ_ONLY' ? 'ASSISTANT' : 'DEVELOPER',
          runId: run.id,
          ticketId: job.jobType === 'TICKET' ? job.targetId : undefined,
          cwd: workspace.path,
          // Each integration phase has a new temporary attachment mount.
          threadId: batch ? undefined : (run.threadId ?? undefined),
          tools: [questionTool],
          outputSchema: executionOutputSchema(!!testPolicy || !!ticketPolicy),
          prompt,
        });
        const currentAfter = this.tasks.job(job.id);
        if (result.status === 'interrupted' || currentAfter.status === 'INTERRUPTING') {
          await this.runtimes.stop(job.projectId);
          await this.paused(job, run, workspace);
          return;
        }
        const runtime = this.runtimes.instances.get(job.projectId);
        if (!runtime) throw new Error('Runtime 状态不确定，保留工作区锁');
        const remaining = await runtime.backgroundProcesses(result.threadId);
        if (remaining.length)
          throw new Error('任务仍有后台进程，保留工作区锁；请停止 Runtime 后核验恢复');
        if (result.status !== 'completed')
          throw new Error(result.error ? JSON.stringify(result.error) : '执行未成功完成');
        const after = await gitSnapshot(workspace.path);
        let report = executionReportSchema.parse(
          JSON.parse(result.text.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '')),
        );
        report.summary = appendAttachments(report.summary, result.attachments.join('\n'));
        report = ticketPolicy
          ? validateTicketReport(report, ticketPolicy.scope)
          : validateActionReport(
              report,
              stage ? 'NONE' : (action?.testScope ?? null),
              action?.validationOnly ?? false,
            );
        if (
          action?.validationSnapshot &&
          report.outcome === 'COMPLETED' &&
          (snapshotHash(after) !== action.validationSnapshot.hash ||
            (await git(workspace.path, ['symbolic-ref', '--short', 'HEAD'])) !==
              action.validationSnapshot.branch)
        )
          report = {
            ...report,
            outcome: 'FAILED',
            summary: '验证期间源码发生变化，本轮结果不能代表预览版本',
            diagnostics: [
              ...report.diagnostics,
              '已保留当前修改；未自动提交或还原，请重新预览后再验证。',
            ],
          };
        if (report.coverage?.references.length) {
          const valid = report.coverage.references.filter((reference) =>
            this.db
              .select()
              .from(runs)
              .where(
                and(
                  eq(runs.id, reference.runId),
                  eq(runs.projectId, job.projectId),
                  ticket
                    ? and(
                        eq(runs.ticketId, ticket.id),
                        eq(runs.role, 'DEVELOPER'),
                        sql`${runs.createdAt} < ${run.createdAt}`,
                      )
                    : undefined,
                ),
              )
              .get(),
          );
          if (valid.length !== report.coverage.references.length)
            report = {
              ...report,
              diagnostics: [
                ...report.diagnostics,
                '已移除不属于当前项目或不存在的历史参考；它们不计入本轮测试。',
              ],
              coverage: { ...report.coverage, references: valid },
            };
        }
        const reviewed =
          job.jobType === 'ACTION' ? this.tasks.action(job.targetId).reviewedWorkspace : null;
        if (reviewed && report.outcome === 'COMPLETED') {
          const branch = await git(workspace.path, ['symbolic-ref', '--short', 'HEAD']);
          if (
            branch !== reviewed.branch ||
            after.status ||
            !report.tests.length ||
            report.tests.some((test) => test.result !== 'PASSED')
          )
            report = {
              ...report,
              outcome: 'FAILED',
              summary: '主分支修改尚未测试通过并提交完成',
              diagnostics: [
                ...report.diagnostics,
                '要求保持原分支、工作区干净并提供实际通过的测试记录。',
              ],
            };
        }
        let completedResultId: string | null = null;
        const preparation =
          job.jobType === 'ACTION' ? this.tasks.action(job.targetId).integrationContext : null;
        const resultTicketId =
          preparation?.ticketId ?? (job.jobType === 'TICKET' ? job.targetId : null);
        let needsMain = false;
        if (report.outcome === 'COMPLETED' && resultTicketId) {
          try {
            await this.acceptances.mainline
              .assertContainsMain(job.projectId, await git(workspace.path, ['rev-parse', 'HEAD']))
              .catch((error) => {
                const project = this.projectManager.get(job.projectId);
                if (
                  job.jobType === 'TICKET' &&
                  project.reviewBatchSize &&
                  project.deploymentMode === 'AUTO' &&
                  error instanceof DomainError &&
                  error.code === 'MAINLINE_STALE'
                )
                  needsMain = true;
                else throw error;
              });
            if (preparation) {
              if (
                (action?.testScope !== 'NONE' && !report.tests.length) ||
                report.tests.some((test) => test.result !== 'PASSED')
              )
                throw new DomainError('VALIDATION_REQUIRED', '集成成果需要实际通过的测试记录');
              const ticket = this.tasks.ticket(preparation.ticketId);
              if (
                (ticket.currentResultId ?? null) !== preparation.resultId ||
                !['REVIEW', 'DONE'].includes(ticket.status)
              )
                throw new DomainError('RESULT_CHANGED', '重新验证期间原成果或 Ticket 状态发生变化');
            }
            completedResultId = (
              await new Dependencies(this.db).capture(resultTicketId, run.id, workspace.id)
            ).id;
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            report = {
              ...report,
              outcome: 'FAILED',
              summary: reason,
              diagnostics: [...report.diagnostics, reason],
            };
          }
        }
        // Interrupts/authorization changes can arrive while Git or background-process checks are pending.
        if (this.tasks.job(job.id).status === 'INTERRUPTING') {
          await this.runtimes.stop(job.projectId);
          await this.paused(job, run, workspace);
          return;
        }
        const question = this.pendingQuestion(job);
        const waitingForUser = question && !question.resolved && question.runId === run.id;
        if (waitingForUser)
          report = {
            ...report,
            outcome: 'BLOCKED',
            summary: '等待用户答复：' + String(question.params.question ?? report.summary),
          };
        if (action?.validationOnly && !waitingForUser && report.outcome === 'BLOCKED')
          report = {
            ...report,
            outcome: 'FAILED',
            summary: '验证未完成：' + report.summary,
            diagnostics: [
              ...report.diagnostics,
              '没有待用户答复的问题；补测按失败结束，不自动修复源码或重复测试。',
            ],
          };
        if (!waitingForUser && !action?.validationOnly && needsDiagnosticFollowup(report, round)) {
          if (round < MAX_DIAGNOSTIC_FOLLOWUPS) {
            const next = this.continueDiagnosis(job, run, workspace, report, after, round + 1);
            run = next;
            prompt = basePrompt + '\n' + diagnosticPrompt(round + 1, report);
            continue;
          }
          report = {
            ...report,
            outcome: 'FAILED',
            summary: '诊断未完成，任务已停止：' + report.summary,
            remaining: [
              ...report.remaining,
              '补全具体诊断证据后再恢复；当前没有待用户答复的问题。',
            ],
          };
        }
        if (batch && !waitingForUser) {
          started = false;
          let reason = '';
          if (stage && report.outcome === 'COMPLETED') {
            await this.batches.advance(job.targetId, workspace);
            reason =
              stage.kind === 'CONFLICT'
                ? '冲突已解决，继续集成其余成果'
                : '修复阶段完成，按原范围验证最终版本';
          } else if (
            !stage &&
            report.outcome === 'FAILED' &&
            report.tests.some((t) => t.result === 'FAILED') &&
            (await this.batches.repair(
              job.targetId,
              workspace,
              JSON.stringify({
                summary: report.summary,
                tests: report.tests.filter((t) => t.result === 'FAILED'),
                diagnostics: report.diagnostics,
              }),
            ))
          ) {
            reason = '组合检查失败，尝试一次集成修复';
          }
          if (reason) {
            run = this.continueDiagnosis(
              job,
              run,
              workspace,
              report,
              await gitSnapshot(workspace.path),
              round + 1,
              reason,
            );
            continue;
          }
        }
        if (action?.reviewBatch && report.outcome === 'COMPLETED') {
          // Validation has ended. The deployment supervises its own processes.
          started = false;
          if (action.testScope !== 'NONE' && !report.tests.some((t) => t.result === 'PASSED'))
            throw new DomainError('VALIDATION_REQUIRED', '集成回归缺少通过的测试记录');
          this.db
            .update(runs)
            .set({ report, updatedAt: Date.now() })
            .where(eq(runs.id, run.id))
            .run();
          try {
            await this.batches.publish(job, run, workspace);
          } catch (error) {
            if (
              !(error instanceof DeploymentFailure) ||
              error instanceof DeploymentInterrupted ||
              !error.stopped ||
              this.deployments.get(error.deploymentId).phase !== 'BUILDING' ||
              this.tasks.job(job.id).status !== 'RUNNING' ||
              !(await this.batches.repair(job.targetId, workspace, error.message))
            )
              throw error;
            run = this.continueDiagnosis(
              job,
              run,
              workspace,
              { ...report, outcome: 'FAILED', summary: error.message },
              await gitSnapshot(workspace.path),
              round + 1,
              '构建失败，尝试一次集成修复',
            );
            continue;
          }
        }
        const deferDeployment =
          needsMain ||
          (job.jobType === 'TICKET' &&
            report.outcome === 'COMPLETED' &&
            this.batches.defer(job.projectId, job.targetId));
        const deployAfter =
          preparation && this.deployments.required(job.projectId)
            ? preparation.ticketId
            : job.jobType === 'ACTION'
              ? this.tasks.action(job.targetId).deploymentTicketId
              : null;
        if (
          report.outcome === 'COMPLETED' &&
          ((job.jobType === 'TICKET' &&
            !deferDeployment &&
            this.deployments.required(job.projectId)) ||
            deployAfter)
        ) {
          const deploymentTicketId = deployAfter ?? job.targetId;
          const deploymentWorkspace = preparation
            ? workspace
            : deployAfter
              ? requireValue(
                  this.db
                    .select()
                    .from(workspaces)
                    .where(eq(workspaces.id, requireValue(action?.workspaceId, '部署修复工作区')))
                    .get(),
                  '部署来源工作区',
                )
              : workspace;
          if (deployAfter) {
            this.db.update(runs).set({ ticketId: deployAfter }).where(eq(runs.id, run.id)).run();
            run = { ...run, ticketId: deployAfter };
          }
          this.db
            .update(runs)
            .set({
              report,
              resumeContext: {
                ...this.db.select().from(runs).where(eq(runs.id, run.id)).get()?.resumeContext,
                developmentComplete: true,
                developmentReport: report,
                snapshot: after,
              },
            })
            .where(eq(runs.id, run.id))
            .run();
          try {
            await this.deploy(job, run, deploymentWorkspace, deploymentTicketId);
            if (
              deployAfter &&
              !['DONE', 'CANCELLED'].includes(this.tasks.ticket(deployAfter).status)
            )
              this.db
                .update(tickets)
                .set({ status: 'REVIEW', updatedAt: Date.now() })
                .where(eq(tickets.id, deployAfter))
                .run();
          } catch (error) {
            if (
              error instanceof DeploymentInterrupted ||
              (error instanceof DeploymentFailure && !error.stopped)
            ) {
              await this.deploymentError(job, run, workspace, error);
              return;
            }
            const reason = error instanceof Error ? error.message : String(error);
            const failedDeployment =
              error instanceof DeploymentFailure
                ? this.deployments.get(error.deploymentId)
                : undefined;
            const failFast =
              failedDeployment?.config?.verify === false &&
              failedDeployment.config.rollback === false;
            report = {
              ...report,
              outcome: 'FAILED',
              summary: `本地部署未完成：${reason}`,
              diagnostics: [...report.diagnostics, reason],
              remaining: ['完成本地部署和配方要求的检查'],
            };
            if (
              !failFast &&
              failedDeployment?.phase !== 'CONFIGURING' &&
              round < MAX_DIAGNOSTIC_FOLLOWUPS
            ) {
              const next = this.continueDiagnosis(
                job,
                run,
                workspace,
                report,
                await gitSnapshot(workspace.path),
                round + 1,
              );
              run = next;
              prompt =
                basePrompt +
                '\n部署阶段由 Backend 自动执行。请根据以下部署失败日志修复源码或构建问题，再返回报告；请在当前 Ticket 工作区修复部署配置及脚本（默认 .workbench/deploy.json，已登记路径优先），纳入本次 Git 成果，不修改主仓库；Backend 随后读取新成果重试部署，不擅自发布远端生产。\n' +
                diagnosticPrompt(round + 1, report);
              continue;
            }
          }
        }
        this.db.transaction((tx) => {
          tx.update(runs)
            .set({
              status: report.outcome,
              finishedAt: Date.now(),
              report: { ...report, git: after },
              resumeContext: {
                ...tx.select().from(runs).where(eq(runs.id, run.id)).get()?.resumeContext,
                snapshot: after,
              },
              updatedAt: Date.now(),
            })
            .where(eq(runs.id, run.id))
            .run();
          tx.update(jobs)
            .set({
              status: report.outcome,
              activeKey: report.outcome === 'BLOCKED' ? job.activeKey : null,
              error: report.outcome === 'COMPLETED' ? null : report.summary,
              updatedAt: Date.now(),
            })
            .where(eq(jobs.id, job.id))
            .run();
          if (job.jobType === 'TICKET')
            tx.update(tickets)
              .set({
                status: report.outcome === 'COMPLETED' ? 'REVIEW' : report.outcome,
                ...(report.outcome === 'COMPLETED' && completedResultId
                  ? { currentResultId: completedResultId, needsBatch: deferDeployment }
                  : {}),
                updatedAt: Date.now(),
              })
              .where(eq(tickets.id, job.targetId))
              .run();
          else if (preparation && report.outcome === 'COMPLETED' && completedResultId) {
            tx.update(tickets)
              .set({ status: 'REVIEW', currentResultId: completedResultId, updatedAt: Date.now() })
              .where(eq(tickets.id, preparation.ticketId))
              .run();
            emit(tx, job.projectId, 'ticket.updated', {
              ticketId: preparation.ticketId,
              status: 'REVIEW',
              resultId: completedResultId,
            });
          }
          if (job.jobType === 'ACTION')
            tx.update(actions)
              .set({ status: report.outcome, updatedAt: Date.now() })
              .where(eq(actions.id, job.targetId))
              .run();
          this.release(tx, job);
          emit(
            tx,
            job.projectId,
            report.outcome === 'COMPLETED'
              ? 'job.completed'
              : report.outcome === 'BLOCKED'
                ? 'job.blocked'
                : 'job.failed',
            {
              jobId: job.id,
              runId: run.id,
              ...(report.outcome === 'COMPLETED' ? {} : { error: report.summary }),
            },
          );
        });
        if (report.outcome === 'COMPLETED') await this.resumeInterruptedBy(job.id);
        return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const infrastructureFailure =
        error instanceof RuntimeUnavailableError ||
        this.runtimes.config(job.projectId).runtimeStatus === 'RECOVERING';
      // When execution was started, a failed RPC alone does not prove children stopped.
      let stopped = !started && !(error instanceof DeploymentFailure && !error.stopped);
      if (started) {
        try {
          const identity = this.db.select().from(runs).where(eq(runs.id, run.id)).get()
            ?.resumeContext?.runtimeInstanceId;
          await this.runtimes.stop(
            job.projectId,
            typeof identity === 'string' ? identity : undefined,
          );
          stopped = true;
        } catch {}
      }
      if (
        stopped &&
        workspace &&
        (this.tasks.job(job.id).status === 'INTERRUPTING' || this.cancelling.has(job.id))
      ) {
        await this.paused(job, run, workspace);
        return;
      }
      if (infrastructureFailure) {
        try {
          await this.queueRuntimeRecovery(job.id, run.id, message, stopped);
        } catch {
          this.pendingRecoveries.set(job.id, { runId: run.id, reason: message, stopped });
        }
        return;
      }
      this.db.transaction((tx) => {
        const status = stopped ? 'FAILED' : 'BLOCKED';
        tx.update(runs)
          .set({ status, error: message, finishedAt: Date.now(), updatedAt: Date.now() })
          .where(eq(runs.id, run.id))
          .run();
        tx.update(jobs)
          .set({
            status,
            error: message,
            activeKey: stopped ? null : job.activeKey,
            updatedAt: Date.now(),
          })
          .where(eq(jobs.id, job.id))
          .run();
        if (job.jobType === 'TICKET')
          tx.update(tickets)
            .set({ status, updatedAt: Date.now() })
            .where(eq(tickets.id, job.targetId))
            .run();
        else
          tx.update(actions)
            .set({ status, updatedAt: Date.now() })
            .where(eq(actions.id, job.targetId))
            .run();
        if (stopped) this.release(tx, job);
        emit(tx, job.projectId, stopped ? 'job.failed' : 'job.blocked', {
          jobId: job.id,
          error: message,
        });
      });
    } finally {
      if (lease) clearInterval(lease);
      if (
        workspace &&
        job.jobType === 'ACTION' &&
        this.tasks.action(job.targetId).reviewBatch &&
        ['COMPLETED', 'FAILED', 'CANCELLED'].includes(this.tasks.job(job.id).status)
      ) {
        await this.batches.dispose(job.targetId, workspace).catch((error) =>
          emit(this.db, job.projectId, 'batch.cleanup_failed', {
            actionId: job.targetId,
            error: String(error),
          }),
        );
      }
    }
  }
  private async deploy(
    job: Job,
    run: Run,
    workspace: Workspace,
    ticketId: string,
    resumeId?: string,
  ) {
    this.db
      .update(runs)
      .set({ status: 'DEPLOYING', finishedAt: null, updatedAt: Date.now() })
      .where(eq(runs.id, run.id))
      .run();
    const artifactId =
      job.jobType === 'ACTION'
        ? (this.tasks.action(job.targetId).deploymentArtifactId ?? undefined)
        : undefined;
    const result = artifactId
      ? null
      : await new Dependencies(this.db).capture(ticketId, run.id, workspace.id);
    const deployed = await this.deployments.execute(
      {
        projectId: job.projectId,
        jobId: job.id,
        runId: run.id,
        ticketId,
        workspaceId: workspace.id,
        ...(result ? { resultId: result.id } : {}),
      },
      resumeId,
      artifactId,
    );
    if (result) {
      // A build must not silently change the source that the result snapshot represents.
      if (!sameSnapshot(result.snapshot, await gitSnapshot(workspace.path)))
        throw new DeploymentFailure('构建期间源码变化，请重新测试并部署', deployed.id);
      this.db.transaction((tx) => {
        tx.update(deployments)
          .set({ resultId: result.id })
          .where(eq(deployments.id, deployed.id))
          .run();
        tx.update(tickets)
          .set({
            currentResultId: result.id,
            ...(this.tasks.ticket(ticketId).status === 'DONE' &&
            this.tasks.ticket(ticketId).currentResultId !== result.id
              ? { status: 'REVIEW' }
              : {}),
            updatedAt: Date.now(),
          })
          .where(eq(tickets.id, ticketId))
          .run();
      });
    }
    return this.deployments.get(deployed.id);
  }
  private finishDelivery(job: Job, run: Run, ticketId: string) {
    this.db.transaction((tx) => {
      tx.update(runs)
        .set({ status: 'COMPLETED', finishedAt: Date.now(), updatedAt: Date.now() })
        .where(eq(runs.id, run.id))
        .run();
      tx.update(jobs)
        .set({ status: 'COMPLETED', activeKey: null, error: null, updatedAt: Date.now() })
        .where(eq(jobs.id, job.id))
        .run();
      const ticket = tx.select().from(tickets).where(eq(tickets.id, ticketId)).get()!;
      if (ticket.status !== 'DONE' && ticket.status !== 'CANCELLED')
        tx.update(tickets)
          .set({ status: 'REVIEW', updatedAt: Date.now() })
          .where(eq(tickets.id, ticketId))
          .run();
      if (job.jobType === 'ACTION')
        tx.update(actions)
          .set({ status: 'COMPLETED', updatedAt: Date.now() })
          .where(eq(actions.id, job.targetId))
          .run();
      this.release(tx, job);
      emit(tx, job.projectId, 'job.completed', { jobId: job.id, runId: run.id, ticketId });
    });
  }
  private async deploymentError(
    job: Job,
    run: Run,
    workspace: Workspace,
    error: DeploymentFailure,
  ) {
    if (
      error instanceof DeploymentInterrupted &&
      !this.closing &&
      this.tasks.job(job.id).status === 'INTERRUPTING'
    ) {
      await this.paused(job, run, workspace);
      return;
    }
    const interrupted = error instanceof DeploymentInterrupted;
    const status = interrupted || !error.stopped ? 'BLOCKED' : 'FAILED';
    this.db.transaction((tx) => {
      tx.update(runs)
        .set({
          status: interrupted ? 'DEPLOYING' : 'FAILED',
          error: error.message,
          updatedAt: Date.now(),
        })
        .where(eq(runs.id, run.id))
        .run();
      tx.update(jobs)
        .set({
          status,
          error: error.message,
          activeKey: status === 'FAILED' ? null : job.activeKey,
          updatedAt: Date.now(),
        })
        .where(eq(jobs.id, job.id))
        .run();
      if (job.jobType === 'TICKET')
        tx.update(tickets)
          .set({ status, updatedAt: Date.now() })
          .where(eq(tickets.id, job.targetId))
          .run();
      else
        tx.update(actions)
          .set({ status, updatedAt: Date.now() })
          .where(eq(actions.id, job.targetId))
          .run();
      if (!interrupted && error.stopped) this.release(tx, job);
      emit(tx, job.projectId, status === 'FAILED' ? 'job.failed' : 'job.blocked', {
        jobId: job.id,
        runId: run.id,
        error: error.message,
      });
    });
  }
  private async deliverOnly(
    job: Job,
    run: Run,
    workspace: Workspace,
    ticketId: string,
    resumeId?: string,
  ) {
    try {
      this.db
        .update(runs)
        .set({
          report: {
            outcome: 'COMPLETED',
            summary: '程序执行本地部署，复用已有开发成果',
            tests: [],
            diagnostics: [],
          },
        })
        .where(eq(runs.id, run.id))
        .run();
      await this.deploy(job, run, workspace, ticketId, resumeId);
      this.finishDelivery(job, run, ticketId);
    } catch (error) {
      if (!(error instanceof DeploymentFailure)) throw error;
      await this.deploymentError(job, run, workspace, error);
    }
  }
  private async maintainDeployments() {
    if (this.closing) return;
    for (const job of this.db
      .select()
      .from(jobs)
      .where(inArray(jobs.status, ['RUNNING', 'BLOCKED']))
      .all()) {
      if (this.active.has(job.id)) continue;
      const d = this.db
        .select()
        .from(deployments)
        .where(eq(deployments.jobId, job.id))
        .orderBy(desc(deployments.createdAt))
        .get();
      if (!d || !['INTERRUPTED', 'READY'].includes(d.status) || !d.stopConfirmed) continue;
      if (
        this.projectManager.get(job.projectId).status !== 'ACTIVE' ||
        !this.runtimes.config(job.projectId).developerEnabled
      )
        continue;
      if (
        job.jobType === 'TICKET' &&
        this.tasks.ticket(job.targetId).executionAuthorization !== 'AUTHORIZED'
      )
        continue;
      const run = this.db.select().from(runs).where(eq(runs.id, d.runId)).get();
      if (!run || run.status !== 'DEPLOYING') continue;
      if (d.batchActionId) continue;
      const promise = this.restartDelivery(job, run, d.id, true).finally(() =>
        this.active.delete(job.id),
      );
      this.active.set(job.id, promise);
      void promise.catch(() => {});
    }
  }
  private async restartDelivery(job: Job, run: Run, deploymentId: string, automatic: boolean) {
    if (this.acceptances.registering(job.projectId) || this.cleanup.busy(job.projectId))
      throw new DomainError('PROJECT_BUSY', '项目正在登记验收提交，请稍后重试');
    const d = this.deployments.get(deploymentId);
    const workspace = requireValue(
      this.db.select().from(workspaces).where(eq(workspaces.id, d.workspaceId)).get(),
    );
    const claim = this.db
      .select()
      .from(projectClaims)
      .where(eq(projectClaims.projectId, job.projectId))
      .get();
    if (claim && claim.jobId !== job.id)
      throw new DomainError('PROJECT_BUSY', '项目正在执行其他写入任务');
    this.db.transaction((tx) => {
      if (!claim) {
        tx.insert(projectClaims)
          .values({ projectId: job.projectId, jobId: job.id, runId: run.id })
          .run();
        tx.insert(locks)
          .values({
            id: id(),
            projectId: job.projectId,
            workspaceId: workspace.id,
            holderJobId: job.id,
            holderRunId: run.id,
            leaseExpiresAt: Date.now() + 30000,
            ...stamp(),
          })
          .run();
      }
      tx.update(jobs)
        .set({
          status: 'RUNNING',
          error: null,
          activeKey: `${job.jobType}:${job.targetId}`,
          updatedAt: Date.now(),
        })
        .where(eq(jobs.id, job.id))
        .run();
    });
    const lease = setInterval(() => {
      this.db
        .update(locks)
        .set({ leaseExpiresAt: Date.now() + 30000, updatedAt: Date.now() })
        .where(eq(locks.holderJobId, job.id))
        .run();
    }, 10000);
    try {
      await this.deploy(job, run, workspace, d.ticketId, automatic ? d.id : undefined);
      this.finishDelivery(job, run, d.ticketId);
    } catch (error) {
      await this.deploymentError(
        job,
        run,
        workspace,
        error instanceof DeploymentFailure ? error : new DeploymentFailure(String(error), d.id),
      );
    } finally {
      clearInterval(lease);
    }
  }
  async queueRuntimeRecovery(jobId: string, runId: string, reason: string, stopped: boolean) {
    const job = this.tasks.job(jobId);
    const run = requireValue(this.db.select().from(runs).where(eq(runs.id, runId)).get(), 'Run');
    if (['COMPLETED', 'CANCELLED', 'PAUSED'].includes(job.status) || run.jobId !== job.id) return;
    const existing = run.resumeContext?.runtimeRecovery as { state?: string } | undefined;
    if (existing?.state === 'PENDING') return;
    const workspace = job.workspaceId
      ? this.db.select().from(workspaces).where(eq(workspaces.id, job.workspaceId)).get()
      : null;
    if (job.status === 'INTERRUPTING' && stopped && workspace) {
      await this.paused(job, run, workspace);
      return;
    }
    let snapshot: Awaited<ReturnType<typeof gitSnapshot>> | null = null;
    let blocked: string | null = null;
    if (!stopped) blocked = '无法确认旧进程及其子进程已停止';
    else if (!workspace) blocked = '工作区尚未准备完成，无法核对已有修改';
    else snapshot = await gitSnapshot(workspace.path);
    const start = run.resumeContext?.startSnapshot as { head?: string } | undefined;
    if (!blocked && (!start?.head || snapshot?.head !== start.head))
      blocked = '工作区 HEAD 缺少可靠基线或已发生变化';
    if (this.pendingQuestion(job) && !this.pendingQuestion(job)!.resolved)
      blocked = '当前有必须由用户答复的问题';
    if (
      job.jobType === 'TICKET' &&
      this.tasks.ticket(job.targetId).executionAuthorization !== 'AUTHORIZED'
    )
      blocked = 'Ticket 开发授权已撤销';
    if (this.projectManager.get(job.projectId).status !== 'ACTIVE') blocked = '项目已暂停或归档';
    if (job.jobType === 'ACTION' && job.executionMode !== 'READ_ONLY')
      blocked = '维护命令可能包含外部副作用，需核对后恢复';
    const attempts = Number(run.resumeContext?.automaticRecoveryAttempts ?? 0);
    const exhausted = !blocked && attempts >= 3;
    const state = blocked ? 'BLOCKED' : exhausted ? 'EXHAUSTED' : 'PENDING';
    const message = blocked
      ? `${reason}；${blocked}`
      : exhausted
        ? `${reason}；连续自动恢复已达 3 次，保留现场等待处理`
        : `${reason}；已保留现场，等待 Runtime 就绪后自动恢复`;
    const recovery = {
      state,
      attempts,
      reason: message,
      confirmedStopped: stopped,
      nextAttemptAt: Date.now() + Math.min(30000, 1000 * 2 ** attempts),
    };
    this.db.transaction((tx) => {
      tx.update(runs)
        .set({
          status: state === 'PENDING' ? 'INTERRUPTED' : exhausted ? 'FAILED' : 'BLOCKED',
          error: message,
          finishedAt: run.finishedAt ?? Date.now(),
          resumeContext: {
            ...run.resumeContext,
            ...(snapshot ? { snapshot } : {}),
            runtimeRecovery: recovery,
          },
          updatedAt: Date.now(),
        })
        .where(eq(runs.id, run.id))
        .run();
      tx.update(jobs)
        .set({
          status: exhausted ? 'FAILED' : 'BLOCKED',
          error: message,
          activeKey: exhausted ? null : job.activeKey,
          updatedAt: Date.now(),
        })
        .where(eq(jobs.id, job.id))
        .run();
      if (job.jobType === 'TICKET')
        tx.update(tickets)
          .set({ status: exhausted ? 'FAILED' : 'BLOCKED', updatedAt: Date.now() })
          .where(eq(tickets.id, job.targetId))
          .run();
      else
        tx.update(actions)
          .set({ status: exhausted ? 'FAILED' : 'BLOCKED', updatedAt: Date.now() })
          .where(eq(actions.id, job.targetId))
          .run();
      if (exhausted && stopped) this.release(tx, job);
      emit(
        tx,
        job.projectId,
        state === 'PENDING' ? 'job.recovering' : exhausted ? 'job.failed' : 'job.blocked',
        { jobId: job.id, runId: run.id, error: message, automaticRecovery: state },
      );
    });
  }
  async maintainRecovery() {
    if (this.closing) return;
    await this.maintainDeployments();
    for (const job of this.db
      .select()
      .from(jobs)
      .where(inArray(jobs.status, ['BLOCKED', 'RUNNING', 'CLAIMED']))
      .all()) {
      if (this.recovering.has(job.id) || this.active.has(job.id)) continue;
      const pending = this.pendingRecoveries.get(job.id);
      if (pending) {
        try {
          await this.queueRuntimeRecovery(job.id, pending.runId, pending.reason, pending.stopped);
          this.pendingRecoveries.delete(job.id);
        } catch {
          continue;
        }
      }
      const latest = this.db
        .select()
        .from(runs)
        .where(eq(runs.jobId, job.id))
        .orderBy(desc(runs.createdAt), desc(sql`${runs}.rowid`))
        .get();
      const recovery = latest?.resumeContext?.runtimeRecovery as
        { state?: string; nextAttemptAt?: number; confirmedStopped?: boolean } | undefined;
      if (
        !latest ||
        recovery?.state !== 'PENDING' ||
        !recovery.confirmedStopped ||
        (recovery.nextAttemptAt ?? 0) > Date.now()
      )
        continue;
      if (
        this.projectManager.get(job.projectId).status !== 'ACTIVE' ||
        !this.runtimes.config(job.projectId).developerEnabled
      )
        continue;
      if (
        this.runtimes.config(job.projectId).runtimeStatus !== 'RUNNING' ||
        !this.runtimes.instances.has(job.projectId)
      )
        continue;
      this.recovering.add(job.id);
      try {
        await this.resume(job.projectId, job.id, false, true);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const transient =
          error instanceof RuntimeUnavailableError ||
          (error instanceof DomainError && ['STILL_ACTIVE', 'PROJECT_BUSY'].includes(error.code));
        this.db
          .update(runs)
          .set({
            resumeContext: {
              ...latest.resumeContext,
              runtimeRecovery: {
                ...recovery,
                state: transient ? 'PENDING' : 'BLOCKED',
                nextAttemptAt: Date.now() + 3000,
              },
            },
            updatedAt: Date.now(),
          })
          .where(eq(runs.id, latest.id))
          .run();
        this.db
          .update(jobs)
          .set({ error: `自动恢复未完成：${message}`, updatedAt: Date.now() })
          .where(eq(jobs.id, job.id))
          .run();
        emit(this.db, job.projectId, 'job.blocked', {
          jobId: job.id,
          runId: latest.id,
          error: message,
        });
      } finally {
        this.recovering.delete(job.id);
      }
    }
  }
  private pendingQuestion(job: Job) {
    const ticketId =
      job.jobType === 'TICKET' ? job.targetId : this.tasks.action(job.targetId).interactionTicketId;
    return ticketId ? this.tasks.ticket(ticketId).pendingQuestion : null;
  }
  private async queueAnsweredQuestions(projectId: string) {
    if (this.closing || this.projectManager.get(projectId).status !== 'ACTIVE') return;
    for (const job of this.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.projectId, projectId), eq(jobs.status, 'BLOCKED')))
      .all()) {
      const question = this.pendingQuestion(job);
      if (!question?.resolved || this.active.has(job.id)) continue;
      if (
        job.jobType === 'TICKET' &&
        this.tasks.ticket(job.targetId).executionAuthorization !== 'AUTHORIZED'
      )
        continue;
      const latest = this.db
        .select()
        .from(runs)
        .where(eq(runs.jobId, job.id))
        .orderBy(desc(runs.createdAt), desc(sql`${runs}.rowid`))
        .get();
      if (
        !latest ||
        latest.id !== question.runId ||
        latest.resumeContext?.answerResumeError === question.id
      )
        continue;
      // A live question resumes its existing Turn. Never stop another live Agent to recover an ended Turn.
      const live = this.db
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.projectId, projectId),
            inArray(runs.status, [
              'STARTING',
              'RUNNING',
              'WAITING_USER',
              'INTERRUPTING',
              'DEPLOYING',
            ]),
          ),
        )
        .get();
      if (live) continue;
      const owner = this.db
        .select()
        .from(projectClaims)
        .where(eq(projectClaims.projectId, projectId))
        .get();
      if (owner && owner.jobId !== job.id) continue;
      try {
        await this.resume(projectId, job.id);
      } catch (error) {
        if (error instanceof DomainError && ['PROJECT_BUSY', 'STILL_ACTIVE'].includes(error.code))
          continue;
        const reason = error instanceof Error ? error.message : String(error);
        this.db.transaction((tx) => {
          tx.update(jobs)
            .set({ error: '答复已保存，自动恢复未完成：' + reason, updatedAt: Date.now() })
            .where(eq(jobs.id, job.id))
            .run();
          tx.update(runs)
            .set({
              resumeContext: { ...latest.resumeContext, answerResumeError: question.id },
              updatedAt: Date.now(),
            })
            .where(eq(runs.id, latest.id))
            .run();
          emit(tx, projectId, 'ticket.answer_resume_failed', {
            ticketId:
              job.jobType === 'TICKET'
                ? job.targetId
                : this.tasks.action(job.targetId).interactionTicketId,
            jobId: job.id,
            runId: latest.id,
            questionId: question.id,
            reason,
          });
        });
      }
    }
  }
  private continueDiagnosis(
    job: Job,
    previous: Run,
    workspace: Workspace,
    report: ExecutionReport,
    snapshot: Awaited<ReturnType<typeof gitSnapshot>>,
    round: number,
    batchReason?: string,
  ): Run {
    const reason =
      batchReason ??
      (report.outcome === 'BLOCKED'
        ? '没有待用户答复的问题，继续定位并修复技术故障。'
        : report.diagnostics.length
          ? '复核失败原因并继续检查尚未解决的问题。'
          : '失败报告缺少诊断证据，继续定位具体原因。');
    const finished = requireValue(
      this.db.select().from(runs).where(eq(runs.id, previous.id)).get(),
      'Run',
    );
    const next = {
      id: id(),
      projectId: job.projectId,
      jobId: job.id,
      ticketId: previous.ticketId,
      role: previous.role,
      threadId: batchReason ? null : finished.threadId,
      workspaceId: workspace.id,
      planId: previous.planId,
      previousRunId: previous.id,
      status: 'STARTING',
      startedAt: Date.now(),
      resumeContext: {
        originalBaseCommit: workspace.baseCommit,
        startSnapshot: snapshot,
        diagnosticRound: round,
        ...(finished.resumeContext?.testPolicy
          ? { testPolicy: finished.resumeContext.testPolicy }
          : {}),
        automaticRecoveryAttempts: previous.resumeContext?.automaticRecoveryAttempts ?? 0,
      },
      ...stamp(),
    };
    this.db.transaction((tx) => {
      tx.update(runs)
        .set({
          status: 'CONTINUED',
          report: { ...report, git: snapshot, continuationReason: reason },
          updatedAt: Date.now(),
        })
        .where(eq(runs.id, previous.id))
        .run();
      tx.insert(runs).values(next).run();
      // Keep the same Job and writer ownership throughout the diagnostic continuation.
      tx.update(locks)
        .set({ holderRunId: next.id, leaseExpiresAt: Date.now() + 30000, updatedAt: Date.now() })
        .where(eq(locks.holderJobId, job.id))
        .run();
      tx.update(projectClaims).set({ runId: next.id }).where(eq(projectClaims.jobId, job.id)).run();
      emit(tx, job.projectId, 'job.diagnosing', {
        jobId: job.id,
        runId: next.id,
        previousRunId: previous.id,
        round,
        reason,
      });
    });
    return requireValue(this.db.select().from(runs).where(eq(runs.id, next.id)).get(), 'Run');
  }
  private async paused(job: Job, run: Run, workspace: Workspace) {
    const snapshot = await gitSnapshot(workspace.path),
      cancel = this.cancelling.has(job.id);
    this.db.transaction((tx) => {
      tx.update(runs)
        .set({
          status: 'INTERRUPTED',
          finishedAt: Date.now(),
          resumeContext: {
            ...tx.select().from(runs).where(eq(runs.id, run.id)).get()?.resumeContext,
            workspaceId: workspace.id,
            originalBaseCommit: workspace.baseCommit,
            snapshot,
            interruptionReason: cancel ? '用户取消' : '用户中断',
            maintenanceActionIds: [],
            resumeInstructions: '核验 HEAD 和工作区后从现有修改继续',
          },
          updatedAt: Date.now(),
        })
        .where(eq(runs.id, run.id))
        .run();
      tx.update(jobs)
        .set({
          status: cancel ? 'CANCELLED' : 'PAUSED',
          activeKey: cancel ? null : job.activeKey,
          updatedAt: Date.now(),
        })
        .where(eq(jobs.id, job.id))
        .run();
      if (job.jobType === 'TICKET')
        tx.update(tickets)
          .set({ status: cancel ? 'CANCELLED' : 'PAUSED', updatedAt: Date.now() })
          .where(eq(tickets.id, job.targetId))
          .run();
      else
        tx.update(actions)
          .set({ status: cancel ? 'CANCELLED' : 'PAUSED', updatedAt: Date.now() })
          .where(eq(actions.id, job.targetId))
          .run();
      this.release(tx, job);
      emit(tx, job.projectId, cancel ? 'queue.updated' : 'job.paused', { jobId: job.id });
    });
    this.cancelling.delete(job.id);
    if (
      !cancel &&
      job.jobType === 'TICKET' &&
      this.tasks.ticket(job.targetId).executionAuthorization === 'REQUIRES_APPROVAL'
    )
      this.tasks.returnToApproval(job.targetId);
  }
  async pause(projectId: string, jobId: string) {
    const job = this.tasks.job(jobId, projectId);
    if (['PAUSED', 'INTERRUPTING'].includes(job.status)) {
      // An explicit pause supersedes automatic continuation after maintenance.
      if (job.interruptedByJobId) {
        this.db
          .update(jobs)
          .set({ interruptedByJobId: null, updatedAt: Date.now() })
          .where(eq(jobs.id, jobId))
          .run();
        emit(this.db, projectId, 'queue.updated', { jobId });
      }
      return this.tasks.job(jobId);
    }
    if (job.status !== 'PENDING') return this.interrupt(projectId, jobId);
    return this.db.transaction((tx) => {
      tx.update(jobs)
        .set({ status: 'PAUSED', interruptedByJobId: null, updatedAt: Date.now() })
        .where(and(eq(jobs.id, jobId), eq(jobs.status, 'PENDING')))
        .run();
      const target = job.jobType === 'TICKET' ? tickets : actions;
      tx.update(target)
        .set({ status: 'PAUSED', updatedAt: Date.now() })
        .where(eq(target.id, job.targetId))
        .run();
      emit(tx, projectId, 'job.paused', { jobId, beforeExecution: true });
      return new Tasks(tx).job(jobId);
    });
  }
  async interrupt(projectId: string, jobId: string) {
    const job = this.tasks.job(jobId, projectId);
    if (!job.interruptible)
      throw new DomainError('NOT_INTERRUPTIBLE', '当前任务声明不可安全中断，将继续排队');
    if (job.status === 'INTERRUPTING') return job;
    if (!['RUNNING', 'CLAIMED', 'BLOCKED'].includes(job.status) || !this.active.has(jobId))
      throw new DomainError('NOT_RUNNING', '当前任务没有可中断的执行');
    const run = requireValue(
      this.db.select().from(runs).where(eq(runs.jobId, jobId)).orderBy(desc(runs.createdAt)).get(),
    );
    this.db
      .update(jobs)
      .set({ status: 'INTERRUPTING', updatedAt: Date.now() })
      .where(eq(jobs.id, jobId))
      .run();
    emit(this.db, projectId, 'job.interrupting', { jobId });
    if (run.status === 'DEPLOYING') {
      await this.deployments.interrupt(jobId);
      return this.tasks.job(jobId);
    }
    const runtime = this.runtimes.instances.get(projectId);
    if (run.turnId && run.threadId && runtime) {
      try {
        await runtime.interrupt(run.threadId, run.turnId);
      } catch (error) {
        this.db
          .update(jobs)
          .set({
            status: 'BLOCKED',
            error: `中断请求失败：${error instanceof Error ? error.message : error}`,
            updatedAt: Date.now(),
          })
          .where(eq(jobs.id, jobId))
          .run();
        emit(this.db, projectId, 'job.blocked', { jobId, error: '中断请求失败' });
        throw error;
      }
    }
    return this.tasks.job(jobId);
  }
  async cancel(projectId: string, jobId: string) {
    const job = this.tasks.job(jobId, projectId);
    if (['COMPLETED', 'CANCELLED'].includes(job.status)) return job;
    if (job.status === 'FAILED') {
      if (
        this.active.has(jobId) ||
        this.db.select().from(projectClaims).where(eq(projectClaims.jobId, jobId)).get() ||
        this.db.select().from(locks).where(eq(locks.holderJobId, jobId)).get()
      )
        throw new DomainError('STILL_ACTIVE', '执行尚未确认停止，请稍后重试取消');
      return this.tasks.cancelPending(jobId);
    }
    if (['PENDING', 'PAUSED'].includes(job.status)) return this.tasks.cancelPending(jobId);
    this.cancelling.add(jobId);
    try {
      return await this.interrupt(projectId, jobId);
    } catch (error) {
      this.cancelling.delete(jobId);
      throw error;
    }
  }
  async resume(
    projectId: string,
    jobId: string,
    confirmChanged = false,
    automatic = false,
  ): Promise<Job> {
    const existing = this.resuming.get(jobId);
    if (existing) return existing;
    const promise = this.resumeOnce(projectId, jobId, confirmChanged, automatic);
    this.resuming.set(jobId, promise);
    try {
      return await promise;
    } finally {
      this.resuming.delete(jobId);
    }
  }
  private async resumeOnce(
    projectId: string,
    jobId: string,
    confirmChanged = false,
    automatic = false,
  ) {
    const job = this.tasks.job(jobId, projectId);
    if (
      job.jobType === 'ACTION' &&
      job.status === 'FAILED' &&
      this.cleanup.superseded(job, this.tasks.action(job.targetId))
    )
      throw new DomainError(
        'SUPERSEDED_ACTION',
        '此任务失败后 Ticket 已验收，旧任务已失效。如需重新部署，请创建新任务。',
      );
    const question = this.pendingQuestion(job);
    if (question && !question.resolved)
      throw new DomainError('ANSWER_REQUIRED', '请先在 Ticket 中答复当前问题，再恢复任务');
    if (
      job.jobType === 'TICKET' &&
      this.tasks.ticket(job.targetId).executionAuthorization !== 'AUTHORIZED'
    )
      throw new DomainError('AUTHORIZATION_REQUIRED', '请先授权当前 Ticket');
    if (job.status === 'PENDING') return job;
    if (job.jobType === 'TICKET') {
      const dependency = new Dependencies(this.db).details(job.targetId);
      if (!dependency.ready || dependency.stale)
        throw new DomainError(
          'DEPENDENCY_NOT_READY',
          '上游尚未就绪或成果版本已更新，请先更新依赖成果并重新分析当前 Ticket',
        );
    }
    if (!['PAUSED', 'BLOCKED', 'FAILED'].includes(job.status))
      throw new DomainError('NOT_RESUMABLE', '只有暂停、受阻或失败任务可以恢复');
    const duplicate = this.db
      .select()
      .from(jobs)
      .where(eq(jobs.activeKey, `${job.jobType}:${job.targetId}`))
      .get();
    if (duplicate && duplicate.id !== job.id)
      throw new DomainError('TARGET_BUSY', '该任务已有另一个执行 Job');
    if (this.active.has(jobId)) throw new DomainError('STILL_ACTIVE', '原执行尚未结束，请先中断');
    const deployment = this.db
      .select()
      .from(deployments)
      .where(eq(deployments.jobId, jobId))
      .orderBy(desc(deployments.createdAt))
      .get();
    const lastRun = this.db
      .select()
      .from(runs)
      .where(eq(runs.jobId, jobId))
      .orderBy(desc(runs.createdAt))
      .get();
    // A queued task has no stopped execution or snapshot to review. Requeue it
    // without stopping a Runtime that may be serving another task in the project.
    if (!lastRun && job.status === 'PAUSED') {
      this.db.transaction((tx) => {
        tx.update(jobs)
          .set({ status: 'PENDING', updatedAt: Date.now() })
          .where(eq(jobs.id, jobId))
          .run();
        const target = job.jobType === 'TICKET' ? tickets : actions;
        tx.update(target)
          .set({ status: job.jobType === 'TICKET' ? 'QUEUED' : 'PENDING', updatedAt: Date.now() })
          .where(eq(target.id, job.targetId))
          .run();
        emit(tx, projectId, 'job.resumed', { jobId, beforeExecution: true });
      });
      void this.pump(projectId);
      return this.tasks.job(jobId);
    }
    if (
      job.jobType === 'ACTION' &&
      this.tasks.action(job.targetId).reviewBatch &&
      (job.status === 'FAILED' || deployment)
    ) {
      throw new DomainError('BATCH_RETRY', '请从集成验收面板重新选择成果并集成');
    }
    let syncOnResume = false;
    if (
      !automatic &&
      deployment?.stopConfirmed &&
      deployment.runId === lastRun?.id &&
      ['FAILED', 'INTERRUPTED'].includes(deployment.status)
    ) {
      // A deployment retry reuses an immutable result. If main moved, only a
      // new development run can validate and capture the integrated source.
      if (job.jobType === 'TICKET' && deployment.resultId) {
        const result = new Dependencies(this.db).result(deployment.resultId);
        try {
          await this.acceptances.mainline.assertContainsMain(projectId, result.commit);
        } catch (error) {
          if (!(error instanceof DomainError && error.code === 'MAINLINE_STALE')) throw error;
          syncOnResume = true;
        }
      }
      if (!syncOnResume) {
        const promise = this.restartDelivery(
          job,
          requireValue(lastRun),
          deployment.id,
          false,
        ).finally(() => this.active.delete(job.id));
        this.active.set(job.id, promise);
        void promise.catch(() => {});
        return this.tasks.job(job.id);
      }
    }
    if (
      this.db.select().from(projectClaims).where(eq(projectClaims.projectId, projectId)).get()
        ?.jobId !== jobId &&
      this.db.select().from(projectClaims).where(eq(projectClaims.projectId, projectId)).get()
    )
      throw new DomainError('PROJECT_BUSY', '项目正在执行其他写入任务');
    if (automatic) {
      const runtime = this.runtimes.instances.get(projectId);
      if (!runtime) throw new RuntimeUnavailableError('Runtime 尚未就绪');
      await runtime.checkHealth?.();
    } else await this.runtimes.stop(projectId);
    const previous = this.db
      .select()
      .from(runs)
      .where(eq(runs.jobId, jobId))
      .orderBy(desc(runs.createdAt))
      .get();
    const workspace = job.workspaceId
      ? this.db.select().from(workspaces).where(eq(workspaces.id, job.workspaceId)).get()
      : null;
    let current: Awaited<ReturnType<typeof gitSnapshot>> | null = null;
    if (workspace) current = await gitSnapshot(workspace.path);
    const recovery = previous?.resumeContext?.runtimeRecovery as
      { state?: string; confirmedStopped?: boolean } | undefined;
    if (automatic && (recovery?.state !== 'PENDING' || !recovery.confirmedStopped))
      throw new DomainError('RECOVERY_NOT_VERIFIED', '缺少自动恢复的停止核验记录');
    const recorded = previous?.resumeContext?.snapshot as typeof current | undefined;
    if (!recorded && !confirmChanged)
      throw new DomainError(
        'RECOVERY_REVIEW_REQUIRED',
        '没有可靠的停止快照，请查看 Diff 后确认恢复',
      );
    if (recorded && current && !sameSnapshot(recorded, current) && !confirmChanged)
      throw new DomainError(
        'WORKSPACE_CHANGED',
        '工作区在暂停后发生变化，请查看 Diff 并确认后恢复',
      );
    this.db.transaction((tx) => {
      if (previous)
        tx.update(runs)
          .set({
            resumeContext: {
              ...previous.resumeContext,
              confirmedSnapshot: current,
              syncOnResume,
              userConfirmedChanged: confirmChanged,
              ...(question?.resolved && question.runId === previous.id
                ? { answerResumeQuestionId: question.id }
                : {}),
              automaticRecoveryAttempts: automatic
                ? Number(previous.resumeContext?.automaticRecoveryAttempts ?? 0) + 1
                : 0,
              ...(recovery
                ? { runtimeRecovery: { ...recovery, state: automatic ? 'RESUMED' : 'MANUAL' } }
                : {}),
            },
            updatedAt: Date.now(),
          })
          .where(eq(runs.id, previous.id))
          .run();
      this.release(tx, job);
      tx.update(jobs)
        .set({
          status: 'PENDING',
          activeKey: `${job.jobType}:${job.targetId}`,
          error: null,
          retryCount: job.retryCount + 1,
          updatedAt: Date.now(),
        })
        .where(eq(jobs.id, jobId))
        .run();
      if (job.jobType === 'TICKET')
        tx.update(tickets)
          .set({ status: 'QUEUED', updatedAt: Date.now() })
          .where(eq(tickets.id, job.targetId))
          .run();
      else
        tx.update(actions)
          .set({ status: 'PENDING', updatedAt: Date.now() })
          .where(eq(actions.id, job.targetId))
          .run();
      emit(tx, projectId, automatic ? 'job.recovered' : 'job.resumed', {
        jobId,
        automatic,
        previousRunId: previous?.id,
      });
    });
    this.pump(projectId);
    return this.tasks.job(jobId);
  }
  async preempt(projectId: string, actionId: string) {
    const action = this.tasks.action(actionId),
      urgent = this.db
        .select()
        .from(jobs)
        .where(eq(jobs.activeKey, `ACTION:${actionId}`))
        .get();
    if (!urgent || action.projectId !== projectId) return;
    const claim = this.db
      .select()
      .from(projectClaims)
      .where(eq(projectClaims.projectId, projectId))
      .get();
    if (!claim || claim.jobId === urgent.id) return;
    const current = this.tasks.job(claim.jobId);
    if (!current.interruptible) {
      emit(this.db, projectId, 'queue.updated', {
        jobId: urgent.id,
        note: '当前任务不可中断，维护任务继续排队',
      });
      return;
    }
    this.db
      .update(jobs)
      .set({ priority: 100, updatedAt: Date.now() })
      .where(eq(jobs.id, urgent.id))
      .run();
    this.db
      .update(jobs)
      .set({ interruptedByJobId: urgent.id, updatedAt: Date.now() })
      .where(eq(jobs.id, current.id))
      .run();
    await this.interrupt(projectId, current.id);
  }
  private async resumeInterruptedBy(jobId: string) {
    const paused = this.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.interruptedByJobId, jobId), eq(jobs.status, 'PAUSED')))
      .all();
    const maintenance = this.tasks.job(jobId),
      maintenanceRun = this.db
        .select()
        .from(runs)
        .where(eq(runs.jobId, jobId))
        .orderBy(desc(runs.createdAt))
        .get();
    for (const job of paused) {
      try {
        const previous = this.db
          .select()
          .from(runs)
          .where(eq(runs.jobId, job.id))
          .orderBy(desc(runs.createdAt))
          .get();
        if (previous && job.workspaceId === maintenance.workspaceId) {
          const expected = previous.resumeContext?.snapshot,
            started = maintenanceRun?.resumeContext?.startSnapshot;
          if (!expected || !sameSnapshot(expected, started))
            throw new Error('维护前的工作区与暂停快照不一致，请核对 Diff 后恢复');
          const workspace = requireValue(
            this.db.select().from(workspaces).where(eq(workspaces.id, job.workspaceId!)).get(),
          );
          const snapshot = await gitSnapshot(workspace.path);
          this.db
            .update(runs)
            .set({
              resumeContext: {
                ...previous.resumeContext,
                preMaintenanceSnapshot: expected,
                snapshot,
                maintenanceActionIds: [maintenance.targetId],
                maintenanceSummary: maintenanceRun?.report?.summary ?? maintenanceRun?.output ?? '',
              },
              updatedAt: Date.now(),
            })
            .where(eq(runs.id, previous.id))
            .run();
        }
        await this.resume(job.projectId, job.id);
      } catch (error) {
        this.db
          .update(jobs)
          .set({
            status: 'BLOCKED',
            error: error instanceof Error ? error.message : String(error),
            updatedAt: Date.now(),
          })
          .where(eq(jobs.id, job.id))
          .run();
        if (job.jobType === 'TICKET')
          this.db
            .update(tickets)
            .set({ status: 'BLOCKED', updatedAt: Date.now() })
            .where(eq(tickets.id, job.targetId))
            .run();
        emit(this.db, job.projectId, 'job.blocked', {
          jobId: job.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  async diff(ticketId: string) {
    const ticket = this.tasks.ticket(ticketId);
    const workspace = this.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.ticketId, ticketId))
      .orderBy(desc(workspaces.createdAt))
      .get();
    if (workspace && workspace.resourceStatus !== 'ACTIVE') {
      const resultId = workspace.cleanupResultId ?? ticket.currentResultId;
      const result = resultId
        ? this.db.select().from(ticketResults).where(eq(ticketResults.id, resultId)).get()
        : null;
      if (!result || result.ticketId !== ticket.id)
        throw new DomainError('RESULT_UNAVAILABLE', '工作区已回收，历史成果暂不可用');
      return {
        workspace,
        diff: await workspaceDiff(
          this.projectManager.get(ticket.projectId).repositoryPath,
          workspace.baseCommit,
          result.commit,
        ),
        ticketId: ticket.id,
        source: 'FIXED_RESULT',
        resultId: result.id,
      };
    }
    return {
      workspace,
      diff: workspace ? await workspaceDiff(workspace.path, workspace.baseCommit) : '',
      ticketId: ticket.id,
      source: 'WORKSPACE',
    };
  }
  async close() {
    this.closing = true;
    await Promise.allSettled(this.pumps);
    await this.deployments.close();
    await this.runtimes.close();
    await Promise.allSettled(this.active.values());
  }
}
