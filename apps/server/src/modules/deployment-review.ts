import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  actions,
  deployments,
  projects,
  tickets,
  ticketResults,
  type Db,
} from '@workbench/database';
import { requireValue } from '@workbench/core';
import type { DeploymentReview } from '@workbench/shared';

export function deploymentReview(db: Db, projectId: string): DeploymentReview {
  const project = requireValue(
    db.select().from(projects).where(eq(projects.id, projectId)).get(),
    '项目',
  );
  const allTickets = db.select().from(tickets).where(eq(tickets.projectId, projectId)).all();
  // Select metadata only: Git diffs, frozen scripts and recipe configuration do
  // not belong in this frequently-polled view.
  const records = db
    .select({
      id: deployments.id,
      ticketId: deployments.ticketId,
      resultId: deployments.resultId,
      status: deployments.status,
      artifactStatus: deployments.artifactStatus,
      url: deployments.url,
      createdAt: deployments.createdAt,
    })
    .from(deployments)
    .where(eq(deployments.projectId, projectId))
    .orderBy(desc(deployments.createdAt))
    .all();
  const commits = new Map(
    db
      .select({ id: ticketResults.id, commit: ticketResults.commit })
      .from(ticketResults)
      .where(eq(ticketResults.projectId, projectId))
      .all()
      .map((r) => [r.id, r.commit]),
  );
  const live = records.find((d) => d.id === project.currentDeploymentId && d.status === 'READY');
  const owner = allTickets.find((t) => t.id === live?.ticketId);
  const pending = db
    .select()
    .from(actions)
    .where(
      and(
        eq(actions.projectId, projectId),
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
    .all();
  return {
    projectId,
    current:
      live && owner
        ? {
            id: live.id,
            ticketId: owner.id,
            ticketTitle: owner.title,
            resultId: live.resultId,
            commit: live.resultId ? (commits.get(live.resultId) ?? null) : null,
            url: live.url,
            createdAt: live.createdAt,
            latestResult: live.resultId === owner.currentResultId,
          }
        : null,
    candidates: allTickets
      .filter(
        (t) =>
          t.purpose === 'DEVELOPMENT' &&
          (t.status === 'REVIEW' || (t.id === owner?.id && t.status === 'DONE')),
      )
      .map((t) => {
        const active = pending.find(
          (a) => a.deploymentTicketId === t.id || a.integrationContext?.ticketId === t.id,
        );
        const artifact = records.find(
          (d) =>
            d.ticketId === t.id &&
            d.resultId === t.currentResultId &&
            d.status === 'READY' &&
            d.artifactStatus === 'ACTIVE',
        );
        const current = live?.ticketId === t.id && live.resultId === t.currentResultId;
        const mode =
          project.deploymentMode === 'NONE' ||
          !t.currentResultId ||
          !commits.has(t.currentResultId) ||
          (t.status !== 'REVIEW' && !current)
            ? 'UNAVAILABLE'
            : current
              ? 'CURRENT'
              : artifact
                ? 'ARTIFACT'
                : 'PREPARE';
        return {
          ticketId: t.id,
          title: t.title,
          resultId: t.currentResultId,
          commit: t.currentResultId ? (commits.get(t.currentResultId) ?? null) : null,
          mode,
          artifactId: artifact?.id ?? null,
          reason:
            mode === 'CURRENT'
              ? '该 Ticket 的最新成果正在验收站点生效。'
              : mode === 'ARTIFACT'
                ? '复用已验证的保留产物，执行发布与站点校验。'
                : mode === 'PREPARE'
                  ? '可复用产物已不可用；将从固定成果创建独立工作区，同步最新主分支并按所选回归范围处理，再构建部署。可能生成新的待验收成果，不收集原工作区后续修改。'
                  : '当前没有可切换的固定成果或项目未启用部署。',
          pending: active
            ? { actionId: active.id, status: active.status, testScope: active.testScope }
            : null,
        };
      }),
  };
}
