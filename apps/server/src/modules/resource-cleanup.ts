import { privateGitRoot } from './docker-git.js';
import { acceptedReplay } from './git-history.js';
import { StaticPublications } from './static-publications.js';
import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  projects,
  tickets,
  workspaces,
  deployments,
  ticketResults,
  ticketAcceptances,
  projectClaims,
  resourceCleanupClaims,
  runs,
  jobs,
  actions,
  locks,
  ticketIntegrations,
  type Db,
} from '@workbench/database';
import { DomainError, emit, requireValue } from '@workbench/core';
import { lstat, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { git, gitSnapshot, sameSnapshot } from '../infrastructure/git.js';
import {
  cleanPublishedResources,
  publishedResources,
} from '../infrastructure/published-resources.js';
import {
  artifactChildren,
  assertDisposableIgnoredFiles,
  assertOwnedDirectory,
  processReference,
  workingTree,
} from '../infrastructure/resource-safety.js';

type Project = typeof projects.$inferSelect;
type Workspace = typeof workspaces.$inferSelect;
type Deployment = typeof deployments.$inferSelect;
const activeRuns = ['STARTING', 'RUNNING', 'WAITING_USER', 'INTERRUPTING', 'DEPLOYING'];
const retainedJobStates = [
  'PENDING',
  'CLAIMED',
  'RUNNING',
  'INTERRUPTING',
  'PAUSED',
  'BLOCKED',
  'FAILED',
] as const;

export class ResourceCleanup {
  private nextCheck = new Map<string, number>();
  private active = new Set<string>();
  private recoveryCheck = new Map<string, number>();
  private markers = new Map<string, string>();
  onQueued?: (projectId: string) => void;
  constructor(
    readonly db: Db,
    readonly root: string,
  ) {}
  busy(projectId: string) {
    return !!this.db
      .select()
      .from(resourceCleanupClaims)
      .where(eq(resourceCleanupClaims.projectId, projectId))
      .get();
  }
  request(projectId: string) {
    const project = requireValue(
      this.db.select().from(projects).where(eq(projects.id, projectId)).get(),
      '项目',
    );
    if (project.status !== 'ACTIVE')
      throw new DomainError('PROJECT_INACTIVE', '请先启用项目再回收资源');
    this.nextCheck.delete(projectId);
    this.recoveryCheck.delete(projectId);
    // Explicit requests are processed even when automatic collection is disabled.
    this.db
      .update(projects)
      .set({ cleanupRequestedAt: Date.now() })
      .where(eq(projects.id, projectId))
      .run();
    this.onQueued?.(projectId);
    return { queued: true };
  }
  private project(projectId: string) {
    return requireValue(
      this.db.select().from(projects).where(eq(projects.id, projectId)).get(),
      '项目',
    );
  }
  private reserve(projectId: string) {
    return this.db.transaction(
      (tx) => {
        const p = tx.select().from(projects).where(eq(projects.id, projectId)).get();
        if (
          !p ||
          p.acceptingBatchId ||
          tx
            .select()
            .from(ticketIntegrations)
            .where(
              and(
                eq(ticketIntegrations.projectId, projectId),
                inArray(ticketIntegrations.status, ['PENDING', 'RUNNING']),
              ),
            )
            .get() ||
          p.status !== 'ACTIVE' ||
          tx
            .select()
            .from(resourceCleanupClaims)
            .where(eq(resourceCleanupClaims.projectId, projectId))
            .get() ||
          tx.select().from(projectClaims).where(eq(projectClaims.projectId, projectId)).get() ||
          tx
            .select()
            .from(runs)
            .where(and(eq(runs.projectId, projectId), inArray(runs.status, activeRuns)))
            .get() ||
          tx
            .select()
            .from(jobs)
            .where(
              and(
                eq(jobs.projectId, projectId),
                inArray(jobs.status, ['CLAIMED', 'RUNNING', 'INTERRUPTING']),
              ),
            )
            .get() ||
          tx
            .select()
            .from(ticketAcceptances)
            .where(
              and(
                eq(ticketAcceptances.projectId, projectId),
                inArray(ticketAcceptances.status, ['PENDING', 'REGISTERING']),
              ),
            )
            .get()
        )
          return null;
        tx.insert(resourceCleanupClaims).values({ projectId, startedAt: Date.now() }).run();
        return p;
      },
      { behavior: 'immediate' },
    );
  }
  private async merged(project: Project, ticketId: string) {
    const ticket = requireValue(
      this.db.select().from(tickets).where(eq(tickets.id, ticketId)).get(),
      'Ticket',
    );
    if (ticket.status !== 'DONE' || !ticket.currentResultId) throw new Error('Ticket 尚未验收完成');
    const acceptance = this.db
      .select()
      .from(ticketAcceptances)
      .where(
        and(
          eq(ticketAcceptances.ticketId, ticketId),
          eq(ticketAcceptances.resultId, ticket.currentResultId),
          eq(ticketAcceptances.status, 'COMPLETED'),
        ),
      )
      .get();
    const integration = acceptance
      ? null
      : this.db
          .select()
          .from(ticketIntegrations)
          .where(
            and(
              eq(ticketIntegrations.ticketId, ticketId),
              eq(ticketIntegrations.resultId, ticket.currentResultId),
              eq(ticketIntegrations.purpose, 'BACKFILL'),
              eq(ticketIntegrations.status, 'COMPLETED'),
            ),
          )
          .orderBy(desc(ticketIntegrations.createdAt))
          .get();
    if (!acceptance && !integration) throw new Error('缺少固定成果的验收或补合记录，保留历史资源');
    const result = requireValue(
      this.db
        .select()
        .from(ticketResults)
        .where(eq(ticketResults.id, ticket.currentResultId))
        .get(),
      '验收成果',
    );
    if (
      integration &&
      (integration.resultCommit !== result.commit || integration.branch !== project.defaultBranch)
    )
      throw new Error('补合记录与当前固定成果或默认分支不一致，已保留');
    if (
      acceptance &&
      (result.commit !== acceptance.commit ||
        (await git(project.repositoryPath, ['rev-parse', '--verify', acceptance.ref])) !==
          result.commit)
    )
      throw new Error('验收分支与固定成果不一致，已保留');
    const target = await git(project.repositoryPath, [
      'rev-parse',
      '--verify',
      `${project.defaultBranch}^{commit}`,
    ]);
    if (!(await acceptedReplay(this.db, project.repositoryPath, ticket.id, result.commit, target)))
      await git(project.repositoryPath, [
        'merge-base',
        '--is-ancestor',
        result.commit,
        target,
      ]).catch(() => {
        throw new Error('验收提交尚未合并到默认分支（squash / cherry-pick 不按已合并自动处理）');
      });
    return { result, target };
  }
  private protectedDeployments(project: Project) {
    const records = this.db
      .select()
      .from(deployments)
      .where(eq(deployments.projectId, project.id))
      .all();
    const keep = new Set<string>();
    if (project.currentDeploymentId) {
      keep.add(project.currentDeploymentId);
      let previous = records.find(
        (d) => d.id === project.currentDeploymentId,
      )?.previousDeploymentId;
      // Follow the actual rollback chain, skipping failed or already unavailable entries.
      const seen = new Set<string>();
      while (previous && !seen.has(previous)) {
        seen.add(previous);
        const entry = records.find((d) => d.id === previous);
        if (!entry) break;
        if (entry.status === 'READY' && entry.artifactStatus === 'ACTIVE') {
          keep.add(entry.id);
          break;
        }
        previous = entry.previousDeploymentId;
      }
    }
    if (!project.currentDeploymentId)
      for (const entry of records) if (entry.status === 'READY') keep.add(entry.id);
    // Active attempts may need their own previous artifact for rollback.
    for (const entry of records)
      if (['RUNNING', 'BLOCKED', 'INTERRUPTED'].includes(entry.status)) {
        keep.add(entry.id);
        if (entry.previousDeploymentId) keep.add(entry.previousDeploymentId);
      }
    return keep;
  }
  // A later acceptance supersedes earlier attempts to deploy or integrate this
  // Ticket. Keep the failure history, but never retry it against recycled files.
  superseded(job: typeof jobs.$inferSelect, action: typeof actions.$inferSelect) {
    if (
      job.jobType !== 'ACTION' ||
      job.status !== 'FAILED' ||
      action.status !== 'FAILED' ||
      job.targetId !== action.id ||
      job.projectId !== action.projectId
    )
      return false;
    const ticketId = action.deploymentTicketId ?? action.integrationContext?.ticketId;
    if (!ticketId) return false;
    const accepted = this.db
      .select({ finishedAt: ticketAcceptances.finishedAt })
      .from(tickets)
      .innerJoin(
        ticketAcceptances,
        and(
          eq(ticketAcceptances.ticketId, tickets.id),
          eq(ticketAcceptances.resultId, tickets.currentResultId),
          eq(ticketAcceptances.projectId, tickets.projectId),
        ),
      )
      .where(
        and(
          eq(tickets.projectId, job.projectId),
          eq(tickets.id, ticketId),
          eq(tickets.status, 'DONE'),
          eq(ticketAcceptances.status, 'COMPLETED'),
        ),
      )
      .get();
    return !!accepted?.finishedAt && accepted.finishedAt > job.updatedAt;
  }
  private assertNoJobReference(workspaceId?: string, deploymentId?: string) {
    const deployment = deploymentId
      ? this.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()
      : null;
    const jobsToKeep = this.db
      .select()
      .from(jobs)
      .where(inArray(jobs.status, [...retainedJobStates]))
      .all();
    const actionRecords = this.db.select().from(actions).all();
    if (
      jobsToKeep.some((job) => {
        if (
          job.status === 'FAILED' &&
          job.jobType === 'TICKET' &&
          this.db.select().from(tickets).where(eq(tickets.id, job.targetId)).get()?.status ===
            'DONE'
        )
          return false;
        const action =
          job.jobType === 'ACTION' ? actionRecords.find((a) => a.id === job.targetId) : null;
        if (action && this.superseded(job, action)) return false;
        return (
          (workspaceId &&
            (job.workspaceId === workspaceId ||
              action?.workspaceId === workspaceId ||
              (action?.integrationContext?.includeChanges &&
                action.integrationContext.sourceWorkspaceId === workspaceId))) ||
          (deploymentId &&
            (action?.deploymentArtifactId === deploymentId || deployment?.jobId === job.id))
        );
      })
    )
      throw new Error('仍有排队、暂停或可恢复任务引用资源');
    if (workspaceId && this.db.select().from(locks).where(eq(locks.workspaceId, workspaceId)).get())
      throw new Error('工作区仍被执行任务锁定');
  }
  private async assertArtifact(project: Project, record: Deployment, fresh = false) {
    if (!['ACTIVE', 'CLEANUP_FAILED'].includes(record.artifactStatus))
      throw new Error('产物正在回收或已清理');
    if (this.protectedDeployments(this.project(project.id)).has(record.id))
      throw new Error(
        record.id === this.project(project.id).currentDeploymentId
          ? '保留当前部署产物'
          : '保留最近可回退或待恢复的部署产物',
      );
    if (!['READY', 'FAILED'].includes(record.status) || !record.stopConfirmed)
      throw new Error('部署尚未确认结束，保留产物');
    this.assertNoJobReference(undefined, record.id);
    const expected = resolve(this.root, 'artifacts/deployments', record.id);
    if (resolve(record.artifactPath) !== expected) throw new Error('产物路径不属于此部署，已保留');
    const exists = await lstat(record.artifactPath).then(
      () => true,
      (error) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      },
    );
    if (!exists) return false;
    await assertOwnedDirectory(record.artifactPath, resolve(this.root, 'artifacts/deployments'));
    const reference = await processReference([record.artifactPath]);
    if (reference) throw new Error(reference);
    if (record.config?.verify === false) {
      if (record.executionContract?.staticPublication) {
        if (await new StaticPublications(this.db, this.root).isServing(record))
          throw new Error('本地入口仍在使用此部署版本，保留产物');
      } else {
        const current =
          project.currentDeploymentId &&
          this.db
            .select()
            .from(deployments)
            .where(eq(deployments.id, project.currentDeploymentId))
            .get();
        if (!current || current.url !== record.url || current.status !== 'READY')
          throw new Error('无法确认此地址已由新版本接管，保留产物');
      }
    } else if (record.url) {
      const markerUrl = new URL(
        typeof record.config?.versionPath === 'string'
          ? record.config.versionPath
          : '/.workbench-deployment.json',
        record.url,
      ).href;
      let marker = !fresh ? this.markers.get(markerUrl) : undefined;
      if (!marker) {
        try {
          const response = await fetch(markerUrl, {
            headers: { 'cache-control': 'no-cache' },
            signal: AbortSignal.timeout(3000),
          });
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error(`HTTP ${response.status}`);
          }
          const body = (await response.json()) as { deploymentId?: unknown };
          if (typeof body.deploymentId !== 'string') throw new Error('缺少版本标识');
          marker = body.deploymentId;
          this.markers.set(markerUrl, marker);
        } catch {
          throw new Error('验收地址版本暂无法确认，保留产物');
        }
      }
      if (marker === record.id) throw new Error('验收地址仍在使用此部署版本，保留产物');
      if (
        !this.db
          .select()
          .from(deployments)
          .where(and(eq(deployments.id, marker), eq(deployments.projectId, project.id)))
          .get()
      )
        throw new Error('验收地址指向未知版本，保留产物');
    }
    return true;
  }
  private async cleanArtifact(project: Project, record: Deployment) {
    try {
      const exists = await this.assertArtifact(project, record);
      const children = exists ? await artifactChildren(record.artifactPath) : [];
      await this.assertArtifact(this.project(project.id), record, true);
      this.db
        .update(deployments)
        .set({
          artifactStatus: 'CLEANING',
          artifactCleanupReason: '正在清理旧版本产物',
          artifactCleanupCheckedAt: Date.now(),
        })
        .where(eq(deployments.id, record.id))
        .run();
      // External version copies follow their artifact even after workspace removal.
      if (exists)
        await cleanPublishedResources({
          deploymentId: record.id,
          artifactPath: record.artifactPath,
          policy: record.executionContract?.publishedResources ?? record.config?.publishedResources,
          retainedArtifacts: this.db
            .select()
            .from(deployments)
            .where(eq(deployments.projectId, project.id))
            .all()
            .filter((d) => d.id !== record.id && d.artifactStatus !== 'CLEANED')
            .map((d) => d.artifactPath),
        });
      for (const child of children)
        await rm(join(record.artifactPath, child), { recursive: true, force: true });
      this.db.transaction((tx) => {
        tx.update(deployments)
          .set({
            artifactStatus: 'CLEANED',
            artifactCleanedAt: Date.now(),
            artifactCleanupCheckedAt: Date.now(),
            artifactCleanupReason: '旧版本产物已清理，部署记录、日志、脚本和版本标识保留',
          })
          .where(eq(deployments.id, record.id))
          .run();
        emit(tx, project.id, 'resource.artifact_cleaned', {
          ticketId: record.ticketId,
          deploymentId: record.id,
        });
      });
    } catch (error) {
      this.db
        .update(deployments)
        .set({
          artifactStatus:
            this.db.select().from(deployments).where(eq(deployments.id, record.id)).get()
              ?.artifactStatus === 'CLEANING'
              ? 'CLEANUP_FAILED'
              : record.artifactStatus,
          artifactCleanupCheckedAt: Date.now(),
          artifactCleanupReason: error instanceof Error ? error.message : String(error),
        })
        .where(eq(deployments.id, record.id))
        .run();
    }
  }
  private async assertWorkspace(project: Project, workspace: Workspace) {
    if (!workspace.ticketId || workspace.kind !== 'WORKTREE')
      throw new Error('主仓库与维护工作区不自动回收');
    const accepted = await this.merged(project, workspace.ticketId);
    this.assertNoJobReference(workspace.id);
    if (
      this.db
        .select()
        .from(deployments)
        .where(
          and(
            eq(deployments.workspaceId, workspace.id),
            inArray(deployments.artifactStatus, ['ACTIVE', 'CLEANING', 'CLEANUP_FAILED']),
          ),
        )
        .all()
        .some(
          (deployment) =>
            (deployment.executionContract?.artifactExecution ??
              deployment.config?.artifactExecution) !== true,
        )
    )
      throw new Error('仍有可用部署产物或回退版本需要此工作区');
    const parent = resolve(this.root, 'workspaces', project.id);
    if (!workspace.path.startsWith(join(parent, workspace.ticketId)))
      throw new Error('工作区路径与 Ticket 不一致');
    await assertOwnedDirectory(workspace.path, parent);
    if (
      (await git(workspace.path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])) !==
      project.repositoryKey
    )
      throw new Error('工作区不属于当前项目 Git 仓库');
    const listing = await git(project.repositoryPath, ['worktree', 'list', '--porcelain', '-z']);
    const entry = listing
      .split('\0\0')
      .find((entry) => entry.split('\0').includes(`worktree ${workspace.path}`));
    if (!entry || entry.split('\0').some((field) => field.startsWith('locked')))
      throw new Error('Git Worktree 未登记或被锁定，已保留');
    const tree = await workingTree(workspace.path);
    const candidates = this.db
      .select()
      .from(ticketResults)
      .where(eq(ticketResults.workspaceId, workspace.id))
      .orderBy(desc(ticketResults.createdAt))
      .all();
    let result: typeof ticketResults.$inferSelect | undefined;
    for (const candidate of candidates) {
      if ((await git(project.repositoryPath, ['rev-parse', `${candidate.commit}^{tree}`])) !== tree)
        continue;
      if (
        await git(project.repositoryPath, [
          'merge-base',
          '--is-ancestor',
          candidate.commit,
          accepted.result.commit,
        ]).then(
          () => true,
          () => false,
        )
      ) {
        result = candidate;
        break;
      }
    }
    if (!result) throw new Error('工作区存在验收后新增或未保存的修改，已保留');
    const index = await git(workspace.path, ['write-tree']);
    const headTree = await git(workspace.path, ['rev-parse', 'HEAD^{tree}']);
    if (index !== tree && index !== headTree)
      throw new Error('暂存区含有独立于已保存成果的修改，已保留');
    await assertDisposableIgnoredFiles(workspace.path);
    const reference = await processReference([workspace.path]);
    if (reference) throw new Error(reference);
    return { ...accepted, result, tree };
  }
  private async cleanWorkspace(project: Project, workspace: Workspace) {
    try {
      // Reject missing acceptance/merge evidence before reading potentially large
      // untracked files in a historical workspace.
      await this.merged(project, workspace.ticketId!);
      await assertOwnedDirectory(workspace.path, resolve(this.root, 'workspaces', project.id));
      const privateRepo = privateGitRoot(this.root, workspace.path);
      const hasRepo = await lstat(privateRepo).then(
        () => true,
        (error) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        },
      );
      if (hasRepo)
        await assertOwnedDirectory(privateRepo, resolve(this.root, 'runtimes', 'docker', 'git'));
      const before = await gitSnapshot(workspace.path);
      const checked = await this.assertWorkspace(project, workspace);
      if (!sameSnapshot(before, await gitSnapshot(workspace.path)))
        throw new Error('检查期间工作区变化，已保留');
      await this.merged(this.project(project.id), workspace.ticketId!);
      this.assertNoJobReference(workspace.id);
      this.db
        .update(workspaces)
        .set({
          resourceStatus: 'CLEANING',
          cleanupResultId: checked.result.id,
          cleanupReason: '正在回收已验收且已合并的工作区',
          cleanupCheckedAt: Date.now(),
          cleanupEvidence: {
            resultId: checked.result.id,
            commit: checked.result.commit,
            targetBranch: project.defaultBranch,
            targetCommit: checked.target,
            tree: checked.tree,
          },
        })
        .where(eq(workspaces.id, workspace.id))
        .run();
      // The working tree can be dirty relative to HEAD even when every byte is
      // already saved in the immutable accepted result. One --force permits this;
      // locked worktrees are still protected by Git and all branch refs remain.
      await git(project.repositoryPath, ['worktree', 'remove', '--force', workspace.path]);
      if (hasRepo) await rm(privateRepo, { recursive: true, force: true });
      this.db.transaction((tx) => {
        tx.update(workspaces)
          .set({
            resourceStatus: 'CLEANED',
            cleanedAt: Date.now(),
            cleanupCheckedAt: Date.now(),
            cleanupReason: '工作区已回收，固定 Git 成果与历史记录保留',
          })
          .where(eq(workspaces.id, workspace.id))
          .run();
        emit(tx, project.id, 'resource.workspace_cleaned', {
          ticketId: workspace.ticketId,
          workspaceId: workspace.id,
          resultId: checked.result.id,
        });
      });
    } catch (error) {
      this.db
        .update(workspaces)
        .set({
          resourceStatus:
            this.db.select().from(workspaces).where(eq(workspaces.id, workspace.id)).get()
              ?.resourceStatus === 'CLEANING'
              ? 'CLEANUP_FAILED'
              : workspace.resourceStatus,
          cleanupCheckedAt: Date.now(),
          cleanupReason: error instanceof Error ? error.message : String(error),
        })
        .where(eq(workspaces.id, workspace.id))
        .run();
    }
  }
  // Manual Git writes share the scheduler barrier with cleanup and acceptance.
  async withRepositoryLock<T>(projectId: string, operation: (project: Project) => Promise<T>) {
    const project = this.reserve(projectId);
    if (!project) throw new DomainError('PROJECT_BUSY', '项目正在执行任务或已停用，请稍后重试');
    this.active.add(projectId);
    try {
      return await operation(project);
    } finally {
      this.release(projectId);
    }
  }

  private release(projectId: string) {
    this.active.delete(projectId);
    this.db
      .delete(resourceCleanupClaims)
      .where(eq(resourceCleanupClaims.projectId, projectId))
      .run();
  }

  async process(projectId: string) {
    if (!this.active.has(projectId) && this.busy(projectId)) await this.recover();
    const p = this.project(projectId);
    if (
      !p.cleanupRequestedAt &&
      (!p.autoCleanupEnabled || (this.nextCheck.get(projectId) ?? 0) > Date.now())
    )
      return;
    const project = this.reserve(projectId);
    if (!project) return;
    this.db
      .update(projects)
      .set({ cleanupRequestedAt: null })
      .where(eq(projects.id, projectId))
      .run();
    this.active.add(projectId);
    this.markers.clear();
    this.nextCheck.set(projectId, Date.now() + 60000);
    try {
      for (const record of this.db
        .select()
        .from(deployments)
        .where(
          and(
            eq(deployments.projectId, projectId),
            inArray(deployments.artifactStatus, ['ACTIVE', 'CLEANUP_FAILED']),
          ),
        )
        .all()) {
        await this.cleanArtifact(project, record);
      }
      for (const workspace of this.db
        .select()
        .from(workspaces)
        .where(
          and(
            eq(workspaces.projectId, projectId),
            inArray(workspaces.resourceStatus, ['ACTIVE', 'CLEANUP_FAILED']),
          ),
        )
        .all()) {
        if (
          workspace.ticketId &&
          this.db.select().from(tickets).where(eq(tickets.id, workspace.ticketId)).get()?.status ===
            'DONE'
        )
          await this.cleanWorkspace(project, workspace);
      }
      emit(this.db, projectId, 'resource.cleanup_checked', { projectId });
    } finally {
      this.release(projectId);
    }
  }
  async recover() {
    const affected = new Set([
      ...this.db
        .select()
        .from(resourceCleanupClaims)
        .all()
        .map((c) => c.projectId),
      ...this.db
        .select()
        .from(workspaces)
        .where(eq(workspaces.resourceStatus, 'CLEANING'))
        .all()
        .map((w) => w.projectId),
      ...this.db
        .select()
        .from(deployments)
        .where(eq(deployments.artifactStatus, 'CLEANING'))
        .all()
        .map((d) => d.projectId),
    ]);
    for (const projectId of affected) {
      const claim = { projectId };
      if (this.active.has(claim.projectId)) continue;
      if ((this.recoveryCheck.get(projectId) ?? 0) > Date.now()) continue;
      try {
        this.db
          .insert(resourceCleanupClaims)
          .values({ projectId, startedAt: Date.now() })
          .onConflictDoNothing()
          .run();
        const source = this.db
          .select()
          .from(workspaces)
          .where(
            and(
              eq(workspaces.projectId, claim.projectId),
              eq(workspaces.resourceStatus, 'CLEANING'),
            ),
          )
          .all();
        if (
          await processReference(
            source.map((w) => w.path),
            true,
          )
        )
          continue;
        for (const workspace of source) {
          const exists = await lstat(workspace.path).then(
            () => true,
            (error) => {
              if (error.code === 'ENOENT') return false;
              throw error;
            },
          );
          const listing = await git(this.project(claim.projectId).repositoryPath, [
            'worktree',
            'list',
            '--porcelain',
            '-z',
          ]);
          const registered = listing.split('\0').includes(`worktree ${workspace.path}`);
          this.db
            .update(workspaces)
            .set({
              resourceStatus: exists ? 'CLEANUP_FAILED' : registered ? 'MISSING' : 'CLEANED',
              cleanedAt: !exists && !registered ? Date.now() : null,
              cleanupReason: exists
                ? '上次回收中断，目录保留并重新核验'
                : registered
                  ? '目录已移除但 Git 登记仍在，需检查'
                  : '重启后确认工作区已回收',
              cleanupCheckedAt: Date.now(),
            })
            .where(eq(workspaces.id, workspace.id))
            .run();
        }
        for (const artifact of this.db
          .select()
          .from(deployments)
          .where(
            and(
              eq(deployments.projectId, claim.projectId),
              eq(deployments.artifactStatus, 'CLEANING'),
            ),
          )
          .all()) {
          const external = await publishedResources(artifact.artifactPath).catch(() => null);
          const empty =
            external !== null &&
            !external.directories.length &&
            !external.images.length &&
            (await artifactChildren(artifact.artifactPath).then(
              (children) => children.length === 0,
              () => false,
            ));
          this.db
            .update(deployments)
            .set({
              artifactStatus: empty ? 'CLEANED' : 'CLEANUP_FAILED',
              artifactCleanedAt: empty ? Date.now() : null,
              artifactCleanupReason: empty
                ? '重启后确认产物已清理，记录保留'
                : '上次清理中断，保留剩余产物并重新核验',
            })
            .where(eq(deployments.id, artifact.id))
            .run();
        }
        this.db
          .delete(resourceCleanupClaims)
          .where(eq(resourceCleanupClaims.projectId, claim.projectId))
          .run();
      } catch (error) {
        this.recoveryCheck.set(projectId, Date.now() + 60000);
        const reason = `回收恢复核验失败，资源已保留：${error instanceof Error ? error.message : String(error)}`;
        this.db
          .update(workspaces)
          .set({ cleanupReason: reason })
          .where(
            and(eq(workspaces.projectId, projectId), eq(workspaces.resourceStatus, 'CLEANING')),
          )
          .run();
        this.db
          .update(deployments)
          .set({ artifactCleanupReason: reason })
          .where(
            and(eq(deployments.projectId, projectId), eq(deployments.artifactStatus, 'CLEANING')),
          )
          .run();
        emit(this.db, projectId, 'resource.cleanup_recovery_failed', { projectId, error: reason });
      }
    }
  }
  detail(projectId: string, ticketId?: string) {
    const project = this.project(projectId);
    return {
      autoCleanupEnabled: project.autoCleanupEnabled,
      artifactRetention: 'CURRENT_AND_PREVIOUS',
      running: this.busy(projectId),
      queued: !!project.cleanupRequestedAt,
      workspaces: this.db
        .select()
        .from(workspaces)
        .where(ticketId ? eq(workspaces.ticketId, ticketId) : eq(workspaces.projectId, projectId))
        .all(),
      deployments: this.db
        .select({
          id: deployments.id,
          ticketId: deployments.ticketId,
          artifactStatus: deployments.artifactStatus,
          artifactCleanupReason: deployments.artifactCleanupReason,
          artifactCleanupCheckedAt: deployments.artifactCleanupCheckedAt,
          artifactCleanedAt: deployments.artifactCleanedAt,
        })
        .from(deployments)
        .where(ticketId ? eq(deployments.ticketId, ticketId) : eq(deployments.projectId, projectId))
        .all(),
    };
  }
}
