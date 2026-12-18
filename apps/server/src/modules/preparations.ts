import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  actions,
  jobs,
  projects,
  tickets,
  ticketResults,
  workspaces,
  type Db,
} from '@workbench/database';
import { DomainError, emit, id, requireValue, stamp } from '@workbench/core';
import {
  preparationInput,
  regressionScopeLabels,
  type PreparationInput,
  type IntegrationPreparationContext,
} from '@workbench/shared';
import { resolve } from 'node:path';
import {
  addWorktree,
  freezeWorkingCopy,
  git,
  gitSnapshot,
  snapshotHash,
} from '../infrastructure/git.js';
import { replay, ticketSubject } from './git-history.js';
import { Tasks } from './tasks.js';
import { Dependencies } from './dependencies.js';

export class Preparations {
  constructor(
    readonly db: Db,
    readonly root: string,
    readonly tasks: Tasks,
  ) {}
  async request(ticketId: string, rawInput: PreparationInput) {
    const input = preparationInput.parse(rawInput);
    const ticket = this.tasks.ticket(ticketId);
    if (ticket.purpose !== 'DEVELOPMENT' || !['REVIEW', 'DONE'].includes(ticket.status))
      throw new DomainError('INVALID_STATE', '只有待验收或已验收的研发成果可以重新验证');
    if ((ticket.currentResultId ?? null) !== input.resultId)
      throw new DomainError('RESULT_CHANGED', '成果已更新，请刷新后重试');
    if (!input.resultId && !input.includeChanges)
      throw new DomainError('RESULT_REQUIRED', '历史成果缺少固定提交，请先核对并重新验证工作区');
    const source = this.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.ticketId, ticketId))
      .orderBy(desc(workspaces.createdAt))
      .get();
    if (input.includeChanges) {
      if (!source || source.resourceStatus !== 'ACTIVE')
        throw new DomainError('WORKSPACE_CLEANED', '原工作区不可用，不能恢复后续修改');
      if (
        !input.workspaceHash ||
        snapshotHash(await gitSnapshot(source.path)) !== input.workspaceHash
      )
        throw new DomainError('WORKSPACE_CHANGED', '工作区已变化，请刷新差异后重试');
    }
    const state = new Dependencies(this.db).state(ticketId);
    if (!state.ready) throw new DomainError('DEPENDENCY_CHANGED', state.reasons.join('；'));
    return this.db.transaction(
      (tx) => {
        const active = tx
          .select()
          .from(actions)
          .where(
            and(
              eq(actions.projectId, ticket.projectId),
              inArray(actions.status, [
                'PENDING',
                'CLAIMED',
                'RUNNING',
                'BLOCKED',
                'PAUSED',
                'INTERRUPTING',
              ]),
            ),
          )
          .all()
          .find((a) => a.integrationContext?.ticketId === ticketId);
        if (active) {
          const context = active.integrationContext!;
          if (
            context.resultId === input.resultId &&
            context.includeChanges === input.includeChanges &&
            (!input.includeChanges || context.workspaceHash === input.workspaceHash)
          ) {
            if (active.testScope !== input.testScope)
              throw new DomainError(
                'PREPARATION_SCOPE_CHANGED',
                '已有同步任务的回归范围已锁定，请先完成或取消原任务，再选择新的范围',
              );
            return active;
          }
          throw new DomainError('PREPARATION_BUSY', '该 Ticket 已有重新验证任务，请先完成或取消');
        }
        if (
          tx
            .select()
            .from(jobs)
            .where(eq(jobs.activeKey, `TICKET:${ticketId}`))
            .get()
        )
          throw new DomainError('JOB_ACTIVE', 'Ticket 仍有任务执行中');
        const context: IntegrationPreparationContext = {
          ticketId,
          resultId: input.resultId,
          sourceWorkspaceId: source?.id ?? null,
          includeChanges: input.includeChanges,
          workspaceHash: input.workspaceHash ?? null,
        };
        const action = new Tasks(tx).createAction(ticket.projectId, {
          type: 'MAINTENANCE',
          executionMode: 'ISOLATED_WRITE',
          testScope: input.testScope,
          description: `为 T-${ticketId.slice(0, 8).toUpperCase()} 在当前独立工作区同步最新默认分支${input.includeChanges ? '并纳入用户预览的工作区修改' : '，仅使用固定成果，不收集原工作区后续修改'}。解决冲突并保留双方功能。用户选择的回归范围：${regressionScopeLabels[input.testScope]}（${input.testScope}）。${input.testScope === 'NONE' ? '不运行回归测试，如实报告未回归；仍须完成合并、冲突、依赖和版本完整性检查。' : '仅按用户选择的范围执行回归并报告实际覆盖。'}不要修改默认分支；Backend 会保存新成果并按项目配置执行必需的构建和站点验证，成功后返回待验收。`,
        });
        tx.update(actions)
          .set({ integrationContext: context })
          .where(eq(actions.id, action.id))
          .run();
        emit(tx, ticket.projectId, 'ticket.preparation_queued', { ticketId, actionId: action.id });
        queueMicrotask(() => this.tasks.onQueued?.(ticket.projectId));
        return new Tasks(tx).action(action.id);
      },
      { behavior: 'immediate' },
    );
  }
  async workspace(actionId: string) {
    let action = this.tasks.action(actionId),
      context = requireValue(action.integrationContext);
    const ticket = this.tasks.ticket(context.ticketId);
    if (
      (ticket.currentResultId ?? null) !== context.resultId ||
      !['REVIEW', 'DONE'].includes(ticket.status)
    )
      throw new DomainError('RESULT_CHANGED', '准备任务绑定的成果已变化');
    const project = requireValue(
      this.db.select().from(projects).where(eq(projects.id, ticket.projectId)).get(),
    );
    const dependencies = new Dependencies(this.db),
      state = dependencies.state(ticket.id);
    if (!state.ready) throw new DomainError('DEPENDENCY_CHANGED', state.reasons.join('；'));
    if (!context.sourceCommit) {
      let sourceCommit: string;
      if (context.includeChanges) {
        const source = requireValue(
          this.db
            .select()
            .from(workspaces)
            .where(eq(workspaces.id, requireValue(context.sourceWorkspaceId)))
            .get(),
        );
        if (source.resourceStatus !== 'ACTIVE')
          throw new DomainError('WORKSPACE_CLEANED', '原工作区已不可用');
        sourceCommit = await freezeWorkingCopy(
          source.path,
          requireValue(context.workspaceHash),
          context.resultId ? dependencies.result(context.resultId).commit : undefined,
        );
      } else sourceCommit = dependencies.result(requireValue(context.resultId)).commit;
      const mainCommit = await git(project.repositoryPath, [
        'rev-parse',
        `refs/heads/${project.defaultBranch}^{commit}`,
      ]);
      await git(project.repositoryPath, [
        'update-ref',
        `refs/workbench/preparations/${actionId}`,
        sourceCommit,
      ]);
      const rebased =
        !context.includeChanges && !Object.keys(state.inputs).length
          ? await replay(project.repositoryPath, sourceCommit, mainCommit)
          : undefined;
      if (rebased)
        await git(project.repositoryPath, [
          'update-ref',
          'refs/workbench/preparations/' + actionId,
          rebased.commit,
          sourceCommit,
        ]);
      context = { ...context, sourceCommit, mainCommit, rebasedCommit: rebased?.commit };
      this.db
        .update(actions)
        .set({ integrationContext: context })
        .where(eq(actions.id, actionId))
        .run();
    }
    const path = resolve(
        this.root,
        'workspaces',
        ticket.projectId,
        `${ticket.id}-integration-${action.id}`,
      ),
      branch = `workbench/integration-${action.id}`;
    const existing = this.db.select().from(workspaces).where(eq(workspaces.path, path)).get();
    if (existing) {
      if (
        existing.ticketId !== ticket.id ||
        existing.resourceStatus !== 'ACTIVE' ||
        (await git(path, ['symbolic-ref', '--short', 'HEAD'])) !== branch
      )
        throw new DomainError('WORKSPACE_CHANGED', '恢复的集成工作区与任务不一致');
      return existing;
    }
    // An interrupted setup can leave an existing registered worktree. Reuse only
    // this action's exact branch/path; never reset its conflict resolutions.
    const registered = await git(project.repositoryPath, ['worktree', 'list', '--porcelain', '-z']);
    if (!registered.split('\0').includes(`worktree ${path}`))
      await addWorktree(
        project.repositoryPath,
        path,
        branch,
        context.rebasedCommit ?? requireValue(context.sourceCommit),
      );
    if ((await git(path, ['symbolic-ref', '--short', 'HEAD'])) !== branch)
      throw new DomainError('WORKSPACE_CHANGED', '集成工作区分支与任务不一致');
    const mainCommit = requireValue(context.mainCommit);
    try {
      await git(
        path,
        [
          'merge',
          '--no-edit',
          '--ff',
          '-m',
          '同步主分支，保留 ' + ticketSubject(ticket.id, ticket.title),
          mainCommit,
        ],
        undefined,
        {
          GIT_AUTHOR_NAME: 'Workbench',
          GIT_AUTHOR_EMAIL: 'workbench@localhost',
          GIT_COMMITTER_NAME: 'Workbench',
          GIT_COMMITTER_EMAIL: 'workbench@localhost',
        },
      );
    } catch (error) {
      if (!(await git(path, ['ls-files', '--unmerged']))) throw error;
    }
    await dependencies.mergeInputs(path, state.inputs);
    const workspace = {
      id: id(),
      projectId: project.id,
      ticketId: ticket.id,
      path,
      branch,
      baseCommit: context.rebasedCommit ?? requireValue(context.sourceCommit),
      kind: 'WORKTREE',
      resourceStatus: 'ACTIVE' as const,
      cleanupReason: null,
      cleanupCheckedAt: null,
      cleanedAt: null,
      cleanupResultId: null,
      cleanupEvidence: null,
      dependencyInputs: state.inputs,
      ...stamp(),
    };
    this.db.insert(workspaces).values(workspace).run();
    return workspace;
  }
}
