import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import {
  actions,
  deployments,
  jobs,
  projects,
  resourceCleanupClaims,
  ticketAcceptances,
  tickets,
  ticketResults,
  workspaces,
  type Db,
} from '@workbench/database';
import { DomainError, emit, id, requireValue, stamp } from '@workbench/core';
import { type TestScope, type Workspace, type Job, type Run } from '@workbench/shared';
import { resolve } from 'node:path';
import { addWorktree, git, gitSnapshot, sameSnapshot } from '../infrastructure/git.js';
import { Dependencies } from './dependencies.js';
import { Tasks } from './tasks.js';
import type { Acceptances } from './acceptances.js';
import type { Deployments } from './deployments.js';

type Inputs = Record<string, string>;
const label = (key: string) => 'T-' + key.slice(0, 8).toUpperCase();
const active = ['PENDING', 'CLAIMED', 'RUNNING', 'PAUSED', 'BLOCKED', 'INTERRUPTING'] as const;
export class BatchReview {
  constructor(
    readonly db: Db,
    readonly root: string,
    readonly tasks: Tasks,
    readonly acceptance: Acceptances,
    readonly deployment: Deployments,
  ) {}
  project(projectId: string) {
    return requireValue(
      this.db.select().from(projects).where(eq(projects.id, projectId)).get(),
      '项目',
    );
  }
  candidates(projectId: string) {
    return this.db
      .select()
      .from(tickets)
      .where(
        and(
          eq(tickets.projectId, projectId),
          eq(tickets.status, 'REVIEW'),
          eq(tickets.purpose, 'DEVELOPMENT'),
          isNotNull(tickets.currentResultId),
        ),
      )
      .orderBy(asc(tickets.updatedAt), asc(tickets.id))
      .all();
  }
  private waiting(projectId: string) {
    return this.db
      .select()
      .from(jobs)
      .where(
        and(eq(jobs.projectId, projectId), eq(jobs.status, 'PENDING'), eq(jobs.jobType, 'TICKET')),
      )
      .all()
      .some((j) => new Dependencies(this.db).state(j.targetId).ready);
  }
  defer(projectId: string, ticketId: string) {
    const p = this.project(projectId);
    if (p.deploymentMode === 'NONE') return false;
    if (p.reviewLockId || this.pending(projectId)) return true;
    return (
      !!p.reviewBatchSize &&
      (this.waiting(projectId) || this.candidates(projectId).some((t) => t.id !== ticketId))
    );
  }
  private pending(projectId: string) {
    return this.db
      .select()
      .from(actions)
      .where(
        and(
          eq(actions.projectId, projectId),
          isNotNull(actions.reviewBatch),
          inArray(actions.status, [...active]),
        ),
      )
      .get();
  }
  validate(projectId: string, inputs: Inputs) {
    const deps = new Dependencies(this.db);
    if (!Object.keys(inputs).length) throw new DomainError('EMPTY_BATCH', '请选择待验收的 Ticket');
    for (const [key, rid] of Object.entries(inputs)) {
      const ticket = this.tasks.ticket(key);
      const result = deps.result(rid);
      if (
        ticket.projectId !== projectId ||
        ticket.purpose !== 'DEVELOPMENT' ||
        ticket.status !== 'REVIEW' ||
        ticket.currentResultId !== rid ||
        result.ticketId !== key ||
        result.projectId !== projectId
      )
        throw new DomainError('RESULT_CHANGED', label(key) + ' 成果或状态已变化，请刷新并重新集成');
      const state = deps.details(key);
      if (!state.ready || state.stale)
        throw new DomainError('STALE_INPUT', label(key) + ' 的依赖已变化，请先更新依赖');
      for (const [parent, version] of Object.entries({ ...state.inputs, ...result.inputs })) {
        const upstream = this.tasks.ticket(parent);
        if (
          upstream.currentResultId !== version ||
          (upstream.status !== 'DONE' && inputs[parent] !== version)
        )
          throw new DomainError(
            'DEPENDENCY_REQUIRED',
            label(key) + ' 需要同时选择 ' + label(parent),
          );
      }
    }
  }
  schedule(projectId: string) {
    const p = this.project(projectId);
    if (
      p.deploymentMode === 'NONE' ||
      p.reviewLockId ||
      p.acceptingBatchId ||
      p.status !== 'ACTIVE'
    )
      return;
    if (
      !this.db
        .select({ id: tickets.id })
        .from(tickets)
        .where(
          and(
            eq(tickets.projectId, projectId),
            eq(tickets.status, 'REVIEW'),
            eq(tickets.needsBatch, true),
          ),
        )
        .get()
    )
      return;
    if (this.pending(projectId)) return;
    const items = this.candidates(projectId);
    const deps = new Dependencies(this.db);
    const valid = items.filter((t) => {
      const state = deps.details(t.id);
      return state.ready && !state.stale;
    });
    const count = valid.filter((t) => t.needsBatch).length;
    if (!count || (count < p.reviewBatchSize && this.waiting(projectId))) return;
    const scope = valid.some((t) => t.testScope === 'TARGETED' || t.testScope === 'FULL')
      ? 'TARGETED'
      : valid.some((t) => t.testScope === 'MINIMAL')
        ? 'MINIMAL'
        : 'NONE';
    this.request(
      projectId,
      Object.fromEntries(valid.map((t) => [t.id, t.currentResultId!])),
      scope,
      false,
    );
  }
  // The first parent pins main. All other parents must match the failed
  // batch exactly, without introducing history from an unrelated branch.
  private async checkResolution(projectId: string, inputs: Inputs, commit: string, base: string) {
    const p = this.project(projectId);
    const parents = (
      await git(p.repositoryPath, ['--no-replace-objects', 'show', '-s', '--format=%P', commit])
    ).split(' ');
    const deps = new Dependencies(this.db);
    const expected = [
      ...new Set(Object.values(inputs).map((rid) => deps.result(rid).commit)),
    ].filter((c) => c !== base);
    if (
      parents.shift() !== base ||
      !expected.length ||
      parents.sort().join(' ') !== expected.sort().join(' ')
    )
      throw new DomainError(
        'BATCH_PARENTS',
        '冲突解决提交必须以最新主分支为第一父提交，并且只包含本批次的全部固定成果',
      );
  }
  async retryResolved(
    projectId: string,
    failedActionId: string,
    commit: string,
    validationNotes = '',
  ) {
    const failed = this.tasks.action(failedActionId);
    if (
      failed.projectId !== projectId ||
      failed.status !== 'FAILED' ||
      !failed.reviewBatch ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)
    )
      throw new DomainError('INVALID_BATCH', '请选择本项目失败的集成任务和完整提交号');
    const p = this.project(projectId);
    const base = await git(p.repositoryPath, [
      'rev-parse',
      '--verify',
      'refs/heads/' + p.defaultBranch,
    ]);
    const { inputs } = failed.reviewBatch;
    await this.checkResolution(projectId, inputs, commit, base);
    if (this.project(projectId).reviewLockId)
      throw new DomainError('REVIEW_LOCKED', '请先解除验收锁定');
    return this.request(
      projectId,
      inputs,
      failed.testScope === 'FULL' ? 'FULL' : 'TARGETED',
      true,
      { failedActionId, commit },
      validationNotes,
    );
  }
  request(
    projectId: string,
    inputs: Inputs,
    scope: TestScope,
    manual = true,
    resolution?: { failedActionId: string; commit: string },
    validationNotes = '',
  ) {
    const p = this.project(projectId);
    if (p.status !== 'ACTIVE' || p.deploymentMode === 'NONE')
      throw new DomainError('INVALID_PROJECT', '请启用项目和本地部署');
    if (this.pending(projectId) || p.acceptingBatchId || (!manual && p.reviewLockId))
      throw new DomainError('BATCH_BUSY', '已有集成任务或验收正在进行');
    this.validate(projectId, inputs);
    const ids = Object.keys(inputs);
    const action = this.db.transaction((tx) => {
      const a = new Tasks(tx).createAction(projectId, {
        type: 'MAINTENANCE',
        executionMode: 'ISOLATED_WRITE',
        priority: 100,
        testScope: scope,
        description:
          '集成验收 ' +
          ids.map(label).join('、') +
          (resolution ? '，已人工处理合并冲突，请重点验证冲突文件和组合效果' : '') +
          '。系统已在独立工作区合并所选固定成果。只验证组合后的交互和受影响模块，按所选范围检查，不改源码、不重复单项已通过的检查、不自行发布。' +
          (validationNotes ? '\n验证说明：' + validationNotes : ''),
      });
      tx.update(actions)
        .set({ reviewBatch: { inputs, manual, resolution }, validationOnly: true })
        .where(eq(actions.id, a.id))
        .run();
      // Consume this trigger once. Failures are visible and require explicit retry.
      tx.update(tickets).set({ needsBatch: false }).where(inArray(tickets.id, ids)).run();
      return a;
    });
    this.tasks.onQueued?.(projectId);
    return action;
  }
  async workspace(actionId: string) {
    const a = this.tasks.action(actionId),
      batch = requireValue(a.reviewBatch),
      p = this.project(a.projectId);
    this.validate(p.id, batch.inputs);
    if (p.reviewLockId && !batch.manual)
      throw new DomainError('REVIEW_LOCKED', '当前验收版本已锁定');
    const path = resolve(this.root, 'workspaces', p.id, 'batch-' + actionId),
      branch = 'workbench/batch-' + actionId;
    const base = await addWorktree(p.repositoryPath, path, branch, 'refs/heads/' + p.defaultBranch);
    try {
      const deps = new Dependencies(this.db);
      if (batch.resolution) {
        await this.checkResolution(p.id, batch.inputs, batch.resolution.commit, base);
        await git(path, [
          '-c',
          'core.hooksPath=/dev/null',
          'merge',
          '--ff-only',
          '--no-edit',
          batch.resolution.commit,
        ]);
        if ((await git(path, ['rev-parse', 'HEAD'])) !== batch.resolution.commit)
          throw new DomainError('BATCH_CHANGED', '冲突解决提交已变化');
      }
      const included: string[] = [];
      for (const [key, rid] of Object.entries(batch.inputs)) {
        await deps.mergeInputs(path, { [key]: rid });
        const conflicts = await git(path, ['diff', '--name-only', '--diff-filter=U']);
        if (conflicts)
          throw new DomainError(
            'BATCH_CONFLICT',
            label(key) +
              ' 与 ' +
              [p.defaultBranch, ...included].join('、') +
              ' 合并冲突，涉及 ' +
              conflicts.slice(0, 600) +
              '。请排除冲突项后重新集成。',
          );
        included.push(label(key));
      }
      const commit = await git(path, ['rev-parse', 'HEAD']);
      const workspace = {
        id: id(),
        projectId: p.id,
        path,
        branch,
        baseCommit: commit,
        kind: 'WORKTREE',
        ...stamp(),
      };
      this.db.transaction((tx) => {
        tx.insert(workspaces).values(workspace).run();
        tx.update(actions)
          .set({ reviewBatch: { ...batch, base, commit } })
          .where(eq(actions.id, a.id))
          .run();
      });
      return requireValue(
        this.db.select().from(workspaces).where(eq(workspaces.id, workspace.id)).get(),
      );
    } catch (e) {
      // This worktree was created exclusively above and has never been handed to a user or agent.
      await git(p.repositoryPath, ['worktree', 'remove', '--force', path]);
      await git(p.repositoryPath, ['branch', '-D', branch]);
      throw e;
    }
  }
  async publish(job: Job, run: Run, w: Workspace) {
    const a = this.tasks.action(job.targetId),
      batch = requireValue(a.reviewBatch);
    this.validate(job.projectId, batch.inputs);
    const snapshot = await gitSnapshot(w.path);
    if (
      !batch.commit ||
      snapshot.head !== batch.commit ||
      snapshot.status ||
      (await git(w.path, ['symbolic-ref', '--short', 'HEAD'])) !== w.branch
    )
      throw new DomainError('BATCH_CHANGED', '集成工作区有额外修改，请重新集成');
    await this.acceptance.mainline.assertContainsMain(job.projectId, batch.commit);
    // Deployment recipes need a source result. Keep this separate from every
    // ticket's currentResultId, including the first member used by the manifest.
    const ticketId = Object.keys(batch.inputs)[0]!;
    const result = {
      id: id(),
      projectId: job.projectId,
      runId: run.id,
      ticketId,
      workspaceId: w.id,
      commit: batch.commit,
      snapshot,
      inputs: batch.inputs,
      ...stamp(),
    };
    await git(w.path, ['update-ref', 'refs/workbench/results/' + result.id, batch.commit]);
    this.db.insert(ticketResults).values(result).run();
    await this.deployment.execute({
      projectId: job.projectId,
      jobId: job.id,
      runId: run.id,
      ticketId,
      workspaceId: w.id,
      resultId: result.id,
      batchActionId: a.id,
    });
    if (!sameSnapshot(snapshot, await gitSnapshot(w.path)))
      throw new DomainError('BATCH_CHANGED', '构建改变了集成源码，请重新集成');
  }
  async dispose(actionId: string, w: Workspace) {
    const p = this.project(w.projectId);
    if (
      w.path !== resolve(this.root, 'workspaces', p.id, 'batch-' + actionId) ||
      w.branch !== 'workbench/batch-' + actionId
    )
      return;
    if (
      (await git(w.path, ['status', '--porcelain'])) ||
      (await git(w.path, ['rev-parse', 'HEAD'])) !== w.baseCommit ||
      (await git(w.path, ['symbolic-ref', '--short', 'HEAD'])) !== w.branch
    )
      return;
    await git(p.repositoryPath, ['worktree', 'remove', w.path]);
    await git(p.repositoryPath, ['update-ref', '-d', 'refs/heads/' + w.branch, w.baseCommit]);
    this.db
      .update(workspaces)
      .set({ resourceStatus: 'CLEANED', cleanedAt: Date.now() })
      .where(eq(workspaces.id, w.id))
      .run();
  }
  lock(projectId: string, deploymentId: string, locked: boolean) {
    const p = this.project(projectId);
    if (p.currentDeploymentId !== deploymentId || p.acceptingBatchId)
      throw new DomainError('DEPLOYMENT_CHANGED', '生效版本已变化，请刷新');
    if (
      locked &&
      (this.pending(projectId) ||
        this.db
          .select()
          .from(deployments)
          .where(and(eq(deployments.projectId, projectId), eq(deployments.status, 'RUNNING')))
          .get())
    )
      throw new DomainError('BATCH_BUSY', '正在部署，请完成后再锁定');
    this.db
      .update(projects)
      .set({ reviewLockId: locked ? deploymentId : null })
      .where(eq(projects.id, projectId))
      .run();
    emit(this.db, projectId, 'project.updated', { projectId });
    if (!locked) this.tasks.onQueued?.(projectId);
  }
  async accept(projectId: string, deploymentId: string) {
    const project = this.project(projectId);
    const d = this.deployment.get(deploymentId);
    if (d.projectId !== projectId || !d.batchActionId || d.status !== 'READY')
      throw new DomainError('INVALID_BATCH', '集成版本不可用');
    const action = this.tasks.action(d.batchActionId),
      batch = requireValue(action.reviewBatch);
    if (batch.acceptedAt) return batch;
    const commit = requireValue(batch.commit),
      base = requireValue(batch.base);
    const check = () => {
      const p = this.project(projectId);
      if (
        p.status !== 'ACTIVE' ||
        p.defaultBranch !== project.defaultBranch ||
        p.currentDeploymentId !== d.id ||
        action.status !== 'COMPLETED' ||
        !d.resultId ||
        new Dependencies(this.db).result(d.resultId).commit !== commit
      )
        throw new DomainError('DEPLOYMENT_CHANGED', '请确认当前生效的集成版本');
      this.validate(projectId, batch.inputs);
    };
    check();
    if (
      this.acceptance.registering(projectId) ||
      this.pending(projectId) ||
      this.db
        .select()
        .from(resourceCleanupClaims)
        .where(eq(resourceCleanupClaims.projectId, projectId))
        .get() ||
      this.db
        .select()
        .from(ticketAcceptances)
        .where(
          and(eq(ticketAcceptances.projectId, projectId), eq(ticketAcceptances.status, 'PENDING')),
        )
        .get() ||
      this.db
        .select()
        .from(deployments)
        .where(and(eq(deployments.projectId, projectId), eq(deployments.status, 'RUNNING')))
        .get()
    )
      throw new DomainError('PROJECT_BUSY', '项目正在发布、验收或清理，请稍后重试');
    this.db
      .update(projects)
      .set({ acceptingBatchId: action.id })
      .where(eq(projects.id, projectId))
      .run();
    try {
      const records: {
        ticketId: string;
        resultId: string;
        commit: string;
        inputs: Inputs;
        ref: string;
      }[] = [];
      for (const [ticketId, resultId] of Object.entries(batch.inputs)) {
        const result = new Dependencies(this.db).result(resultId);
        const ref = 'refs/heads/workbench/accepted/' + ticketId + '/' + resultId;
        if (
          !(await this.acceptance.mainline.ancestor(project.repositoryPath, result.commit, commit))
        )
          throw new DomainError('INCOMPLETE_BATCH', '集成提交缺少 ' + label(ticketId));
        const existing = await git(project.repositoryPath, ['rev-parse', '--verify', ref]).catch(
          () => null,
        );
        if (existing && existing !== result.commit)
          throw new DomainError('REF_CHANGED', '验收分支已改变');
        records.push({ ticketId, resultId, commit: result.commit, inputs: result.inputs, ref });
      }
      await this.acceptance.mainline.mergeBatch(projectId, base, commit, check, async () => {
        for (const r of records) {
          if (
            (await git(project.repositoryPath, ['rev-parse', '--verify', r.ref]).catch(
              () => null,
            )) !== r.commit
          )
            await git(project.repositoryPath, [
              '-c',
              'core.hooksPath=/dev/null',
              'update-ref',
              r.ref,
              r.commit,
              '0'.repeat(r.commit.length),
            ]);
        }
      });
      this.db.transaction((tx) => {
        check();
        for (const r of records) {
          const values = {
            ...r,
            projectId,
            deploymentId,
            unacceptedInputs: [],
            acceptedBy: 'LOCAL_USER',
            status: 'COMPLETED' as const,
            finishedAt: Date.now(),
            error: null,
          };
          tx.insert(ticketAcceptances)
            .values({ id: id(), ...stamp(), ...values })
            .onConflictDoUpdate({
              target: [ticketAcceptances.ticketId, ticketAcceptances.resultId],
              set: { ...values, updatedAt: Date.now() },
            })
            .run();
          tx.update(tickets)
            .set({ status: 'DONE', needsBatch: false, updatedAt: Date.now() })
            .where(eq(tickets.id, r.ticketId))
            .run();
          emit(tx, projectId, 'ticket.updated', {
            ticketId: r.ticketId,
            status: 'DONE',
            resultId: r.resultId,
            deploymentId,
          });
        }
        tx.update(actions)
          .set({ reviewBatch: { ...batch, acceptedAt: Date.now() } })
          .where(eq(actions.id, action.id))
          .run();
        tx.update(projects)
          .set({ reviewLockId: null, updatedAt: Date.now() })
          .where(eq(projects.id, projectId))
          .run();
      });
      return this.tasks.action(action.id).reviewBatch;
    } finally {
      this.db
        .update(projects)
        .set({ acceptingBatchId: null })
        .where(eq(projects.id, projectId))
        .run();
      this.tasks.onQueued?.(projectId);
    }
  }
}
