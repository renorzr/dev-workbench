import { and, desc, eq, inArray, isNull, or, ne, sql } from 'drizzle-orm';
import {
  actions,
  deployments,
  executionEvents,
  projects,
  tickets,
  ticketResults,
  workspaces,
  type Db,
} from '@workbench/database';
import { id, stamp, emit, requireValue, DomainError } from '@workbench/core';
import { processStart, processGroupMembers, stopOwnedGroup } from '@workbench/runtime-adapter';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, appendFile, cp, statfs } from 'node:fs/promises';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import { z } from 'zod';
import { gitFile, gitSnapshot, sameSnapshot } from '../infrastructure/git.js';
import { Dependencies } from './dependencies.js';
import { reviewAllowed } from './batch-review.js';
import { Mainline } from './mainline.js';
import { currentSteps, milestones } from './deployment-activity.js';
import type { JobDeployment } from '@workbench/shared';
import { progressReader, type FileProgress } from './deployment-progress.js';
import { StaticPublications } from './static-publications.js';
import {
  publishedResourcePolicy,
  publishedResources,
  registerPublishedResources,
} from '../infrastructure/published-resources.js';

export const deploymentConfigSchema = z
  .object({
    version: z.literal(1),
    url: z
      .string()
      .url()
      .refine((s) => {
        const u = new URL(s);
        return (
          u.protocol === 'https:' ||
          (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
        );
      }, '验收地址须使用 HTTPS；回环地址可用于内部检查'),
    build: z.string().trim().min(1),
    deploy: z.union([z.string().trim().min(1), z.object({ type: z.literal('static') }).strict()]),
    verify: z.union([z.string().trim().min(1), z.literal(false)]),
    rollback: z.union([z.string().trim().min(1), z.literal(false)]).optional(),
    // Opt in only when publish/verify/rollback use frozen artifacts exclusively.
    artifactExecution: z.boolean().default(false),
    artifactManifestPaths: z.array(z.string().min(1)).default([]),
    publishedResources: publishedResourcePolicy.optional(),
    scripts: z.array(z.string().min(1)).default([]),
    versionPath: z.string().startsWith('/').default('/.workbench-deployment.json'),
    timeoutSeconds: z.number().int().min(1).max(14400).default(1800),
  })
  .strict();
type Config = z.infer<typeof deploymentConfigSchema>;
type Deployment = typeof deployments.$inferSelect;
interface DeploymentInput {
  batchActionId?: string;
  projectId: string;
  ticketId: string;
  jobId: string;
  runId: string;
  workspaceId: string;
  resultId?: string;
}
export class DeploymentFailure extends Error {
  constructor(
    message: string,
    readonly deploymentId: string,
    readonly stopped = true,
  ) {
    super(message);
  }
}
export class DeploymentInterrupted extends DeploymentFailure {}
const hash = (value: unknown) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');

export class Deployments {
  readonly staticPublications: StaticPublications;
  private progress = new Map<string, FileProgress>();
  fileProgress(deploymentId: string) {
    return this.progress.get(deploymentId);
  }
  private activity = new Map<
    string,
    Pick<JobDeployment, 'steps' | 'lastOutputAt' | 'milestones'>
  >();
  jobDeployments(projectId: string) {
    const d = deployments;
    const records = new Map<string, JobDeployment>();
    const rows = this.db
      .select({
        id: d.id,
        jobId: d.jobId,
        runId: d.runId,
        status: d.status,
        phase: d.phase,
        createdAt: d.createdAt,
        finishedAt: d.finishedAt,
        phaseTimes: d.phaseTimes,
      })
      .from(d)
      .where(eq(d.projectId, projectId))
      .orderBy(desc(d.createdAt))
      .all();
    for (const { jobId, ...row } of rows) {
      if (records.has(jobId)) continue;
      records.set(jobId, {
        ...row,
        ...this.activity.get(row.id),
        progress: this.fileProgress(row.id),
      });
    }
    return records;
  }
  private active = new Map<string, { stop: () => Promise<void> }>();
  private interrupted = new Set<string>();
  private closing = false;
  constructor(
    readonly db: Db,
    readonly root: string,
  ) {
    this.staticPublications = new StaticPublications(db, root);
  }
  get(deploymentId: string) {
    return requireValue(
      this.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get(),
      '部署',
    );
  }
  private recipeContract(d: Deployment) {
    const { staticPublication: _staticPublication, ...recipe } = d.executionContract ?? {};
    return recipe;
  }
  list(ticketId: string) {
    const ticket = requireValue(
      this.db.select().from(tickets).where(eq(tickets.id, ticketId)).get(),
    );
    // Restrict the query before SQLite returns large snapshots and frozen recipes.
    const coveringResults = this.db
      .select({ id: ticketResults.id })
      .from(ticketResults)
      .where(
        and(
          eq(ticketResults.projectId, ticket.projectId),
          ne(ticketResults.ticketId, ticket.id),
          sql`EXISTS (SELECT 1 FROM json_each(${ticketResults.inputs}) WHERE key = ${ticket.id} AND value = ${ticket.currentResultId})`,
        ),
      );
    return this.db
      .select()
      .from(deployments)
      .where(
        and(
          eq(deployments.projectId, ticket.projectId),
          or(
            eq(deployments.ticketId, ticket.id),
            ticket.currentResultId
              ? and(
                  isNull(deployments.batchActionId),
                  inArray(deployments.resultId, coveringResults),
                )
              : undefined,
          ),
        ),
      )
      .orderBy(desc(deployments.createdAt))
      .all();
  }
  required(projectId: string) {
    return (
      requireValue(this.db.select().from(projects).where(eq(projects.id, projectId)).get(), '项目')
        .deploymentMode !== 'NONE'
    );
  }
  private update(deploymentId: string, values: Partial<Deployment>) {
    this.db.transaction((tx) => {
      if (values.phase) {
        const current = this.get(deploymentId);
        if (current.phase !== values.phase)
          values.phaseTimes = [
            ...(current.phaseTimes ?? [{ phase: current.phase, startedAt: current.createdAt }]),
            { phase: values.phase, startedAt: Date.now() },
          ];
      }
      tx.update(deployments)
        .set({ ...values, updatedAt: Date.now() })
        .where(eq(deployments.id, deploymentId))
        .run();
      const d = tx.select().from(deployments).where(eq(deployments.id, deploymentId)).get()!;
      emit(tx, d.projectId, 'deployment.updated', {
        deploymentId,
        ticketId: d.ticketId,
        jobId: d.jobId,
        runId: d.runId,
        status: d.status,
        phase: d.phase,
        error: d.error,
      });
    });
  }
  async configuration(projectId: string, source?: { path: string; commit: string }) {
    const p = requireValue(this.db.select().from(projects).where(eq(projects.id, projectId)).get());
    const configRelative = relative(
      p.repositoryPath,
      resolve(p.repositoryPath, p.deploymentConfigPath),
    );
    const path = resolve(source?.path ?? p.repositoryPath, configRelative);
    try {
      if (configRelative === '..' || configRelative.startsWith('../') || isAbsolute(configRelative))
        throw new Error('部署配置必须位于项目内，才能随 Ticket 成果保存和验收');
      const bytes = source
        ? await gitFile(source.path, source.commit, configRelative)
        : await readFile(path);
      const config = deploymentConfigSchema.parse(JSON.parse(bytes.toString('utf8')));
      return { mode: p.deploymentMode, path, valid: true, config, error: null };
    } catch (error) {
      return {
        mode: p.deploymentMode,
        path,
        valid: false,
        config: null,
        error: `部署配置不可用：${error instanceof Error ? error.message : error}`,
      };
    }
  }
  async ticketConfiguration(ticketId: string) {
    const ticket = requireValue(
      this.db.select().from(tickets).where(eq(tickets.id, ticketId)).get(),
      'Ticket',
    );
    const project = requireValue(
      this.db.select().from(projects).where(eq(projects.id, ticket.projectId)).get(),
      '项目',
    );
    const result = new Dependencies(this.db).result(
      requireValue(ticket.currentResultId, '部署源码成果'),
    );
    // The primary repository supplies the Git object store only, not its files.
    return this.configuration(ticket.projectId, {
      path: project.repositoryPath,
      commit: result.commit,
    });
  }
  private async prepare(input: DeploymentInput) {
    const deploymentId = id();
    const p = requireValue(
      this.db.select().from(projects).where(eq(projects.id, input.projectId)).get(),
    );
    const artifactPath = resolve(this.root, 'artifacts/deployments', deploymentId);
    this.db
      .insert(deployments)
      .values({
        id: deploymentId,
        ...input,
        artifactPath,
        status: 'RUNNING',
        phase: 'CONFIGURING',
        previousDeploymentId: p.currentDeploymentId,
        ...stamp(),
      })
      .run();
    try {
      const workspace = requireValue(
        this.db.select().from(workspaces).where(eq(workspaces.id, input.workspaceId)).get(),
      );
      const snapshot = await gitSnapshot(workspace.path);
      const result = new Dependencies(this.db).result(requireValue(input.resultId, '部署源码成果'));
      if (
        result.projectId !== input.projectId ||
        result.ticketId !== input.ticketId ||
        result.workspaceId !== input.workspaceId ||
        !sameSnapshot(result.snapshot, snapshot)
      )
        throw new Error('部署源码与已保存的 Ticket 成果不一致，请重新测试并保存成果');
      await new Mainline(this.db).assertContainsMain(input.projectId, result.commit);
      const configuration = await this.configuration(input.projectId, {
        path: workspace.path,
        commit: result.commit,
      });
      if (!configuration.config) throw new Error(configuration.error!);
      const config = configuration.config;
      const staticPublication = await this.staticPublications.contract(input.projectId);
      if (typeof config.deploy !== 'string' && !staticPublication)
        throw Error('静态发布需要先登记站点目录');
      if (staticPublication && !config.artifactExecution)
        throw new Error('托管静态站点需要支持 artifactExecution 的冻结产物配方');
      const scriptsPath = resolve(artifactPath, 'scripts');
      await mkdir(scriptsPath, { recursive: true });
      const scriptHashes: Record<string, string> = {};
      for (const file of config.scripts) {
        const target = resolve(scriptsPath, file);
        if (
          isAbsolute(file) ||
          file.split('/').includes('..') ||
          !relative(scriptsPath, target) ||
          relative(scriptsPath, target).startsWith('..')
        )
          throw new Error('scripts 必须使用配置目录内的相对路径');
        const source = resolve(dirname(configuration.path), file);
        const bytes = await gitFile(
          workspace.path,
          result.commit,
          relative(workspace.path, source),
        );
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes);
        scriptHashes[file] = createHash('sha256').update(bytes).digest('hex');
      }
      await writeFile(resolve(artifactPath, 'deploy.json'), JSON.stringify(config, null, 2));
      this.update(deploymentId, {
        config,
        configHash: hash({ config, scriptHashes }),
        sourceHash: hash(snapshot),
        snapshot,
        url: config.url,
        stopConfirmed: true,
        phase: 'BUILDING',
        ...(staticPublication
          ? { executionContract: { artifactExecution: true, staticPublication } }
          : {}),
      });
      await this.manifest(this.get(deploymentId));
      return this.get(deploymentId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.update(deploymentId, {
        status: 'FAILED',
        error: message,
        finishedAt: Date.now(),
        stopConfirmed: true,
      });
      throw new DeploymentFailure(message, deploymentId);
    }
  }
  private async manifest(d: Deployment) {
    await writeFile(
      resolve(d.artifactPath, 'manifest.json'),
      JSON.stringify(
        {
          deploymentId: d.id,
          projectId: d.projectId,
          ticketId: d.ticketId,
          runId: d.runId,
          sourceHash: d.sourceHash,
          configHash: d.configHash,
          ...(d.resultId
            ? {
                resultId: d.resultId,
                sourceCommit: new Dependencies(this.db).result(d.resultId).commit,
              }
            : {}),
          createdAt: d.createdAt,
        },
        null,
        2,
      ),
    );
  }
  private async prepareArtifact(input: DeploymentInput, artifactId: string) {
    const source = this.get(artifactId);
    if (source.batchActionId)
      throw new DeploymentFailure('历史集成请从集成验收面板重新组合', artifactId);
    if (
      source.status !== 'READY' ||
      source.artifactStatus !== 'ACTIVE' ||
      source.projectId !== input.projectId ||
      source.ticketId !== input.ticketId
    )
      throw new DeploymentFailure('历史部署产物不可用', artifactId);
    const deploymentId = id();
    const artifactPath = resolve(this.root, 'artifacts/deployments', deploymentId);
    const project = requireValue(
      this.db.select().from(projects).where(eq(projects.id, input.projectId)).get(),
    );
    const staticPublication = await this.staticPublications.contract(input.projectId);
    if (
      staticPublication &&
      (source.executionContract?.artifactExecution ?? source.config?.artifactExecution) !== true
    )
      throw new DeploymentFailure(
        '此历史配方不能在独立静态发布目录执行，请重新验证部署',
        artifactId,
      );
    this.db
      .insert(deployments)
      .values({
        ...source,
        ...input,
        id: deploymentId,
        workspaceId: source.workspaceId,
        artifactPath,
        previousDeploymentId: project.currentDeploymentId,
        restoredFromId: source.id,
        ...(staticPublication
          ? {
              executionContract: {
                ...source.executionContract,
                artifactExecution: true,
                staticPublication,
              },
            }
          : {}),
        artifactStatus: 'ACTIVE',
        artifactCleanupReason: null,
        artifactCleanupCheckedAt: null,
        artifactCleanedAt: null,
        status: 'RUNNING',
        phase: 'PUBLISHING',
        phaseTimes: [{ phase: 'PUBLISHING', startedAt: Date.now() }],
        pid: null,
        processStart: null,
        stopConfirmed: true,
        error: null,
        finishedAt: null,
        recoveryAttempts: 0,
        ...stamp(),
      })
      .run();
    try {
      await cp(source.artifactPath, artifactPath, {
        recursive: true,
        filter: (path) =>
          ![
            'before',
            'changes.json',
            'deployment.log',
            'published-resources.json',
            '.publication',
            'static-publication.json',
          ].includes(relative(source.artifactPath, path).split('/')[0]!),
      });
      const d = this.get(deploymentId);
      await this.manifest(d);
      const config = deploymentConfigSchema.parse({ ...d.config, ...this.recipeContract(d) });
      for (const file of config.artifactManifestPaths) {
        const target = resolve(artifactPath, file);
        if (isAbsolute(file) || !target.startsWith(artifactPath + '/'))
          throw new Error('产物版本标识路径无效');
        const marker = JSON.parse(await readFile(target, 'utf8'));
        if (
          marker.deploymentId !== source.id ||
          marker.configHash !== source.configHash ||
          marker.sourceHash !== source.sourceHash
        )
          throw new Error('历史产物中的源码或配置标识不一致');
        await cp(resolve(artifactPath, 'manifest.json'), target);
      }
      const resources = await publishedResources(source.artifactPath);
      await writeFile(
        resolve(artifactPath, 'published-resources.json'),
        JSON.stringify({ directories: [], images: resources.images }),
      );
      return d;
    } catch (error) {
      const message = `历史产物复制失败：${error instanceof Error ? error.message : error}`;
      this.update(deploymentId, { status: 'FAILED', error: message, finishedAt: Date.now() });
      throw new DeploymentFailure(message, deploymentId);
    }
  }
  private environment(d: Deployment, cwd: string) {
    return {
      ...process.env,
      WORKBENCH_PROJECT_ID: d.projectId,
      WORKBENCH_TICKET_ID: d.ticketId,
      WORKBENCH_JOB_ID: d.jobId,
      WORKBENCH_RUN_ID: d.runId,
      WORKBENCH_DEPLOYMENT_ID: d.id,
      WORKBENCH_SOURCE_DIR: cwd === d.artifactPath ? '' : cwd,
      WORKBENCH_RESULT_ID: d.resultId ?? '',
      WORKBENCH_SOURCE_COMMIT: d.resultId
        ? new Dependencies(this.db).result(d.resultId).commit
        : '',
      WORKBENCH_ARTIFACT_DIR: d.artifactPath,
      WORKBENCH_DEPLOY_SCRIPTS_DIR: resolve(d.artifactPath, 'scripts'),
      WORKBENCH_DEPLOYMENT_MANIFEST: resolve(d.artifactPath, 'manifest.json'),
      WORKBENCH_PREVIOUS_DEPLOYMENT_ID: d.previousDeploymentId ?? '',
      WORKBENCH_PREVIOUS_ARTIFACT_DIR: d.previousDeploymentId
        ? this.get(d.previousDeploymentId).artifactPath
        : '',
      WORKBENCH_DEPLOY_URL: d.url ?? '',
    };
  }
  private event(d: Deployment, type: string, payload: Record<string, unknown>) {
    this.db.transaction((tx) => {
      tx.insert(executionEvents)
        .values({ id: id(), projectId: d.projectId, runId: d.runId, type, payload, ...stamp() })
        .run();
      emit(tx, d.projectId, 'run.updated', { runId: d.runId, method: type });
    });
  }
  private async command(
    d: Deployment,
    config: Config,
    phase: string,
    command: string,
    cwd: string,
  ) {
    if (this.closing || this.interrupted.has(d.jobId))
      throw new DeploymentInterrupted('部署已中断', d.id);
    const invocation = await this.staticPublications.command(d, phase, command, cwd);
    this.update(d.id, {
      status: 'RUNNING',
      phase,
      pid: null,
      processStart: null,
      stopConfirmed: false,
    });
    const itemId = `deployment-${d.id}-${phase}-${id()}`;
    const startedAt = Date.now();
    const item = { id: itemId, type: 'commandExecution', command, cwd, status: 'inProgress' };
    await appendFile(resolve(d.artifactPath, 'deployment.log'), `\n[${phase}] ${command}\n`);
    const common = {
      threadId: `deployment-${d.id}`,
      turnId: `deployment-${d.id}`,
      deploymentId: d.id,
      phase,
    };
    this.event(d, 'item/started', { ...common, item });
    const child = spawn(invocation.file, invocation.args, {
      cwd,
      env: this.environment(d, cwd),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let spawnError: Error | null = null;
    const finished = new Promise<{ code: number | null; signal: string | null }>((done) => {
      child.once('error', (error) => {
        spawnError = error;
        done({ code: null, signal: null });
      });
      child.once('close', (code, signal) => done({ code, signal }));
    });
    const live: { steps: string[]; milestones: string[]; lastOutputAt?: number } = {
      steps: [],
      milestones: [],
    };
    this.activity.set(d.id, live);
    let output = '';
    const log = (chunk: Buffer) => {
      live.lastOutputAt = Date.now();
      const delta = chunk.toString();
      output = (output + delta).slice(-128000);
      const recent = milestones(output);
      if (recent.length) live.milestones = recent;
      this.event(d, 'item/commandExecution/outputDelta', { ...common, itemId, delta });
      void appendFile(resolve(d.artifactPath, 'deployment.log'), delta).catch(() => {});
    };
    const track = progressReader((value) => this.progress.set(d.id, value));
    child.stdout.on('data', track);
    child.stdout.on('data', log);
    child.stderr.on('data', log);
    const pid = child.pid;
    const identity = pid ? await processStart(pid) : null;
    this.update(d.id, { pid: pid ?? null, processStart: identity });
    let timedOut = false;
    let stopError: unknown;
    let stopFailed!: (error: Error) => void;
    const stopFailure = new Promise<never>((_, reject) => {
      stopFailed = reject;
    });
    void stopFailure.catch(() => {});
    const stop = async () => {
      try {
        if (pid) await stopOwnedGroup(pid, identity);
      } catch (error) {
        stopError = error;
        stopFailed(new DeploymentFailure(`无法确认部署进程已停止：${error}`, d.id, false));
        throw error;
      }
    };
    this.active.set(d.jobId, { stop });
    // Cancellation can arrive while /proc identity is being read, before the
    // child has been registered in `active`.
    if (this.closing || this.interrupted.has(d.jobId)) void stop().catch(() => {});
    let sampling = false;
    const sample = async () => {
      if (sampling || !pid || !identity) return;
      sampling = true;
      try {
        live.steps = await currentSteps(pid, identity);
      } finally {
        sampling = false;
      }
    };
    void sample();
    const sampler = setInterval(() => void sample(), 2000);
    const timer = setTimeout(() => {
      timedOut = true;
      void stop().catch((error) => {
        stopError = error;
      });
    }, config.timeoutSeconds * 1000);
    try {
      const result = await Promise.race([finished, stopFailure]);
      if (pid && (await processGroupMembers(pid)).length) {
        try {
          await stop();
        } catch (error) {
          stopError = error;
        }
      }
      const stopped = !stopError;
      this.update(d.id, {
        pid: stopped ? null : (pid ?? null),
        processStart: stopped ? null : identity,
        stopConfirmed: stopped,
      });
      this.event(d, 'item/completed', {
        ...common,
        item: {
          ...item,
          status: result.code === 0 && !timedOut ? 'completed' : 'failed',
          exitCode: result.code,
          durationMs: Date.now() - startedAt,
          aggregatedOutput: output,
        },
      });
      if (!stopped)
        throw new DeploymentFailure(`无法确认部署子进程已停止：${stopError}`, d.id, false);
      if (this.closing || this.interrupted.has(d.jobId))
        throw new DeploymentInterrupted('部署已中断，保留产物和日志', d.id);
      if (spawnError) throw spawnError;
      if (timedOut) throw new Error(`${phase} 超过配置的 ${config.timeoutSeconds} 秒时限`);
      if (result.code !== 0)
        throw new Error(`${phase} 失败 (${result.signal ?? result.code})：${output.slice(-2000)}`);
    } finally {
      clearInterval(sampler);
      this.activity.delete(d.id);
      clearTimeout(timer);
      this.active.delete(d.jobId);
      this.progress.delete(d.id);
      child.stdout.off('data', track);
      child.stdout.off('data', log);
      child.stderr.off('data', log);
    }
  }
  private async checkPublic(d: Deployment, config: Config, expectedId = d.id) {
    if (config.verify === false) {
      if (this.staticPublications.enabled(d)) {
        if (!(await this.staticPublications.isServing(this.get(expectedId))))
          throw new Error('本地静态入口与登记版本不一致');
      } else if (
        expectedId !== d.id ||
        this.get(d.id).status !== 'READY' ||
        this.db.select().from(projects).where(eq(projects.id, d.projectId)).get()
          ?.currentDeploymentId !== d.id
      )
        throw new Error('未启用站点验证，无法确认当前发布版本');
      return;
    }
    const options = {
      headers: { 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(20000),
    };
    const response = await fetch(config.url, options);
    await response.body?.cancel();
    if (!response.ok) throw new Error(`验收页面 HTTP ${response.status}`);
    const marker = await fetch(new URL(config.versionPath, config.url), {
      ...options,
      signal: AbortSignal.timeout(20000),
    });
    if (!marker.ok) throw new Error(`部署版本标识 HTTP ${marker.status}`);
    const version = (await marker.json()) as Record<string, unknown>;
    const expected = this.get(expectedId);
    if (
      version.deploymentId !== expectedId ||
      version.projectId !== d.projectId ||
      version.ticketId !== expected.ticketId ||
      version.runId !== expected.runId ||
      version.sourceHash !== expected.sourceHash ||
      version.configHash !== expected.configHash
    )
      throw new Error('实际地址提供的部署版本与本次产物不一致');
  }
  private ready(d: Deployment) {
    if (this.closing || this.interrupted.has(d.jobId))
      throw new DeploymentInterrupted('部署已中断，保留验证现场', d.id);
    const batch = this.checkReview(d);
    this.db.transaction((tx) => {
      tx.update(projects)
        .set({
          currentDeploymentId: d.id,
          reviewLockId: batch?.manual || batch?.refreshOf ? d.id : null,
          updatedAt: Date.now(),
        })
        .where(eq(projects.id, d.projectId))
        .run();
      tx.update(deployments)
        .set({
          status: 'READY',
          phase: 'READY',
          error: null,
          pid: null,
          processStart: null,
          stopConfirmed: true,
          finishedAt: Date.now(),
          updatedAt: Date.now(),
        })
        .where(eq(deployments.id, d.id))
        .run();
      emit(tx, d.projectId, 'deployment.updated', {
        deploymentId: d.id,
        ticketId: d.ticketId,
        jobId: d.jobId,
        runId: d.runId,
        status: 'READY',
        url: d.url,
      });
    });
    return this.get(d.id);
  }
  async assertCurrent(deploymentId: string) {
    const d = this.get(deploymentId);
    const config = deploymentConfigSchema.parse({ ...d.config, ...this.recipeContract(d) });
    try {
      await this.checkPublic(d, config);
    } catch (error) {
      this.db
        .update(projects)
        .set({ currentDeploymentId: null, reviewLockId: null })
        .where(and(eq(projects.id, d.projectId), eq(projects.currentDeploymentId, d.id)))
        .run();
      throw new DomainError(
        'DEPLOYMENT_NOT_CURRENT',
        `实际验收地址版本已变化，请重新部署后验收：${error instanceof Error ? error.message : error}`,
      );
    }
  }
  private async preservePrevious(d: Deployment, config: Config) {
    if (!['PUBLISHING', 'VERIFYING', 'ROLLING_BACK'].includes(this.get(d.id).phase)) return;
    if (d.previousDeploymentId) {
      try {
        await this.checkPublic(d, config, d.previousDeploymentId);
        return;
      } catch {}
    }
    this.db
      .update(projects)
      .set({ currentDeploymentId: null, reviewLockId: null })
      .where(eq(projects.id, d.projectId))
      .run();
  }
  private checkReview(input: DeploymentInput | Deployment) {
    const p = requireValue(
      this.db.select().from(projects).where(eq(projects.id, input.projectId)).get(),
    );
    const batch = input.batchActionId
      ? requireValue(
          this.db.select().from(actions).where(eq(actions.id, input.batchActionId)).get()
            ?.reviewBatch,
        )
      : null;
    if (p.acceptingBatchId || !reviewAllowed(p, batch))
      throw new DomainError('REVIEW_LOCKED', '验收版本已锁定，请先在集成验收面板解锁');
    if (batch)
      for (const [key, rid] of Object.entries(batch.inputs)) {
        const ticket = this.db.select().from(tickets).where(eq(tickets.id, key)).get();
        if (ticket?.status !== 'REVIEW' || ticket.currentResultId !== rid)
          throw new DomainError('RESULT_CHANGED', '集成成员已变化，请重新集成');
      }
    return batch;
  }
  async execute(input: DeploymentInput, resumeId?: string, artifactId?: string) {
    this.checkReview(input);
    this.interrupted.delete(input.jobId);
    let d = resumeId
      ? this.get(resumeId)
      : artifactId
        ? await this.prepareArtifact(input, artifactId)
        : await this.prepare(input);
    const config = deploymentConfigSchema.parse({ ...d.config, ...this.recipeContract(d) });
    const workspace = requireValue(
      this.db.select().from(workspaces).where(eq(workspaces.id, d.workspaceId)).get(),
    );
    const publishCwd = config.artifactExecution ? d.artifactPath : workspace.path;
    let deadline = Infinity;
    const checkActive = () => {
      if (this.closing || this.interrupted.has(d.jobId))
        throw new DeploymentInterrupted('部署已中断', d.id);
      if (Date.now() >= deadline) throw Error(`静态发布超过配置的 ${config.timeoutSeconds} 秒时限`);
    };
    const track = (value: FileProgress) => {
      checkActive();
      this.progress.set(d.id, value);
    };
    const logTiming = async (stage: string, stats: object) => {
      const disk = await statfs(d.artifactPath).catch(() => undefined);
      const timing = {
        deploymentId: d.id,
        stage,
        ...stats,
        serverMaxRssKiB: process.resourceUsage().maxRSS,
        availableBytes: disk && disk.bavail * disk.bsize,
        filesystemType: disk?.type,
      };
      await appendFile(
        resolve(d.artifactPath, 'deployment.log'),
        '\n[STATIC] ' + JSON.stringify(timing) + '\n',
      ).catch(() => {});
    };
    const activate = async () => {
      const stats = await this.staticPublications.activate(d, track, checkActive);
      if (stats) await logTiming('activate', stats);
    };
    const verify = async (command: string) => {
      const start = performance.now();
      await this.command(d, config, 'VERIFYING', command, publishCwd);
      const check = performance.now();
      await this.checkPublic(d, config);
      if (this.staticPublications.enabled(d))
        await logTiming('verify', {
          commandMs: check - start,
          publicMs: performance.now() - check,
        });
    };
    try {
      if (
        (!config.artifactExecution || (!artifactId && !resumeId)) &&
        workspace.resourceStatus !== 'ACTIVE'
      )
        throw new DeploymentFailure('源码工作区不可用，无法直接部署', d.id);
      if (
        typeof config.deploy !== 'string' &&
        (!config.artifactExecution || !this.staticPublications.enabled(d))
      )
        throw Error('静态发布需要登记站点目录并启用 artifactExecution');
      if (resumeId) {
        if (!d.stopConfirmed) throw new DeploymentFailure('旧部署进程尚未确认停止', d.id, false);
        if (d.recoveryAttempts >= 3) throw new Error('部署自动恢复已达 3 次，请查看日志后重试部署');
        this.update(d.id, { recoveryAttempts: d.recoveryAttempts + 1, error: null });
        if (['PUBLISHING', 'VERIFYING', 'ROLLING_BACK', 'READY'].includes(d.phase)) {
          if (config.verify === false) throw new Error('发布曾中断，未启用站点验证，需重新部署');
          // A completed publish can have lost its response. Verify it; never replay migrations blindly.
          await activate();
          this.progress.delete(d.id);
          await verify(config.verify);
          await registerPublishedResources(d.id, d.artifactPath, config.publishedResources);
          return this.ready(d);
        }
        if (
          workspace.resourceStatus !== 'ACTIVE' ||
          !sameSnapshot(d.snapshot, await gitSnapshot(workspace.path))
        )
          throw new Error('部署中断后源码状态发生变化，请核对 Diff 后重新部署');
      }
      if (!artifactId) {
        await this.command(d, config, 'BUILDING', config.build, workspace.path);
        const snapshot = await gitSnapshot(workspace.path);
        if (d.batchActionId && !sameSnapshot(d.snapshot, snapshot))
          throw new Error('构建改变了集成源码，已停止发布');
        this.update(d.id, { sourceHash: hash(snapshot), snapshot });
      }
      d = this.get(d.id);
      await this.manifest(d);
      if (!artifactId && d.resultId)
        await new Mainline(this.db).assertContainsMain(
          d.projectId,
          new Dependencies(this.db).result(d.resultId).commit,
        );
      if (this.staticPublications.enabled(d)) this.update(d.id, { phase: 'PREPARING' });
      const preparing = performance.now();
      const plan = await this.staticPublications.prepare(d, track);
      if (plan)
        await logTiming('prepare', {
          elapsedMs: performance.now() - preparing,
          files: plan.items.length,
          compatibility: plan.compatibility.length,
        });
      this.progress.delete(d.id);
      this.checkReview(d);
      if (typeof config.deploy === 'string')
        await this.command(d, config, 'PUBLISHING', config.deploy, publishCwd);
      else {
        checkActive();
        deadline = Date.now() + config.timeoutSeconds * 1000;
        this.update(d.id, { phase: 'PUBLISHING' });
        const stats = await this.staticPublications.publishStaticInventory(
          d,
          requireValue(plan, '静态发布计划'),
          track,
        );
        await appendFile(
          resolve(d.artifactPath, 'deployment.log'),
          `\n[PUBLISHING] static ${JSON.stringify({ deploymentId: d.id, ...stats })}\n`,
        );
      }
      await activate();
      await registerPublishedResources(d.id, d.artifactPath, config.publishedResources);
      this.progress.delete(d.id);
      if (config.verify !== false) {
        await verify(config.verify);
      }
      return this.ready(d);
    } catch (error) {
      this.progress.delete(d.id);
      // A failed rollout may have created its own release copy before rollback.
      await registerPublishedResources(d.id, d.artifactPath, config.publishedResources).catch(
        () => {},
      );
      if (error instanceof DeploymentInterrupted) {
        if (config.rollback !== false)
          await this.staticPublications.rollback(d).catch((rollbackError) => {
            error.message += `；静态入口回退未确认：${rollbackError instanceof Error ? rollbackError.message : rollbackError}`;
          });
        await this.preservePrevious(d, config);
        this.update(d.id, { status: 'INTERRUPTED', error: error.message });
        throw error;
      }
      let message = error instanceof Error ? error.message : String(error);
      let stopped =
        error instanceof DeploymentFailure ? error.stopped : this.get(d.id).stopConfirmed;
      if (
        stopped &&
        config.rollback !== false &&
        (config.rollback || this.staticPublications.enabled(d)) &&
        ['PUBLISHING', 'VERIFYING', 'ROLLING_BACK'].includes(this.get(d.id).phase)
      ) {
        try {
          if (config.rollback) {
            try {
              await this.command(d, config, 'ROLLING_BACK', config.rollback, publishCwd);
            } finally {
              await this.staticPublications.rollback(d);
            }
          } else {
            this.update(d.id, { phase: 'ROLLING_BACK' });
            await this.staticPublications.rollback(d);
          }
          if (d.previousDeploymentId) await this.checkPublic(d, config, d.previousDeploymentId);
          message += '；已执行回退';
        } catch (rollbackError) {
          stopped = this.get(d.id).stopConfirmed;
          message += `；回退未确认：${rollbackError instanceof Error ? rollbackError.message : rollbackError}`;
          this.db
            .update(projects)
            .set({ currentDeploymentId: null, reviewLockId: null })
            .where(eq(projects.id, d.projectId))
            .run();
        }
      }
      await this.preservePrevious(d, config);
      this.update(d.id, {
        status: stopped ? 'FAILED' : 'BLOCKED',
        error: message,
        finishedAt: Date.now(),
      });
      throw new DeploymentFailure(message, d.id, stopped);
    }
  }
  has(jobId: string) {
    return this.active.has(jobId);
  }
  async interrupt(jobId: string) {
    this.interrupted.add(jobId);
    await this.active.get(jobId)?.stop();
  }
  async recover() {
    for (const d of this.db
      .select()
      .from(deployments)
      .where(inArray(deployments.status, ['RUNNING', 'INTERRUPTED']))
      .all()) {
      try {
        if (d.pid) await stopOwnedGroup(d.pid, d.processStart);
        else if (!d.stopConfirmed) throw new Error('部署进程身份记录不完整');
        this.update(d.id, {
          status: 'INTERRUPTED',
          pid: null,
          processStart: null,
          stopConfirmed: true,
          error: 'Backend 重启，正在核验部署并恢复',
        });
      } catch (error) {
        this.update(d.id, {
          status: 'BLOCKED',
          stopConfirmed: false,
          error: `部署恢复需核验：${error instanceof Error ? error.message : error}`,
        });
      }
    }
  }
  async close() {
    this.closing = true;
    await Promise.allSettled([...this.active.values()].map((entry) => entry.stop()));
  }
}
