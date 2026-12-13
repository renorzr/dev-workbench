import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import {
  tickets,
  ticketResults,
  ticketAcceptances,
  projects,
  resourceCleanupClaims,
  workspaces,
  actions,
  ticketIntegrations,
  deployments as deploymentRecords,
  type Db,
} from '@workbench/database';
import {
  assertTicketTransition,
  DomainError,
  emit,
  id,
  requireValue,
  stamp,
} from '@workbench/core';
import { git, gitSnapshot, snapshotHash } from '../infrastructure/git.js';
import { Dependencies } from './dependencies.js';
import type { Deployments } from './deployments.js';
import { Mainline } from './mainline.js';

export class Acceptances {
  private processing = new Map<string, Promise<void>>();
  onQueued?: (projectId: string) => void;
  constructor(
    readonly db: Db,
    readonly deployments: Deployments,
    readonly mainline: Mainline = new Mainline(db),
  ) {}
  registering(projectId: string) {
    return (
      this.mainline.running(projectId) ||
      !!this.db
        .select()
        .from(ticketAcceptances)
        .where(
          and(
            eq(ticketAcceptances.projectId, projectId),
            eq(ticketAcceptances.status, 'REGISTERING'),
          ),
        )
        .get()
    );
  }

  private ticket(ticketId: string) {
    return requireValue(
      this.db.select().from(tickets).where(eq(tickets.id, ticketId)).get(),
      'Ticket',
    );
  }
  private validate(ticketId: string, resultId: string, deploymentId: string | null) {
    const ticket = this.ticket(ticketId);
    assertTicketTransition(ticket.status, 'DONE');
    if (ticket.status !== 'REVIEW')
      throw new DomainError('INVALID_STATE', '只有待验收的 Ticket 可以登记验收提交');
    if (ticket.purpose !== 'DEVELOPMENT')
      throw new DomainError('INVALID_STATE', '只有研发 Ticket 可以登记验收提交');
    if (
      this.db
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
        .some((action) => action.integrationContext?.ticketId === ticketId)
    )
      throw new DomainError('PREPARATION_BUSY', '正在同步或重新验证此 Ticket，请等待新成果');
    const project = requireValue(
      this.db.select().from(projects).where(eq(projects.id, ticket.projectId)).get(),
    );
    if (project.status !== 'ACTIVE')
      throw new DomainError('PROJECT_INACTIVE', '请先启用项目再验收');
    const result = requireValue(
      this.db.select().from(ticketResults).where(eq(ticketResults.id, resultId)).get(),
      'Ticket 成果',
    );
    if (
      result.ticketId !== ticketId ||
      result.projectId !== ticket.projectId ||
      ticket.currentResultId !== resultId
    )
      throw new DomainError('RESULT_CHANGED', '验收成果已变化，请刷新 Ticket 后确认');
    if (new Dependencies(this.db).details(ticketId).stale)
      throw new DomainError(
        'DEPENDENCY_CHANGED',
        '上游成果已更新，请先更新此 Ticket 并重新验证再验收',
      );
    if (this.deployments.required(ticket.projectId)) {
      // READY is durable verification evidence for the explicitly selected fixed
      // version. A later publication or artifact cleanup does not invalidate it.
      const deployed = deploymentId
        ? this.db
            .select()
            .from(deploymentRecords)
            .where(eq(deploymentRecords.id, deploymentId))
            .get()
        : null;
      if (
        !deployed ||
        deployed.projectId !== ticket.projectId ||
        deployed.status !== 'READY' ||
        !new Dependencies(this.db).covers(deployed.id, ticketId)
      )
        throw new DomainError('DEPLOYMENT_REQUIRED', '请先部署并验证当前 Ticket，再验收完成');
    } else if (deploymentId !== null) {
      throw new DomainError('DEPLOYMENT_CHANGED', '此项目无需部署，请刷新后验收');
    }
    return { ticket, project, result };
  }
  private unaccepted(inputs: Record<string, string>) {
    return Object.entries(inputs)
      .filter(([ticketId, resultId]) => {
        const t = this.ticket(ticketId);
        return t.status !== 'DONE' || t.currentResultId !== resultId;
      })
      .map(([ticketId]) => ticketId);
  }
  async request(
    ticketId: string,
    resultId: string | undefined,
    deploymentId: string | null | undefined,
  ) {
    const ticket = this.ticket(ticketId);
    if (!resultId) throw new DomainError('RESULT_REQUIRED', '请刷新并确认要验收的固定成果');
    const existing = this.db
      .select()
      .from(ticketAcceptances)
      .where(
        and(eq(ticketAcceptances.ticketId, ticketId), eq(ticketAcceptances.resultId, resultId)),
      )
      .get();
    if (existing && ['PENDING', 'REGISTERING', 'COMPLETED'].includes(existing.status)) {
      if (deploymentId !== undefined && deploymentId !== existing.deploymentId)
        throw new DomainError(
          'DEPLOYMENT_CHANGED',
          '该成果已有不同部署版本的验收请求，请刷新后查看',
        );
      return existing;
    }
    const boundDeployment = deploymentId ?? null;
    this.validate(ticketId, resultId, boundDeployment);
    const record = this.db.transaction(
      (tx) => {
        const service = new Acceptances(tx, this.deployments);
        // Another request may have completed its asynchronous verification first.
        const duplicate = tx
          .select()
          .from(ticketAcceptances)
          .where(
            and(eq(ticketAcceptances.ticketId, ticketId), eq(ticketAcceptances.resultId, resultId)),
          )
          .get();
        if (duplicate && duplicate.status !== 'FAILED') {
          if (duplicate.deploymentId !== boundDeployment)
            throw new DomainError(
              'DEPLOYMENT_CHANGED',
              '该成果已有不同部署版本的验收请求，请刷新后查看',
            );
          return duplicate;
        }
        const { result } = service.validate(ticketId, resultId, boundDeployment);
        const values = {
          deploymentId: boundDeployment,
          commit: result.commit,
          inputs: result.inputs,
          unacceptedInputs: service.unaccepted(result.inputs),
          acceptedBy: 'LOCAL_USER',
          status: 'PENDING' as const,
          error: null,
          finishedAt: null,
          updatedAt: Date.now(),
        };
        const acceptanceId = duplicate?.id ?? id();
        if (duplicate)
          tx.update(ticketAcceptances)
            .set(values)
            .where(eq(ticketAcceptances.id, duplicate.id))
            .run();
        else
          tx.insert(ticketAcceptances)
            .values({
              id: acceptanceId,
              projectId: ticket.projectId,
              ticketId,
              resultId,
              ref: `refs/heads/workbench/accepted/${ticketId}/${resultId}`,
              ...stamp(),
              ...values,
            })
            .run();
        emit(tx, ticket.projectId, 'ticket.acceptance_queued', {
          ticketId,
          acceptanceId,
          resultId,
          commit: result.commit,
        });
        return tx
          .select()
          .from(ticketAcceptances)
          .where(eq(ticketAcceptances.id, acceptanceId))
          .get()!;
      },
      { behavior: 'immediate' },
    );
    this.onQueued?.(ticket.projectId);
    return record;
  }

  async complete(
    ticketId: string,
    resultId: string | undefined,
    deploymentId: string | null | undefined,
  ) {
    const requested = await this.request(ticketId, resultId, deploymentId);
    if (requested.status !== 'COMPLETED') await this.process(requested.projectId, requested.id);
    let current = requireValue(
      this.db.select().from(ticketAcceptances).where(eq(ticketAcceptances.id, requested.id)).get(),
    );
    if (current.status === 'PENDING') {
      // A cleanup reservation or an unowned durable lock must not leave an
      // interactive request waiting behind an arbitrary background task.
      this.db.transaction((tx) => {
        const error = 'Git 合入或资源维护正在进行，请稍后重试验收';
        const changed = tx
          .update(ticketAcceptances)
          .set({ status: 'FAILED', error, updatedAt: Date.now(), finishedAt: Date.now() })
          .where(and(eq(ticketAcceptances.id, current.id), eq(ticketAcceptances.status, 'PENDING')))
          .run();
        if (changed.changes)
          emit(tx, current.projectId, 'ticket.acceptance_failed', {
            ticketId: current.ticketId,
            acceptanceId: current.id,
            error,
          });
      });
      current = requireValue(
        this.db.select().from(ticketAcceptances).where(eq(ticketAcceptances.id, current.id)).get(),
      );
    }
    if (current.status === 'FAILED')
      throw new DomainError('ACCEPTANCE_FAILED', current.error ?? '验收未完成');
    if (current.status !== 'COMPLETED')
      throw new DomainError('ACCEPTANCE_BUSY', 'Git 合入仍在处理，请稍后查看验收结果');
    return current;
  }

  recover() {
    // No model turn or worktree process is launched for these operations. The
    // backend instance lock guarantees that the previous writer has exited.
    this.db
      .update(ticketAcceptances)
      .set({ status: 'PENDING', updatedAt: Date.now() })
      .where(eq(ticketAcceptances.status, 'REGISTERING'))
      .run();
  }
  process(projectId: string, acceptanceId?: string): Promise<void> {
    const previous = this.processing.get(projectId);
    if (previous && !acceptanceId) return previous;
    const current = (previous ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        await this.mainline.idle(projectId);
        await this.processOnce(projectId, acceptanceId);
      });
    this.processing.set(projectId, current);
    void current
      .finally(() => {
        if (this.processing.get(projectId) === current) this.processing.delete(projectId);
      })
      .catch(() => {});
    return current;
  }
  private async processOnce(projectId: string, acceptanceId?: string) {
    const record = this.db.transaction(
      (tx) => {
        const project = tx.select().from(projects).where(eq(projects.id, projectId)).get();
        if (
          project?.status !== 'ACTIVE' ||
          this.mainline.running(projectId) ||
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
          .from(ticketAcceptances)
          .where(
            and(
              eq(ticketAcceptances.projectId, projectId),
              eq(ticketAcceptances.status, 'PENDING'),
              ...(acceptanceId ? [eq(ticketAcceptances.id, acceptanceId)] : []),
            ),
          )
          .orderBy(asc(ticketAcceptances.createdAt), asc(ticketAcceptances.id))
          .get();
        if (!next) return null;
        tx.update(ticketAcceptances)
          .set({ status: 'REGISTERING', updatedAt: Date.now() })
          .where(eq(ticketAcceptances.id, next.id))
          .run();
        return next;
      },
      { behavior: 'immediate' },
    );
    if (!record) return;
    let repositoryPath: string | undefined;
    try {
      const { project, result } = this.validate(
        record.ticketId,
        record.resultId,
        record.deploymentId,
      );
      repositoryPath = project.repositoryPath;
      if (record.commit !== result.commit)
        throw new DomainError('RESULT_CHANGED', '验收记录与固定成果不一致');
      const preview = await this.mainline.assertMergeable(projectId, record.commit);
      if (preview.state !== 'INCLUDED') await this.mainline.assertWorkspaceAvailable(projectId);
      const commit = await git(repositoryPath, [
        'rev-parse',
        '--verify',
        `${record.commit}^{commit}`,
      ]);
      if (commit !== record.commit) throw new DomainError('RESULT_CHANGED', '成果提交不可用');
      const previous = await git(repositoryPath, [
        'show-ref',
        '--verify',
        '--hash',
        record.ref,
      ]).catch(() => null);
      if (previous !== record.commit) {
        if (previous)
          throw new DomainError('ACCEPTANCE_REF_CONFLICT', '验收分支已指向其他提交，请检查后重试');
        // Create only; never overwrite a branch, alter HEAD/index or gather files.
        await git(repositoryPath, [
          '-c',
          'core.hooksPath=/dev/null',
          'update-ref',
          record.ref,
          record.commit,
          '0'.repeat(record.commit.length),
        ]);
      }
      if ((await git(repositoryPath, ['rev-parse', '--verify', record.ref])) !== record.commit)
        throw new DomainError('ACCEPTANCE_REF_CONFLICT', '验收分支版本不一致');
      const integration = await this.mainline.enqueue(
        record.ticketId,
        record.resultId,
        'ACCEPTANCE',
      );
      await this.mainline.merge(integration, () => {
        this.validate(record.ticketId, record.resultId, record.deploymentId);
      });
      this.db.transaction(
        (tx) => {
          const service = new Acceptances(tx, this.deployments);
          service.validate(record.ticketId, record.resultId, record.deploymentId);
          tx.update(ticketAcceptances)
            .set({
              status: 'COMPLETED',
              unacceptedInputs: service.unaccepted(record.inputs),
              finishedAt: Date.now(),
              error: null,
              updatedAt: Date.now(),
            })
            .where(eq(ticketAcceptances.id, record.id))
            .run();
          tx.update(tickets)
            .set({ status: 'DONE', updatedAt: Date.now() })
            .where(eq(tickets.id, record.ticketId))
            .run();
          emit(tx, projectId, 'ticket.updated', {
            ticketId: record.ticketId,
            status: 'DONE',
            acceptanceId: record.id,
            resultId: record.resultId,
            commit: record.commit,
            ref: record.ref,
            deploymentId: record.deploymentId,
          });
        },
        { behavior: 'immediate' },
      );
    } catch (error) {
      // On invalidated requests, remove only our exact registration. Infrastructure
      // failures retain it for idempotent retry, including crash-after-Git recovery.
      if (
        repositoryPath &&
        error instanceof DomainError &&
        error.code !== 'ACCEPTANCE_REF_CONFLICT'
      ) {
        const p = this.db.select().from(projects).where(eq(projects.id, record.projectId)).get();
        const integrated =
          p &&
          (await this.mainline
            .ancestor(repositoryPath, record.commit, `refs/heads/${p.defaultBranch}`)
            .catch(() => false));
        if (!integrated)
          await git(repositoryPath, [
            '-c',
            'core.hooksPath=/dev/null',
            'update-ref',
            '-d',
            record.ref,
            record.commit,
          ]).catch(() => {});
      }
      const message = error instanceof Error ? error.message : String(error);
      this.db.transaction((tx) => {
        tx.update(ticketIntegrations)
          .set({ status: 'FAILED', error: message, updatedAt: Date.now(), finishedAt: Date.now() })
          .where(
            and(
              eq(ticketIntegrations.ticketId, record.ticketId),
              eq(ticketIntegrations.resultId, record.resultId),
              eq(ticketIntegrations.purpose, 'ACCEPTANCE'),
              inArray(ticketIntegrations.status, ['PENDING', 'RUNNING']),
            ),
          )
          .run();
        tx.update(ticketAcceptances)
          .set({ status: 'FAILED', error: message, updatedAt: Date.now() })
          .where(eq(ticketAcceptances.id, record.id))
          .run();
        emit(tx, projectId, 'ticket.acceptance_failed', {
          ticketId: record.ticketId,
          acceptanceId: record.id,
          error: message,
        });
      });
    }
  }

  async detail(ticketId: string) {
    const ticket = this.ticket(ticketId);
    const records = this.db
      .select()
      .from(ticketAcceptances)
      .where(eq(ticketAcceptances.ticketId, ticketId))
      .orderBy(desc(ticketAcceptances.createdAt), desc(ticketAcceptances.id))
      .all();
    const acceptance = records.find((a) => a.resultId === ticket.currentResultId) ?? null;
    const result = ticket.currentResultId
      ? new Dependencies(this.db).result(ticket.currentResultId)
      : null;
    const inputs = Object.entries(result?.inputs ?? {}).map(([key, value]) => {
      const upstream = this.ticket(key);
      return {
        ticketId: key,
        title: upstream.title,
        resultId: value,
        status: upstream.status,
        accepted: upstream.status === 'DONE' && upstream.currentResultId === value,
      };
    });
    let includedInDefaultBranch: boolean | null = null;
    let registrationValid: boolean | null = null;
    const project = requireValue(
      this.db.select().from(projects).where(eq(projects.id, ticket.projectId)).get(),
    );
    const mainline = await this.mainline.preview(
      ticket.projectId,
      result?.commit ?? null,
      ticket.id,
    );
    if (result && mainline.state !== 'UNKNOWN')
      includedInDefaultBranch = mainline.state === 'INCLUDED';
    if (acceptance?.status === 'COMPLETED') {
      const project = requireValue(
        this.db.select().from(projects).where(eq(projects.id, ticket.projectId)).get(),
      );
      registrationValid = await git(project.repositoryPath, [
        'rev-parse',
        '--verify',
        acceptance.ref,
      ]).then(
        (sha) => sha === acceptance.commit,
        () => false,
      );
    }
    const source = this.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.ticketId, ticket.id))
      .orderBy(desc(workspaces.createdAt))
      .get();
    const workspace: {
      changed: boolean | null;
      hash: string | null;
      files: string;
      error: string | null;
    } = { changed: null, hash: null, files: '', error: null };
    if (source?.resourceStatus === 'ACTIVE') {
      try {
        const snapshot = await gitSnapshot(source.path);
        workspace.hash = snapshotHash(snapshot);
        workspace.changed = !result || JSON.stringify(snapshot) !== JSON.stringify(result.snapshot);
        workspace.files =
          snapshot.status ||
          (workspace.changed ? '工作区 HEAD 或固定成果版本已变化，请查看 Git Diff。' : '');
      } catch (error) {
        workspace.error = error instanceof Error ? error.message : String(error);
      }
    }
    const preparation = this.db
      .select()
      .from(actions)
      .where(eq(actions.projectId, project.id))
      .orderBy(desc(actions.createdAt))
      .all()
      .find((a) => a.integrationContext?.ticketId === ticket.id);
    return {
      resultId: result?.id ?? null,
      commit: result?.commit ?? null,
      acceptance,
      records,
      inputs,
      includedInDefaultBranch,
      registrationValid,
      mainline,
      workspace,
      preparation: preparation
        ? {
            id: preparation.id,
            status: preparation.status,
            workspaceId: preparation.workspaceId,
            testScope: preparation.testScope,
          }
        : null,
    };
  }
}
