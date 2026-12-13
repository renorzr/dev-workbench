import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  actions,
  jobs,
  runs,
  workspaces,
  resourceCleanupClaims,
  type Db,
} from '@workbench/database';
import { DomainError, requireValue } from '@workbench/core';
import { z } from 'zod';
import { git, gitSnapshot, snapshotHash } from '../infrastructure/git.js';
import { Tasks } from './tasks.js';

export class ActionValidation {
  constructor(
    readonly db: Db,
    readonly tasks: Tasks,
  ) {}
  private source(actionId: string) {
    const action = this.tasks.action(actionId);
    if (!['COMPLETED', 'FAILED', 'CANCELLED'].includes(action.status))
      throw new DomainError('ACTION_ACTIVE', '请等待原 Action 结束后再补测');
    if (action.deploymentOnly || action.validationOnly)
      throw new DomainError(
        'INVALID_VALIDATION_SOURCE',
        '请从原维护 Action 或对应源码工作区创建验证',
      );
    const job = this.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.jobType, 'ACTION'), eq(jobs.targetId, actionId)))
      .orderBy(desc(jobs.createdAt))
      .get();
    const workspaceId = job?.workspaceId ?? action.workspaceId;
    const workspace = workspaceId
      ? this.db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).get()
      : null;
    if (
      !workspace ||
      workspace.projectId !== action.projectId ||
      workspace.resourceStatus !== 'ACTIVE'
    )
      throw new DomainError(
        'WORKSPACE_UNAVAILABLE',
        '原工作区不可用；请先选择或准备可用源码工作区再创建验证',
      );
    const run = job
      ? this.db
          .select()
          .from(runs)
          .where(eq(runs.jobId, job.id))
          .orderBy(desc(runs.createdAt))
          .get()
      : null;
    return { action, workspace, run };
  }
  async preview(actionId: string) {
    const { action, workspace, run } = this.source(actionId);
    const snapshot = await gitSnapshot(workspace.path);
    const branch = await git(workspace.path, ['symbolic-ref', '--short', 'HEAD']);
    const hash = snapshotHash(snapshot);
    const sourceSnapshot = run?.report?.git;
    return {
      actionId: action.id,
      projectId: action.projectId,
      workspace: { id: workspace.id, path: workspace.path, branch },
      head: snapshot.head,
      workspaceHash: hash,
      sourceRunId: run?.id ?? null,
      sourceChanged:
        sourceSnapshot && typeof sourceSnapshot === 'object'
          ? snapshotHash(sourceSnapshot as Awaited<ReturnType<typeof gitSnapshot>>) !== hash
          : null,
    };
  }
  async request(actionId: string, input: unknown) {
    const parsed = z
      .object({ workspaceHash: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .parse(input);
    const preview = await this.preview(actionId);
    if (preview.workspaceHash !== parsed.workspaceHash)
      throw new DomainError('WORKSPACE_CHANGED', '工作区已变化，请重新预览当前版本再补测');
    const action = this.db.transaction(
      (tx) => {
        if (
          tx
            .select()
            .from(resourceCleanupClaims)
            .where(eq(resourceCleanupClaims.projectId, preview.projectId))
            .get()
        )
          throw new DomainError('PROJECT_BUSY', '项目正在维护资源，请稍后重试验证');
        const original = this.source(actionId);
        if (original.workspace.id !== preview.workspace.id)
          throw new DomainError('WORKSPACE_CHANGED', '目标工作区已变化，请重新预览');
        const existing = tx
          .select()
          .from(actions)
          .where(
            and(
              eq(actions.validationSourceActionId, actionId),
              inArray(actions.status, [
                'PENDING',
                'CLAIMED',
                'RUNNING',
                'INTERRUPTING',
                'PAUSED',
                'BLOCKED',
              ]),
            ),
          )
          .get();
        if (existing) {
          if (existing.validationSnapshot?.hash !== parsed.workspaceHash)
            throw new DomainError(
              'VALIDATION_BUSY',
              '此 Action 已有其他版本的补测在排队或执行，请等待完成',
            );
          return existing;
        }
        const manager = new Tasks(tx);
        const next = manager.createAction(preview.projectId, {
          description: `为 Action A-${actionId.slice(0, 8).toUpperCase()} 补跑当前工作区版本的全量回归。仅验证，不重复原操作，不修改业务源码、不提交、不推送、不部署。当前分支 ${preview.workspace.branch}，起点 ${preview.head}。${preview.sourceChanged === true ? '当前源码已不同于原 Action 的报告，本次结果只代表用户预览的当前版本。' : preview.sourceChanged === null ? '原报告没有可比较的版本快照，本次仅验证当前版本。' : '当前源码快照与原 Action 报告一致。'}`,
          type: 'MAINTENANCE',
          executionMode: 'WORKSPACE_WRITE',
          workspaceId: preview.workspace.id,
          testScope: 'FULL',
          conversationId: original.action.requestedByConversationId ?? undefined,
        });
        tx.update(actions)
          .set({
            validationOnly: true,
            validationSourceActionId: actionId,
            validationSnapshot: {
              hash: parsed.workspaceHash,
              head: preview.head,
              branch: preview.workspace.branch,
              sourceRunId: preview.sourceRunId,
              sourceChanged: preview.sourceChanged,
            },
          })
          .where(eq(actions.id, next.id))
          .run();
        return requireValue(tx.select().from(actions).where(eq(actions.id, next.id)).get());
      },
      { behavior: 'immediate' },
    );
    this.tasks.onQueued?.(preview.projectId);
    return action;
  }
}
