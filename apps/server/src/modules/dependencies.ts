import { eq, and, desc } from 'drizzle-orm';
import {
  tickets,
  ticketDependencies,
  ticketResults,
  runs,
  workspaces,
  deployments,
  type Db,
} from '@workbench/database';
import { id, stamp, DomainError, requireValue, emit } from '@workbench/core';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, gitSnapshot, sameSnapshot } from '../infrastructure/git.js';

import { acceptedReplay, ancestor, resultMessage, ticketSubject } from './git-history.js';
const identity = {
  GIT_AUTHOR_NAME: 'Workbench',
  GIT_AUTHOR_EMAIL: 'workbench@localhost',
  GIT_COMMITTER_NAME: 'Workbench',
  GIT_COMMITTER_EMAIL: 'workbench@localhost',
};
export class Dependencies {
  constructor(readonly db: Db) {}
  result(resultId: string) {
    return requireValue(
      this.db.select().from(ticketResults).where(eq(ticketResults.id, resultId)).get(),
      'Ticket 成果',
    );
  }
  edges(ticketId: string) {
    return this.db
      .select()
      .from(ticketDependencies)
      .where(eq(ticketDependencies.ticketId, ticketId))
      .all();
  }
  set(ticketId: string, dependsOn: string[]) {
    const ticket = requireValue(
      this.db.select().from(tickets).where(eq(tickets.id, ticketId)).get(),
    );
    if (ticket.purpose !== 'DEVELOPMENT')
      throw new DomainError('INVALID_DEPENDENCY', '只有研发 Ticket 可以设置依赖');
    const ids = [...new Set(dependsOn)];
    const adjacency = new Map<string, string[]>();
    for (const e of this.db
      .select()
      .from(ticketDependencies)
      .where(eq(ticketDependencies.projectId, ticket.projectId))
      .all()) {
      adjacency.set(e.ticketId, [...(adjacency.get(e.ticketId) ?? []), e.dependsOnId]);
    }
    adjacency.set(ticketId, ids);
    for (const parentId of ids) {
      const parent = this.db.select().from(tickets).where(eq(tickets.id, parentId)).get();
      if (!parent || parent.projectId !== ticket.projectId || parent.purpose !== 'DEVELOPMENT')
        throw new DomainError('INVALID_DEPENDENCY', '依赖必须是同一项目的研发 Ticket');
    }
    const visiting = new Set<string>(),
      visited = new Set<string>();
    const visit = (key: string) => {
      if (visiting.has(key))
        throw new DomainError('DEPENDENCY_CYCLE', 'Ticket 不能依赖自己或形成循环依赖');
      if (visited.has(key)) return;
      visiting.add(key);
      for (const next of adjacency.get(key) ?? []) visit(next);
      visiting.delete(key);
      visited.add(key);
    };
    visit(ticketId);
    this.db.delete(ticketDependencies).where(eq(ticketDependencies.ticketId, ticketId)).run();
    for (const parentId of ids)
      this.db
        .insert(ticketDependencies)
        .values({ id: id(), projectId: ticket.projectId, ticketId, dependsOnId: parentId })
        .run();
  }
  state(ticketId: string): { ready: boolean; reasons: string[]; inputs: Record<string, string> } {
    const inputs: Record<string, string> = {},
      reasons: string[] = [];
    for (const edge of this.edges(ticketId)) {
      const parent = requireValue(
        this.db.select().from(tickets).where(eq(tickets.id, edge.dependsOnId)).get(),
      );
      const label = `T-${parent.id.slice(0, 8).toUpperCase()} ${parent.title}`;
      if (!['REVIEW', 'DONE'].includes(parent.status) || !parent.currentResultId) {
        reasons.push(
          `${label}：${['REVIEW', 'DONE'].includes(parent.status) ? '等待成果快照' : parent.status}`,
        );
        continue;
      }
      const result = this.result(parent.currentResultId);
      for (const [ancestorId, resultId] of Object.entries({
        ...result.inputs,
        [parent.id]: result.id,
      })) {
        const ancestor = this.db.select().from(tickets).where(eq(tickets.id, ancestorId)).get();
        if (
          !ancestor ||
          !['REVIEW', 'DONE'].includes(ancestor.status) ||
          ancestor.currentResultId !== resultId
        )
          reasons.push(`${label} 使用的上游成果已更新或正在返工`);
        if (inputs[ancestorId] && inputs[ancestorId] !== resultId)
          reasons.push(`${label} 与其他依赖使用了不同的上游版本`);
        inputs[ancestorId] = resultId;
      }
    }
    return { ready: !reasons.length, reasons: [...new Set(reasons)], inputs };
  }
  details(ticketId: string) {
    const ticket = requireValue(
      this.db.select().from(tickets).where(eq(tickets.id, ticketId)).get(),
    );
    const state = this.state(ticketId);
    const summarize = (key: string) => {
      const t = requireValue(this.db.select().from(tickets).where(eq(tickets.id, key)).get());
      return { id: t.id, title: t.title, status: t.status, currentResultId: t.currentResultId };
    };
    const workspace = this.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.ticketId, ticketId))
      .orderBy(desc(workspaces.createdAt))
      .get();
    const used =
      ticket.currentResultId && ['REVIEW', 'DONE'].includes(ticket.status)
        ? this.result(ticket.currentResultId).inputs
        : (workspace?.dependencyInputs ?? {});
    const stale = Object.entries(used).some(([key, value]) => {
      const t = this.db.select().from(tickets).where(eq(tickets.id, key)).get();
      return !t || !['REVIEW', 'DONE'].includes(t.status) || t.currentResultId !== value;
    });
    return {
      ...state,
      stale,
      usedInputs: used,
      dependencies: this.edges(ticketId).map((e) => summarize(e.dependsOnId)),
      dependents: this.db
        .select()
        .from(ticketDependencies)
        .where(eq(ticketDependencies.dependsOnId, ticketId))
        .all()
        .map((e) => summarize(e.ticketId)),
    };
  }
  async capture(
    ticketId: string,
    runId: string,
    workspaceId: string,
    summary?: string,
    rebasedCommit?: string,
  ) {
    const workspace = requireValue(
      this.db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).get(),
    );
    const inputs = workspace.dependencyInputs ?? {};
    const snapshot = await gitSnapshot(workspace.path);
    const existing = this.db
      .select()
      .from(ticketResults)
      .where(eq(ticketResults.runId, runId))
      .get();
    if (existing) {
      if (!sameSnapshot(existing.snapshot, snapshot))
        throw new DomainError('WORKSPACE_CHANGED', '验证后源码发生变化，需要重新测试并保存成果');
      return existing;
    }
    const ticket = requireValue(
      this.db.select().from(tickets).where(eq(tickets.id, ticketId)).get(),
      'Ticket',
    );
    const current = ticket.currentResultId;
    if (current) {
      const previous = this.result(current);
      if (
        sameSnapshot(previous.snapshot, snapshot) &&
        JSON.stringify(previous.inputs) === JSON.stringify(inputs)
      )
        return previous;
    }
    for (const resultId of Object.values(inputs)) {
      const upstream = this.result(resultId);
      if (await acceptedReplay(this.db, workspace.path, upstream.ticketId, upstream.commit, 'HEAD'))
        continue;
      await git(workspace.path, ['merge-base', '--is-ancestor', upstream.commit, 'HEAD']).catch(
        () => {
          throw new DomainError(
            'INTEGRATION_INCOMPLETE',
            `请先在当前 Ticket 分支合并依赖成果 ${upstream.commit}，解决冲突并提交合并；不要修改主分支。`,
          );
        },
      );
    }
    if (await git(workspace.path, ['ls-files', '--unmerged']))
      throw new DomainError('INTEGRATION_INCOMPLETE', '依赖合并仍有未解决的冲突');
    const temp = await mkdtemp(join(tmpdir(), 'workbench-result-'));
    try {
      const env = { ...identity, GIT_INDEX_FILE: join(temp, 'index') };
      await git(workspace.path, ['read-tree', 'HEAD'], undefined, env);
      await git(workspace.path, ['add', '-A', '--', '.'], undefined, env);
      const tree = await git(workspace.path, ['write-tree'], undefined, env);
      const previous = current ? this.result(current).commit : null;
      const parents = [snapshot.head];
      if (rebasedCommit && !(await ancestor(workspace.path, rebasedCommit, snapshot.head)))
        throw new DomainError('WORKSPACE_CHANGED', '变基后的固定成果不在当前工作区历史中');
      if (
        previous &&
        previous !== snapshot.head &&
        !rebasedCommit &&
        !(await acceptedReplay(this.db, workspace.path, ticketId, previous, snapshot.head))
      ) {
        if (await ancestor(workspace.path, snapshot.head, previous)) parents[0] = previous;
        else if (!(await ancestor(workspace.path, previous, snapshot.head))) parents.push(previous);
      }
      const description =
        summary ??
        this.db.select({ report: runs.report }).from(runs).where(eq(runs.id, runId)).get()?.report
          ?.summary;
      const commit =
        rebasedCommit === snapshot.head &&
        tree === (await git(workspace.path, ['rev-parse', 'HEAD^{tree}']))
          ? snapshot.head
          : await git(
              workspace.path,
              [
                'commit-tree',
                tree,
                ...parents.flatMap((parent) => ['-p', parent]),
                '-m',
                resultMessage(
                  ticketId,
                  ticket.title,
                  typeof description === 'string' ? description : '',
                ),
              ],
              undefined,
              env,
            );
      if (!sameSnapshot(snapshot, await gitSnapshot(workspace.path)))
        throw new DomainError('WORKSPACE_CHANGED', '保存成果期间工作区发生变化，请重新验证');
      const result = {
        id: id(),
        projectId: workspace.projectId,
        ticketId,
        runId,
        workspaceId,
        commit,
        snapshot,
        inputs,
        ...stamp(),
      };
      await git(workspace.path, ['update-ref', `refs/workbench/results/${result.id}`, commit]);
      this.db.insert(ticketResults).values(result).run();
      return result;
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  async mergeInputs(path: string, inputs: Record<string, string>) {
    for (const resultId of Object.values(inputs)) {
      const result = this.result(resultId);
      if (
        await git(path, ['merge-base', '--is-ancestor', result.commit, 'HEAD']).then(
          () => true,
          () => false,
        )
      )
        continue;
      if (await acceptedReplay(this.db, path, result.ticketId, result.commit, 'HEAD')) continue;
      const ticket = requireValue(
        this.db.select().from(tickets).where(eq(tickets.id, result.ticketId)).get(),
      );
      try {
        await git(
          path,
          [
            'merge',
            '--no-edit',
            '--ff',
            '-m',
            '集成 ' + ticketSubject(ticket.id, ticket.title),
            result.commit,
          ],
          undefined,
          identity,
        );
      } catch (error) {
        if (await git(path, ['ls-files', '--unmerged'])) return; // Developer resolves, then integrates remaining inputs.
        throw error;
      }
    }
  }
  covers(deploymentId: string, ticketId: string) {
    const d = this.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    const t = this.db.select().from(tickets).where(eq(tickets.id, ticketId)).get();
    if (!d || !t || d.batchActionId || d.projectId !== t.projectId) return false;
    if (!d.resultId) return d.ticketId === ticketId && !t.currentResultId; // Legacy verified deployments.
    const result = this.result(d.resultId);
    return Boolean(
      t.currentResultId &&
      (result.ticketId === ticketId
        ? result.id === t.currentResultId
        : result.inputs[ticketId] === t.currentResultId),
    );
  }
  async captureLegacy(projectId: string) {
    const requested = new Set(
      this.db
        .select()
        .from(ticketDependencies)
        .where(eq(ticketDependencies.projectId, projectId))
        .all()
        .map((e) => e.dependsOnId),
    );
    for (const ticketId of requested) {
      const ticket = requireValue(
        this.db.select().from(tickets).where(eq(tickets.id, ticketId)).get(),
      );
      if (ticket.currentResultId || !['REVIEW', 'DONE'].includes(ticket.status)) continue;
      const run = this.db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.ticketId, ticketId),
            eq(runs.role, 'DEVELOPER'),
            eq(runs.status, 'COMPLETED'),
          ),
        )
        .orderBy(desc(runs.createdAt))
        .all()
        .find((candidate) => candidate.workspaceId && candidate.resumeContext?.snapshot);
      if (!run?.workspaceId || !run.resumeContext?.snapshot) continue;
      const workspace = requireValue(
        this.db.select().from(workspaces).where(eq(workspaces.id, run.workspaceId)).get(),
      );
      if (!sameSnapshot(run.resumeContext.snapshot, await gitSnapshot(workspace.path))) continue;
      const result = await this.capture(
        ticketId,
        run.id,
        run.workspaceId,
        typeof run.report?.summary === 'string' ? run.report.summary : undefined,
      );
      this.db
        .update(tickets)
        .set({ currentResultId: result.id })
        .where(eq(tickets.id, ticketId))
        .run();
      // Bind only deployments whose actual saved source snapshot matches the verified result.
      for (const d of this.db
        .select()
        .from(deployments)
        .where(and(eq(deployments.ticketId, ticketId), eq(deployments.status, 'READY')))
        .all()) {
        if (sameSnapshot(d.snapshot, result.snapshot))
          this.db
            .update(deployments)
            .set({ resultId: result.id })
            .where(eq(deployments.id, d.id))
            .run();
      }
      emit(this.db, projectId, 'ticket.result_saved', {
        ticketId,
        resultId: result.id,
        legacy: true,
      });
    }
  }
}
