import { eq, and, inArray } from 'drizzle-orm';
import {
  projects,
  runtimeConfigs,
  runs,
  jobs,
  agents,
  tickets,
  actions,
  messages,
  type Db,
} from '@workbench/database';
import { id, emit, requireValue, DomainError } from '@workbench/core';
import {
  CodexRuntime,
  processStart,
  stopOwnedGroup,
  type Runtime,
} from '@workbench/runtime-adapter';
import { resolve } from 'node:path';
export type RuntimeFactory = (projectId: string, cwd: string) => Runtime;
import { DockerWorkers } from './docker-workers.js';
export class Runtimes {
  readonly docker: DockerWorkers;
  worker(projectId: string, jobId?: string | null) {
    return (
      (jobId ? this.docker.running.get(jobId)?.runtime : undefined) ?? this.instances.get(projectId)
    );
  }
  isDocker(projectId: string, jobId?: string | null) {
    if (!jobId) return false;
    const j = this.db.select().from(jobs).where(eq(jobs.id, jobId)).get();
    return (
      j?.jobType === 'TICKET' &&
      this.db.select().from(projects).where(eq(projects.id, projectId)).get()?.developerMode ===
        'DOCKER'
    );
  }
  async stopJob(projectId: string, jobId: string, expected?: string) {
    if (this.isDocker(projectId, jobId) || this.docker.running.has(jobId))
      return this.docker.stop(jobId);
    return this.stop(projectId, expected);
  }

  readonly instances = new Map<string, Runtime>();
  private starting = new Map<string, Promise<Runtime>>();
  private stopping = new Map<string, Promise<void>>();
  private retries = new Map<string, { attempts: number; at: number; instanceId: string }>();
  private retired = new Map<string, Runtime>();
  private checking = new Set<string>();
  private checkedAt = new Map<string, number>();
  private cleanupAt = new Map<string, number>();
  private healthySince = new Map<string, number>();
  private closed = false;
  constructor(
    readonly db: Db,
    readonly root: string,
    readonly factory?: RuntimeFactory,
    notifyResources: (jobId: string) => void = () => {},
  ) {
    this.docker = new DockerWorkers(root, notifyResources);
  }
  config(projectId: string) {
    return requireValue(
      this.db.select().from(runtimeConfigs).where(eq(runtimeConfigs.projectId, projectId)).get(),
      'Runtime 配置',
    );
  }
  async start(projectId: string): Promise<Runtime> {
    if (this.closed) throw new Error('Runtime Manager 正在关闭');
    const stopping = this.stopping.get(projectId);
    if (stopping) await stopping;
    if (this.closed) throw new Error('Runtime Manager 正在关闭');
    if (this.retired.has(projectId)) await this.stop(projectId);
    if (this.starting.has(projectId)) return this.starting.get(projectId)!;
    const project = requireValue(
      this.db.select().from(projects).where(eq(projects.id, projectId)).get(),
      '项目',
    );
    if (project.status !== 'ACTIVE') throw new DomainError('PROJECT_INACTIVE', '请先启用项目');
    const current = this.instances.get(projectId);
    if (current) {
      try {
        await current.checkHealth?.();
        return current;
      } catch (error) {
        this.failed(projectId, current, error instanceof Error ? error : new Error(String(error)));
        throw error;
      }
    }
    const promise = (async () => {
      const previous = this.config(projectId);
      const runtime =
        this.factory?.(projectId, project.repositoryPath) ??
        new CodexRuntime({
          cwd: project.repositoryPath,
          logPath: resolve(this.root, 'logs', projectId, 'runtime.log'),
        });
      this.instances.set(projectId, runtime);
      runtime.onExit = (error) => this.failed(projectId, runtime, error);
      this.db
        .update(runtimeConfigs)
        .set({
          runtimeStatus: 'STARTING',
          instanceId: runtime.instanceId,
          error: null,
          updatedAt: Date.now(),
        })
        .where(eq(runtimeConfigs.projectId, projectId))
        .run();
      try {
        if (previous.pid) await stopOwnedGroup(previous.pid, previous.processStart);
        await runtime.start();
        if (this.instances.get(projectId) !== runtime)
          throw new Error('Codex Runtime 启动后提前退出');
        const pid = runtime.pid;
        const identity = pid ? await processStart(pid) : null;
        this.db.transaction((tx) => {
          tx.update(runtimeConfigs)
            .set({ runtimeStatus: 'RUNNING', pid, processStart: identity, updatedAt: Date.now() })
            .where(eq(runtimeConfigs.projectId, projectId))
            .run();
          emit(tx, projectId, 'runtime.status', { status: 'RUNNING' });
          tx.update(agents)
            .set({ status: 'IDLE', updatedAt: Date.now() })
            .where(and(eq(agents.projectId, projectId), eq(agents.status, 'ERROR')))
            .run();
        });
        this.healthySince.set(projectId, Date.now());
        return runtime;
      } catch (error) {
        this.scheduleRetry(projectId, runtime.instanceId);
        if (this.instances.get(projectId) === runtime) this.instances.delete(projectId);
        this.retired.set(projectId, runtime);
        this.block(projectId, error instanceof Error ? error.message : String(error));
        throw error;
      }
    })();
    this.starting.set(projectId, promise);
    try {
      return await promise;
    } finally {
      this.starting.delete(projectId);
    }
  }
  private failed(projectId: string, runtime: Runtime, error: Error) {
    // An old process can exit after a replacement has already started.
    if (this.closed || this.instances.get(projectId) !== runtime) return;
    this.instances.delete(projectId);
    this.retired.set(projectId, runtime);
    this.scheduleRetry(projectId, runtime.instanceId);
    try {
      this.block(projectId, error.message);
    } catch {
      /* Reconcile after a transient database write failure. */
    }
  }
  private scheduleRetry(projectId: string, instanceId: string) {
    const previous = this.retries.get(projectId);
    if (previous?.instanceId === instanceId) return;
    const attempts = (previous?.attempts ?? 0) + 1;
    this.retries.set(projectId, {
      attempts,
      instanceId,
      at: Date.now() + Math.min(30000, 1000 * 2 ** Math.min(attempts - 1, 5)),
    });
  }
  maintain() {
    if (this.closed) return;
    for (const project of this.db
      .select()
      .from(projects)
      .where(eq(projects.status, 'ACTIVE'))
      .all()) {
      if (this.starting.has(project.id) || this.stopping.has(project.id)) continue;
      if (this.retired.has(project.id)) {
        if ((this.cleanupAt.get(project.id) ?? 0) > Date.now()) continue;
        void this.stop(project.id)
          .then(() => this.maintain())
          .catch((error) => {
            this.cleanupAt.set(project.id, Date.now() + 30000);
            try {
              this.block(project.id, error instanceof Error ? error.message : String(error));
            } catch {}
          });
        continue;
      }
      const current = this.instances.get(project.id);
      if (current) {
        if (
          !this.checking.has(project.id) &&
          Date.now() - (this.checkedAt.get(project.id) ?? 0) >= 5000
        ) {
          this.checking.add(project.id);
          this.checkedAt.set(project.id, Date.now());
          void Promise.resolve()
            .then(() => current.checkHealth?.())
            .then(() => {
              if (Date.now() - (this.healthySince.get(project.id) ?? Date.now()) >= 60000)
                this.retries.delete(project.id);
            })
            .catch((error) =>
              this.failed(
                project.id,
                current,
                error instanceof Error ? error : new Error(String(error)),
              ),
            )
            .finally(() => this.checking.delete(project.id));
        }
        continue;
      }
      const config = this.config(project.id);
      if (!config.assistantEnabled && !config.monitorEnabled && !config.developerEnabled) continue;
      if ((this.retries.get(project.id)?.at ?? 0) > Date.now()) continue;
      void this.start(project.id).catch(() => {});
    }
  }
  block(projectId: string, error: string, restart = false) {
    this.db.transaction((tx) => {
      tx.update(runtimeConfigs)
        .set({ runtimeStatus: 'RECOVERING', error, updatedAt: Date.now() })
        .where(eq(runtimeConfigs.projectId, projectId))
        .run();
      const active = tx
        .select()
        .from(jobs)
        .where(and(eq(jobs.projectId, projectId), inArray(jobs.status, ['CLAIMED', 'RUNNING'])))
        .all();
      for (const job of active) {
        if (!restart && this.isDocker(projectId, job.id)) continue;
        tx.update(jobs)
          .set({ status: 'BLOCKED', error, updatedAt: Date.now() })
          .where(eq(jobs.id, job.id))
          .run();
        emit(tx, projectId, 'job.blocked', { jobId: job.id, error });
        if (job.jobType === 'TICKET')
          tx.update(tickets)
            .set({ status: 'BLOCKED', updatedAt: Date.now() })
            .where(eq(tickets.id, job.targetId))
            .run();
        else
          tx.update(actions)
            .set({ status: 'BLOCKED', updatedAt: Date.now() })
            .where(eq(actions.id, job.targetId))
            .run();
      }
      tx.update(agents)
        .set({ status: 'ERROR', updatedAt: Date.now() })
        .where(eq(agents.projectId, projectId))
        .run();
      emit(tx, projectId, 'runtime.status', { status: 'RECOVERING', error });
    });
  }
  async stop(projectId: string, expectedInstanceId?: string) {
    const owner = this.instances.get(projectId) ?? this.retired.get(projectId);
    if (expectedInstanceId && owner && owner.instanceId !== expectedInstanceId) return;
    const existing = this.stopping.get(projectId);
    if (existing) return existing;
    const promise = this.stopRuntime(projectId);
    this.stopping.set(projectId, promise);
    try {
      await promise;
    } finally {
      this.stopping.delete(projectId);
    }
  }
  private async stopRuntime(projectId: string) {
    const pending = this.starting.get(projectId);
    if (pending) await pending.catch(() => {});
    const runtime = this.instances.get(projectId) ?? this.retired.get(projectId);
    const config = this.config(projectId);
    if (runtime) {
      runtime.onExit = undefined;
      await runtime.stop();
      if (this.instances.get(projectId) === runtime) this.instances.delete(projectId);
      if (this.retired.get(projectId) === runtime) this.retired.delete(projectId);
    } else if (config.pid) await stopOwnedGroup(config.pid, config.processStart);
    this.db.transaction((tx) => {
      tx.update(runtimeConfigs)
        .set({
          runtimeStatus: 'STOPPED',
          pid: null,
          processStart: null,
          instanceId: null,
          updatedAt: Date.now(),
        })
        .where(eq(runtimeConfigs.projectId, projectId))
        .run();
      emit(tx, projectId, 'runtime.status', { status: 'STOPPED' });
    });
  }
  async recover() {
    const hasDocker = this.db
      .select()
      .from(projects)
      .where(eq(projects.developerMode, 'DOCKER'))
      .get();
    let dockerStopped = true;
    if (hasDocker)
      await this.docker.recover().catch(() => {
        dockerStopped = false;
      });
    const interrupted: { projectId: string; runIds: string[]; stopped: boolean; reason: string }[] =
      [];
    for (const config of this.db.select().from(runtimeConfigs).all()) {
      for (const message of this.db
        .select()
        .from(messages)
        .where(and(eq(messages.projectId, config.projectId), eq(messages.status, 'RUNNING')))
        .all()) {
        this.db
          .update(messages)
          .set({
            status: 'FAILED',
            content: `${message.content}\n\nBackend 已重启，本次回复未完成；历史内容已保留，可继续发送消息。`,
            updatedAt: Date.now(),
          })
          .where(eq(messages.id, message.id))
          .run();
      }
      const active = this.db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.projectId, config.projectId),
            inArray(runs.status, ['RUNNING', 'STARTING', 'WAITING_USER']),
          ),
        )
        .all();
      if (config.pid || active.length) {
        let error = 'Backend 重启：正在核验中断任务并准备自动恢复';
        let stopped = false;
        try {
          if (config.pid) {
            await stopOwnedGroup(config.pid, config.processStart);
            stopped = true;
          }
        } catch (e) {
          error += `；${e instanceof Error ? e.message : e}`;
        }
        if (active.some((r) => this.isDocker(config.projectId, r.jobId))) {
          stopped = dockerStopped && (stopped || !config.pid);
          if (!dockerStopped) error += '，无法确认原容器已停机';
        }
        interrupted.push({
          projectId: config.projectId,
          runIds: active.map((run) => run.id),
          stopped,
          reason: error,
        });
        this.block(config.projectId, error, true);
        for (const run of active)
          this.db
            .update(runs)
            .set({ status: 'BLOCKED', error, finishedAt: Date.now(), updatedAt: Date.now() })
            .where(eq(runs.id, run.id))
            .run();
        this.db
          .update(tickets)
          .set({ status: 'BLOCKED', updatedAt: Date.now() })
          .where(and(eq(tickets.projectId, config.projectId), eq(tickets.status, 'ANALYZING')))
          .run();
      } else
        this.db
          .update(runtimeConfigs)
          .set({ runtimeStatus: 'STOPPED', updatedAt: Date.now() })
          .where(eq(runtimeConfigs.projectId, config.projectId))
          .run();
    }
    return interrupted;
  }
  async close() {
    this.closed = true;
    await this.docker.close();
    for (const projectId of new Set([...this.instances.keys(), ...this.retired.keys()]))
      await this.stop(projectId).catch(() => {});
  }
}
