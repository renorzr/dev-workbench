import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  projects,
  tickets,
  ticketResults,
  ticketIntegrations,
  ticketAcceptances,
  projectClaims,
  resourceCleanupClaims,
  workspaces,
  actions,
  jobs,
  type Db,
} from '@workbench/database';
import { DomainError, emit, id, requireValue, stamp } from '@workbench/core';
import type { MainlineDetail, TicketIntegration } from '@workbench/shared';
import { git, gitSnapshot, snapshotHash, freezeWorkingCopy } from '../infrastructure/git.js';
import { acceptedReplay } from './git-history.js';
import { Tasks } from './tasks.js';
import { mainlineIdle, withMainlineLock } from '../infrastructure/mainline-lock.js';
import { resolve } from 'node:path';

// Only already-verified commits reach the default branch. A divergent tree must
// first become a new result through the normal test/deployment pipeline.
export class Mainline {
  onQueued?: (projectId: string) => void;
  constructor(readonly db: Db) {}
  running(projectId: string) {
    if (this.project(projectId).acceptingBatchId) return true;
    return !!this.db
      .select()
      .from(ticketIntegrations)
      .where(
        and(eq(ticketIntegrations.projectId, projectId), eq(ticketIntegrations.status, 'RUNNING')),
      )
      .get();
  }
  private project(projectId: string) {
    return requireValue(
      this.db.select().from(projects).where(eq(projects.id, projectId)).get(),
      '项目',
    );
  }
  async ancestor(repository: string, ancestor: string, descendant: string) {
    return git(repository, ['merge-base', '--is-ancestor', ancestor, descendant]).then(
      () => true,
      (error) => {
        if (error.code === 1) return false;
        throw error;
      },
    );
  }
  async assertContainsMain(projectId: string, commit: string) {
    const p = this.project(projectId);
    const head = await git(p.repositoryPath, [
      'rev-parse',
      '--verify',
      `refs/heads/${p.defaultBranch}^{commit}`,
    ]);
    if (!(await this.ancestor(p.repositoryPath, head, commit)))
      throw new DomainError(
        'MAINLINE_STALE',
        `成果尚未包含最新 ${p.defaultBranch}，请同步主分支并重新验证后部署`,
      );
    return head;
  }
  private async checkout(repository: string, branch: string) {
    const entries = (await git(repository, ['worktree', 'list', '--porcelain', '-z'])).split('\0');
    let location: string | null = null;
    for (const entry of entries) {
      if (entry.startsWith('worktree ')) location = entry.slice(9);
      if (entry === `branch refs/heads/${branch}`) return location;
    }
    return null;
  }
  idle(projectId: string) {
    return mainlineIdle(projectId);
  }
  async assertWorkspaceAvailable(projectId: string) {
    const project = this.project(projectId);
    const checkout = await this.checkout(project.repositoryPath, project.defaultBranch);
    const claim = this.db
      .select()
      .from(projectClaims)
      .where(eq(projectClaims.projectId, projectId))
      .get();
    if (!claim || !checkout) return;
    const job = this.db.select().from(jobs).where(eq(jobs.id, claim.jobId)).get();
    const workspace = job?.workspaceId
      ? this.db.select().from(workspaces).where(eq(workspaces.id, job.workspaceId)).get()
      : null;
    if (!workspace && (job?.jobType === 'TICKET' || job?.executionMode === 'ISOLATED_WRITE'))
      return; // Scheduler preparation creates an independent worktree, before any model Turn.
    if (!workspace)
      throw new DomainError('MAINLINE_BUSY', '另一任务正在准备工作区，请稍后重试验收');
    if (resolve(workspace.path) === resolve(checkout))
      throw new DomainError(
        'MAINLINE_BUSY',
        '另一任务正在直接操作主分支工作区，请待该操作结束后重试',
      );
  }
  async assertMergeable(projectId: string, commit: string) {
    const preview = await this.preview(projectId, commit);
    if (!preview.head || preview.state === 'UNKNOWN')
      throw new DomainError('MAINLINE_UNAVAILABLE', preview.error ?? '无法确认主分支');
    if (preview.state === 'DIVERGED')
      throw new DomainError('MAINLINE_STALE', '主分支与成果已分叉，请同步主分支并重新验证');
    if (preview.state !== 'INCLUDED' && preview.dirty)
      throw new DomainError(
        'MAINLINE_DIRTY',
        '主分支工作区存在未提交修改，请先查看并处理这些修改，再重试合入',
      );
    return preview;
  }
  async workspaceChanges(projectId: string) {
    const p = this.project(projectId),
      path = requireValue(await this.checkout(p.repositoryPath, p.defaultBranch), '主分支工作区');
    const snapshot = await gitSnapshot(path),
      hash = snapshotHash(snapshot),
      commit = await freezeWorkingCopy(path, hash);
    return {
      path,
      hash,
      head: snapshot.head,
      branch: p.defaultBranch,
      files: snapshot.status,
      diff: await git(path, ['diff', '--no-ext-diff', '--no-textconv', snapshot.head, commit]),
    };
  }
  async requestWorkspaceTask(projectId: string, expectedHash: string) {
    const p = this.project(projectId),
      preview = await this.workspaceChanges(projectId);
    if (p.status !== 'ACTIVE' || preview.hash !== expectedHash)
      throw new DomainError('WORKSPACE_CHANGED', '主分支修改已变化，请刷新差异后重试');
    const action = this.db.transaction(
      (tx) => {
        let workspace = tx.select().from(workspaces).where(eq(workspaces.path, preview.path)).get();
        if (!workspace) {
          const entry = {
            id: id(),
            projectId,
            path: preview.path,
            branch: p.defaultBranch,
            baseCommit: preview.head,
            kind: 'EXISTING_MAINLINE',
            ...stamp(),
          };
          tx.insert(workspaces).values(entry).run();
          workspace = tx.select().from(workspaces).where(eq(workspaces.id, entry.id)).get()!;
        }
        const pending = tx
          .select()
          .from(actions)
          .where(
            and(
              eq(actions.projectId, projectId),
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
          .find((a) => a.workspaceId === workspace!.id && a.reviewedWorkspace);
        if (pending) {
          if (pending.reviewedWorkspace?.hash === expectedHash) return pending;
          throw new DomainError('PREPARATION_BUSY', '主分支已有修改处理任务，请先完成或取消');
        }
        const a = new Tasks(tx).createAction(projectId, {
          type: 'MAINTENANCE',
          executionMode: 'WORKSPACE_WRITE',
          workspaceId: workspace.id,
          description: `处理用户已预览的 ${p.defaultBranch} 分支未提交修改。运行适当测试，确认修改可用后提交到当前 ${p.defaultBranch} 分支；不合并其他分支，不推送。用户预览快照为 ${preview.hash}，起点提交 ${preview.head}。先检查现场，保留其他人的后续修改；出现未预览的变化时停止并说明，不自动收集这些变化。完成后原 Ticket 如有分叉，需要在其独立工作区同步主分支并重新验证。`,
        });
        tx.update(actions)
          .set({
            reviewedWorkspace: { hash: preview.hash, head: preview.head, branch: p.defaultBranch },
          })
          .where(eq(actions.id, a.id))
          .run();
        return new Tasks(tx).action(a.id);
      },
      { behavior: 'immediate' },
    );
    this.onQueued?.(projectId);
    return action;
  }
  async preview(
    projectId: string,
    resultCommit: string | null,
    ticketId?: string,
  ): Promise<MainlineDetail> {
    const p = this.project(projectId);
    const integration = ticketId
      ? (this.db
          .select()
          .from(ticketIntegrations)
          .where(eq(ticketIntegrations.ticketId, ticketId))
          .orderBy(desc(ticketIntegrations.createdAt), desc(ticketIntegrations.id))
          .get() ?? null)
      : null;
    const detail: MainlineDetail = {
      branch: p.defaultBranch,
      head: null,
      resultCommit,
      state: 'UNKNOWN',
      containsMain: null,
      dirty: null,
      error: null,
      integration,
    };
    try {
      detail.head = await git(p.repositoryPath, [
        'rev-parse',
        '--verify',
        `refs/heads/${p.defaultBranch}^{commit}`,
      ]);
      const checkout = await this.checkout(p.repositoryPath, p.defaultBranch);
      detail.dirty = checkout
        ? !!(await git(checkout, ['status', '--porcelain=v1', '--untracked-files=all']))
        : false;
      if (resultCommit) {
        await git(p.repositoryPath, ['cat-file', '-e', `${resultCommit}^{commit}`]);
        detail.containsMain = await this.ancestor(p.repositoryPath, detail.head, resultCommit);
        detail.state =
          (await this.ancestor(p.repositoryPath, resultCommit, detail.head)) ||
          (ticketId &&
            (await acceptedReplay(this.db, p.repositoryPath, ticketId, resultCommit, detail.head)))
            ? 'INCLUDED'
            : detail.containsMain
              ? 'FAST_FORWARD'
              : 'DIVERGED';
      }
    } catch (error) {
      detail.error = error instanceof Error ? error.message : String(error);
    }
    return detail;
  }
  async projectDetail(projectId: string) {
    const main = await this.preview(projectId, null);
    const items = [];
    for (const ticket of this.db
      .select()
      .from(tickets)
      .where(
        and(
          eq(tickets.projectId, projectId),
          eq(tickets.purpose, 'DEVELOPMENT'),
          eq(tickets.status, 'DONE'),
        ),
      )
      .all()) {
      const result = ticket.currentResultId
        ? this.db
            .select()
            .from(ticketResults)
            .where(eq(ticketResults.id, ticket.currentResultId))
            .get()
        : null;
      items.push({
        ticketId: ticket.id,
        title: ticket.title,
        resultId: result?.id ?? null,
        ...(await this.preview(projectId, result?.commit ?? null, ticket.id)),
      });
    }
    return { ...main, items };
  }
  enqueue(ticketId: string, resultId: string, purpose: 'ACCEPTANCE' | 'BACKFILL') {
    const ticket = requireValue(
      this.db.select().from(tickets).where(eq(tickets.id, ticketId)).get(),
      'Ticket',
    );
    const result = requireValue(
      this.db.select().from(ticketResults).where(eq(ticketResults.id, resultId)).get(),
      '固定成果',
    );
    if (ticket.currentResultId !== resultId || result.ticketId !== ticketId)
      throw new DomainError('RESULT_CHANGED', '成果已变化，请刷新后重试');
    if (purpose === 'BACKFILL' && ticket.status !== 'DONE')
      throw new DomainError('INVALID_STATE', '只有已验收成果可以补合主分支');
    const p = this.project(ticket.projectId);
    if (p.status !== 'ACTIVE') throw new DomainError('PROJECT_INACTIVE', '请先启用项目');
    const record = this.db.transaction(
      (tx) => {
        const active = tx
          .select()
          .from(ticketIntegrations)
          .where(
            and(
              eq(ticketIntegrations.ticketId, ticketId),
              eq(ticketIntegrations.resultId, resultId),
              inArray(ticketIntegrations.status, ['PENDING', 'RUNNING']),
            ),
          )
          .get();
        if (active) return active;
        if (purpose === 'ACCEPTANCE') {
          const completed = tx
            .select()
            .from(ticketIntegrations)
            .where(
              and(
                eq(ticketIntegrations.ticketId, ticketId),
                eq(ticketIntegrations.resultId, resultId),
                eq(ticketIntegrations.purpose, purpose),
                eq(ticketIntegrations.status, 'COMPLETED'),
              ),
            )
            .orderBy(desc(ticketIntegrations.createdAt))
            .get();
          if (completed) return completed;
        }
        const entry = {
          id: id(),
          projectId: ticket.projectId,
          ticketId,
          resultId,
          purpose,
          branch: p.defaultBranch,
          resultCommit: result.commit,
          status: 'PENDING' as const,
          ...stamp(),
        };
        tx.insert(ticketIntegrations).values(entry).run();
        emit(tx, ticket.projectId, 'ticket.integration_queued', {
          ticketId,
          integrationId: entry.id,
          purpose,
        });
        return tx
          .select()
          .from(ticketIntegrations)
          .where(eq(ticketIntegrations.id, entry.id))
          .get()!;
      },
      { behavior: 'immediate' },
    );
    return record;
  }
  async requestBackfills(
    projectId: string,
    expectedMain: string,
    items: { ticketId: string; resultId: string }[],
  ) {
    const main = await this.preview(projectId, null);
    if (main.head !== expectedMain)
      throw new DomainError('MAINLINE_CHANGED', '主分支已变化，请刷新合并预览');
    const result = this.db.transaction(
      (tx) => {
        for (const item of items) {
          const ticket = tx.select().from(tickets).where(eq(tickets.id, item.ticketId)).get();
          if (
            !ticket ||
            ticket.projectId !== projectId ||
            ticket.status !== 'DONE' ||
            ticket.currentResultId !== item.resultId
          )
            throw new DomainError('RESULT_CHANGED', '所选历史成果已变化，请刷新');
        }
        return items.map((item) =>
          new Mainline(tx).enqueue(item.ticketId, item.resultId, 'BACKFILL'),
        );
      },
      { behavior: 'immediate' },
    );
    this.onQueued?.(projectId);
    return result;
  }
  recover() {
    this.db
      .update(projects)
      .set({ acceptingBatchId: null })
      .where(sql`${projects.acceptingBatchId} is not null`)
      .run();
    this.db
      .update(ticketIntegrations)
      .set({ status: 'PENDING', updatedAt: Date.now() })
      .where(eq(ticketIntegrations.status, 'RUNNING'))
      .run();
  }
  private update(record: TicketIntegration, values: Partial<TicketIntegration>) {
    this.db
      .update(ticketIntegrations)
      .set({ ...values, updatedAt: Date.now() })
      .where(eq(ticketIntegrations.id, record.id))
      .run();
  }
  async mergeBatch(
    projectId: string,
    base: string,
    commit: string,
    validate: () => void,
    prepareRefs: () => Promise<void>,
  ) {
    return withMainlineLock(projectId, async () => {
      const p = this.project(projectId);
      const preview = await this.assertMergeable(projectId, commit);
      if (preview.head !== base && preview.head !== commit)
        throw new DomainError('MAINLINE_CHANGED', '主分支已更新，请重新集成后验收');
      validate();
      await prepareRefs();
      validate();
      return this.advance(projectId, p.defaultBranch, commit, base, preview, validate);
    });
  }
  private async advance(
    projectId: string,
    branch: string,
    commit: string,
    beforeCommit: string | null | undefined,
    preview: MainlineDetail,
    validate: () => void,
  ) {
    const p = this.project(projectId);
    if (!preview.head) throw new DomainError('MAINLINE_CHANGED', '主分支不可用');
    if (preview.state !== 'INCLUDED') {
      if (beforeCommit && beforeCommit !== preview.head)
        throw new DomainError('MAINLINE_CHANGED', '恢复期间主分支已变化，请重新检查后重试');
      const checkout = await this.checkout(p.repositoryPath, branch);
      if (checkout && (await git(checkout, ['status', '--porcelain=v1', '--untracked-files=all'])))
        throw new DomainError(
          'MAINLINE_DIRTY',
          '主分支工作区存在未提交修改，请先查看并处理这些修改，再重试合入',
        );
      validate();
      await this.assertWorkspaceAvailable(p.id);
      if ((await git(p.repositoryPath, ['rev-parse', `refs/heads/${branch}`])) !== preview.head)
        throw new DomainError('MAINLINE_CHANGED', '主分支已变化，请刷新后重试');
      if (checkout)
        await git(checkout, [
          '-c',
          'core.hooksPath=/dev/null',
          'merge',
          '--ff-only',
          '--no-autostash',
          '--no-edit',
          commit,
        ]);
      else {
        // Updating an un-checked-out branch cannot desynchronize a user's index.
        // Recheck checkout ownership immediately before the atomic ref update.
        if (await this.checkout(p.repositoryPath, branch))
          throw new DomainError('MAINLINE_CHANGED', '默认分支被其他工作区检出，请重试');
        await git(p.repositoryPath, [
          '-c',
          'core.hooksPath=/dev/null',
          'update-ref',
          `refs/heads/${branch}`,
          commit,
          preview.head,
        ]);
      }
    }
    const merged = await git(p.repositoryPath, ['rev-parse', `refs/heads/${branch}`]);
    if (!(await this.ancestor(p.repositoryPath, commit, merged)))
      throw new DomainError('MAINLINE_CHANGED', '合入后主分支版本发生变化');
    return merged;
  }
  async merge(record: TicketIntegration, validate: () => void = () => {}) {
    return withMainlineLock(record.projectId, () => this.mergeNow(record, validate));
  }
  private async mergeNow(record: TicketIntegration, validate: () => void) {
    const p = this.project(record.projectId);
    try {
      if (p.status !== 'ACTIVE' || p.defaultBranch !== record.branch)
        throw new DomainError('MAINLINE_CHANGED', '项目或默认分支配置已变化');
      const ticket = requireValue(
        this.db.select().from(tickets).where(eq(tickets.id, record.ticketId)).get(),
      );
      if (
        ticket.currentResultId !== record.resultId ||
        (record.purpose === 'BACKFILL' && ticket.status !== 'DONE')
      )
        throw new DomainError('RESULT_CHANGED', '待合并成果已变化');
      validate();
      const preview = await this.preview(p.id, record.resultCommit);
      if (!preview.head || preview.state === 'UNKNOWN')
        throw new DomainError('MAINLINE_UNAVAILABLE', preview.error ?? '无法确认主分支');
      if (preview.state === 'DIVERGED')
        throw new DomainError('MAINLINE_STALE', '主分支与成果已分叉，请同步主分支并重新验证');
      this.update(record, { status: 'RUNNING', beforeCommit: record.beforeCommit ?? preview.head });
      const merged = await this.advance(
        p.id,
        record.branch,
        record.resultCommit,
        record.beforeCommit,
        preview,
        validate,
      );
      this.update(record, {
        status: 'COMPLETED',
        mergedCommit: merged,
        error: null,
        finishedAt: Date.now(),
      });
      emit(this.db, p.id, 'ticket.integrated', {
        ticketId: record.ticketId,
        resultId: record.resultId,
        integrationId: record.id,
        commit: merged,
        branch: record.branch,
      });
      return merged;
    } catch (error) {
      this.update(record, {
        status: 'FAILED',
        error: error instanceof Error ? error.message : String(error),
        finishedAt: Date.now(),
      });
      emit(this.db, p.id, 'ticket.integration_failed', {
        ticketId: record.ticketId,
        integrationId: record.id,
      });
      throw error;
    }
  }
  async process(projectId: string) {
    const record = this.db.transaction(
      (tx) => {
        if (
          this.project(projectId).status !== 'ACTIVE' ||
          this.running(projectId) ||
          tx
            .select()
            .from(resourceCleanupClaims)
            .where(eq(resourceCleanupClaims.projectId, projectId))
            .get() ||
          tx
            .select()
            .from(ticketAcceptances)
            .where(
              and(
                eq(ticketAcceptances.projectId, projectId),
                eq(ticketAcceptances.status, 'REGISTERING'),
              ),
            )
            .get()
        )
          return null;
        const next = tx
          .select()
          .from(ticketIntegrations)
          .where(
            and(
              eq(ticketIntegrations.projectId, projectId),
              eq(ticketIntegrations.purpose, 'BACKFILL'),
              eq(ticketIntegrations.status, 'PENDING'),
            ),
          )
          .orderBy(asc(ticketIntegrations.createdAt), asc(ticketIntegrations.id))
          .get();
        if (next)
          tx.update(ticketIntegrations)
            .set({ status: 'RUNNING', updatedAt: Date.now() })
            .where(eq(ticketIntegrations.id, next.id))
            .run();
        return next;
      },
      { behavior: 'immediate' },
    );
    if (record) await this.merge(record).catch(() => {});
  }
}
