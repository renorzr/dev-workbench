import { basename } from 'node:path';
import type { FileProgress } from './deployment-progress.js';
import { eq } from 'drizzle-orm';
import { deployments, projects, type Db } from '@workbench/database';
import { requireValue } from '@workbench/core';
import {
  readFile,
  writeFile,
  mkdir,
  copyFile,
  lstat,
  readlink,
  realpath,
  rename,
  symlink,
  rm,
} from 'node:fs/promises';
import { resolve, dirname, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';

type Deployment = typeof deployments.$inferSelect;
export type StaticPublication = { repositoryPath: string; targetRelativePath: string };
const hostSchema = z
  .object({ repositoryPath: z.string(), targetRelativePath: z.string() })
  .strict();
const hostsSchema = z
  .object({ version: z.literal(1), projects: z.record(z.string(), hostSchema) })
  .strict();
const inventorySchema = z.array(
  z.object({
    path: z.string(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.number().int().nonnegative(),
  }),
);
const absent = (e: NodeJS.ErrnoException) => {
  if (e.code === 'ENOENT') return null;
  throw e;
};
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// A host is enrolled once in Workbench's local metadata. Project recipes retain
// their original absolute paths. The host serves pointer(projectId), independent
// of the Backend process and the source worktree.
type Track = (value: FileProgress) => void;
export class StaticPublications {
  constructor(
    readonly db: Db,
    readonly root: string,
  ) {}
  pointer(projectId: string) {
    return resolve(this.root, 'published', projectId, 'current');
  }
  site(d: Deployment) {
    return resolve(d.artifactPath, '.publication', 'public');
  }
  private async ensureSite(d: Deployment) {
    if (
      resolve(d.artifactPath) !== resolve(this.root, 'artifacts/deployments', d.id) ||
      (await realpath(d.artifactPath)) !== resolve(d.artifactPath)
    )
      throw new Error('静态发布产物路径不属于当前部署');
    for (const path of [resolve(d.artifactPath, '.publication'), this.site(d)]) {
      await mkdir(path, { recursive: true });
      if ((await realpath(path)) !== path) throw new Error('静态发布目录不能经过符号链接');
    }
  }
  private file() {
    return resolve(this.root, 'data', 'static-publications.json');
  }
  private relative(base: string, path: string) {
    const target = resolve(base, path);
    if (isAbsolute(path) || !target.startsWith(resolve(base) + '/'))
      throw new Error('静态发布路径必须在项目目录内');
    return target;
  }
  private async hosts() {
    const raw = await readFile(this.file(), 'utf8').catch(absent);
    return raw === null
      ? { version: 1 as const, projects: {} as Record<string, StaticPublication> }
      : hostsSchema.parse(JSON.parse(raw));
  }
  async contract(projectId: string): Promise<StaticPublication | undefined> {
    const entry = (await this.hosts()).projects[projectId];
    if (!entry) return;
    const project = requireValue(
      this.db.select().from(projects).where(eq(projects.id, projectId)).get(),
    );
    if (
      resolve(entry.repositoryPath) !== resolve(project.repositoryPath) ||
      (await realpath(entry.repositoryPath)) !== resolve(entry.repositoryPath)
    )
      throw new Error('静态站点登记的项目路径已变化，请重新登记');
    const target = this.relative(entry.repositoryPath, entry.targetRelativePath);
    if ((await realpath(target)) !== target || !(await lstat(target)).isDirectory())
      throw new Error('静态发布目标经过符号链接或不是目录');
    return entry;
  }
  enabled(d: Deployment) {
    return !!d.executionContract?.staticPublication;
  }
  private record(deploymentId: string) {
    return requireValue(
      this.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get(),
      '静态部署',
    );
  }
  private markerPath(d: Deployment) {
    const path =
      typeof d.config?.versionPath === 'string'
        ? d.config.versionPath
        : '/.workbench-deployment.json';
    return this.relative(this.site(d), path.replace(/^\//, ''));
  }
  private async verifyMarker(site: string, d: Deployment) {
    const path = this.markerPath(d).slice(this.site(d).length + 1);
    const marker = JSON.parse(await readFile(this.relative(site, path), 'utf8'));
    if (
      marker.deploymentId !== d.id ||
      marker.projectId !== d.projectId ||
      marker.configHash !== d.configHash ||
      marker.sourceHash !== d.sourceHash
    )
      throw new Error('静态发布目录的版本归属不一致');
  }
  private async copyInventory(
    d: Deployment,
    source: string,
    target: string,
    missingOnly = false,
    track?: Track,
  ) {
    const inventory = inventorySchema.parse(
      JSON.parse(await readFile(resolve(d.artifactPath, 'files.json'), 'utf8')),
    );
    let completed = 0;
    for (const item of inventory) {
      const destination = this.relative(target, item.path);
      const existing = missingOnly ? await lstat(destination).catch(absent) : null;
      if (existing) {
        if (!existing.isFile() || (await realpath(destination)) !== destination)
          throw new Error('静态发布兼容资源不能经过符号链接');
        continue;
      }
      const file = this.relative(source, item.path);
      if (!(await lstat(file)).isFile() || (await realpath(file)) !== file)
        throw new Error('静态产物包含符号链接或非普通文件');
      const bytes = await readFile(file);
      if (bytes.length !== item.bytes || digest(bytes) !== item.sha256)
        throw new Error(`静态产物校验失败：${item.path}`);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, bytes);
      track?.({ label: '准备兼容资源', completed: ++completed, total: inventory.length });
    }
  }
  private async verifyInventory(d: Deployment, site: string, track?: Track) {
    const inventory = inventorySchema.parse(
      JSON.parse(await readFile(resolve(d.artifactPath, 'files.json'), 'utf8')),
    );
    let completed = 0;
    for (const item of inventory) {
      const file = this.relative(site, item.path);
      if (!(await lstat(file)).isFile() || (await realpath(file)) !== file)
        throw new Error('静态候选版本包含符号链接或非普通文件');
      const bytes = await readFile(file);
      if (bytes.length !== item.bytes || digest(bytes) !== item.sha256)
        throw new Error(`静态候选版本尚未完整发布：${item.path}`);
      track?.({ label: '检查本地产物', completed: ++completed, total: inventory.length });
    }
  }
  private async target(projectId: string): Promise<string | null> {
    const pointer = this.pointer(projectId);
    const path = await readlink(pointer).catch(absent);
    if (path === null) return null;
    const target = resolve(dirname(pointer), path);
    const base = resolve(this.root, 'artifacts/deployments');
    if (!target.startsWith(base + '/') || (await realpath(pointer)) !== target)
      throw new Error('静态站点入口指向未知目录，已保留现场');
    return target;
  }
  private async switch(projectId: string, target: string | null) {
    const pointer = this.pointer(projectId);
    await mkdir(dirname(pointer), { recursive: true });
    if (target === null) {
      await rm(pointer, { force: true });
      return;
    }
    const temporary = pointer + '.' + randomUUID() + '.next';
    try {
      await symlink(target, temporary);
      await rename(temporary, pointer);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  async register(projectId: string, targetRelativePath: string) {
    const project = requireValue(
      this.db.select().from(projects).where(eq(projects.id, projectId)).get(),
    );
    const contract = hostSchema.parse({
      repositoryPath: project.repositoryPath,
      targetRelativePath,
    });
    const target = this.relative(contract.repositoryPath, contract.targetRelativePath);
    if ((await realpath(target)) !== target) throw new Error('发布目标不能经过符号链接');
    const current = this.record(requireValue(project.currentDeploymentId, '当前已验证部署'));
    const actual = await this.target(projectId);
    if (actual) await this.verifyMarker(actual, current);
    const entries = [current];
    if (current.previousDeploymentId) {
      const previous = this.record(current.previousDeploymentId);
      if (previous.status === 'READY' && previous.artifactStatus === 'ACTIVE')
        entries.push(previous);
    }
    for (const d of entries) {
      if (
        d.status !== 'READY' ||
        d.artifactStatus !== 'ACTIVE' ||
        (d.executionContract?.artifactExecution ?? d.config?.artifactExecution) !== true
      )
        throw new Error('静态托管需要可独立恢复的、已验证通过的产物');
      if (!(await lstat(this.site(d)).catch(absent))) {
        await this.ensureSite(d);
        await this.copyInventory(d, resolve(d.artifactPath, 'site'), this.site(d));
        await mkdir(dirname(this.markerPath(d)), { recursive: true });
        await copyFile(resolve(d.artifactPath, 'manifest.json'), this.markerPath(d));
      }
      await this.verifyMarker(this.site(d), d);
    }
    if (entries[1])
      await this.copyInventory(entries[1], this.site(entries[1]), this.site(current), true);
    // Adopt without publishing a new version or changing its frozen recipe/hash.
    this.db.transaction((tx) => {
      for (const d of entries)
        tx.update(deployments)
          .set({
            executionContract: {
              ...d.executionContract,
              artifactExecution: true,
              staticPublication: contract,
            },
          })
          .where(eq(deployments.id, d.id))
          .run();
    });
    const hosts = await this.hosts();
    hosts.projects[projectId] = contract;
    await mkdir(dirname(this.file()), { recursive: true });
    const temporary = this.file() + '.' + randomUUID();
    await writeFile(temporary, JSON.stringify(hosts, null, 2), { mode: 0o600 });
    await rename(temporary, this.file());
    await this.switch(projectId, this.site(current));
    return {
      projectId,
      targetPath: target,
      servingPath: this.pointer(projectId),
      deploymentId: current.id,
    };
  }
  async isServing(d: Deployment) {
    if ((await this.target(d.projectId)) !== this.site(d)) return false;
    await this.verifyMarker(this.site(d), d);
    return true;
  }
  async prepare(d: Deployment, track?: Track) {
    if (!this.enabled(d)) return;
    await this.ensureSite(d);
    const previousTarget = await this.target(d.projectId);
    if (d.previousDeploymentId) {
      if (!previousTarget) throw new Error('已登记的静态站点入口丢失，不能覆盖');
      const previous = this.record(d.previousDeploymentId);
      await this.verifyMarker(previousTarget, previous);
      // Copy only the previous version's inventory. Do not perpetually inherit
      // older bundles which happen to remain in the old publication directory.
      await this.copyInventory(previous, previousTarget, this.site(d), false, track);
      await mkdir(dirname(this.markerPath(d)), { recursive: true });
      const markerRelative = this.markerPath(d).slice(this.site(d).length + 1);
      await copyFile(this.relative(previousTarget, markerRelative), this.markerPath(d));
    } else if (previousTarget) {
      // A test publish may have been interrupted after the local switch.
      // Only a known, stopped, no-rollback candidate can be superseded.
      const previousId = basename(dirname(dirname(previousTarget)));
      const previous = this.db
        .select()
        .from(deployments)
        .where(eq(deployments.id, previousId))
        .get();
      if (
        !previous ||
        previous.projectId !== d.projectId ||
        previous.config?.rollback !== false ||
        !previous.stopConfirmed ||
        !['FAILED', 'INTERRUPTED'].includes(previous.status) ||
        previousTarget !== this.site(previous)
      )
        throw new Error('站点已有未登记版本，不能覆盖');
      await this.verifyMarker(previousTarget, previous);
    }
    await writeFile(
      resolve(d.artifactPath, 'static-publication.json'),
      JSON.stringify({ previousTarget, target: this.site(d) }, null, 2),
    );
  }
  async activate(d: Deployment, track?: Track) {
    if (!this.enabled(d)) return;
    await this.verifyMarker(this.site(d), d);
    await this.verifyInventory(d, this.site(d), track);
    const state = JSON.parse(
      await readFile(resolve(d.artifactPath, 'static-publication.json'), 'utf8'),
    );
    const actual = await this.target(d.projectId);
    if (
      state.target !== this.site(d) ||
      (actual !== state.previousTarget && actual !== this.site(d))
    )
      throw new Error('静态站点入口在部署期间被其他操作修改');
    await this.switch(d.projectId, this.site(d));
  }
  async rollback(d: Deployment) {
    if (!this.enabled(d)) return;
    const raw = await readFile(resolve(d.artifactPath, 'static-publication.json'), 'utf8').catch(
      absent,
    );
    if (raw === null) return; // Nothing was switched before preparation failed.
    const state = JSON.parse(raw);
    const actual = await this.target(d.projectId);
    if (actual === state.previousTarget) return;
    if (actual !== this.site(d) || state.target !== this.site(d))
      throw new Error('站点入口已变化，拒绝覆盖其他版本');
    if (state.previousTarget !== null) {
      const previous = this.record(requireValue(d.previousDeploymentId));
      await this.verifyMarker(state.previousTarget, previous);
    }
    await this.switch(d.projectId, state.previousTarget);
  }
  async command(d: Deployment, phase: string, command: string, cwd: string) {
    const contract = d.executionContract?.staticPublication;
    if (!contract) return { file: '/bin/bash', args: ['-c', command] };
    const project = requireValue(
      this.db.select().from(projects).where(eq(projects.id, d.projectId)).get(),
    );
    if (resolve(project.repositoryPath) !== contract.repositoryPath)
      throw new Error('项目路径与冻结的部署映射不一致');
    const target = this.relative(contract.repositoryPath, contract.targetRelativePath);
    if ((await realpath(target)) !== target) throw new Error('原发布目录已被符号链接替换');
    const mapped =
      phase === 'BUILDING' ? this.relative(cwd, contract.targetRelativePath) : this.site(d);
    await mkdir(mapped, { recursive: true });
    if ((await realpath(mapped)) !== mapped) throw new Error('映射目录不能经过符号链接');
    // The original project is read-only inside this private mount namespace;
    // only its registered output directory is redirected. Literal paths inside
    // scripts and child processes work without rewriting shell source text.
    const args = [
      '--unshare-user',
      '--unshare-pid',
      '--die-with-parent',
      '--bind',
      '/',
      '/',
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--ro-bind',
      contract.repositoryPath,
      contract.repositoryPath,
      '--bind',
      mapped,
      target,
      '--chdir',
      cwd,
      '/bin/bash',
      '-c',
      command,
    ];
    // Ubuntu may restrict user namespaces for unconfined command-line clients.
    // Reuse the same installed profile as the Workbench service when available.
    const label = await readFile('/proc/self/attr/current', 'utf8').catch(() => '');
    if (
      label.trim() === 'unconfined' &&
      (await lstat('/etc/apparmor.d/dev-workbench-codex').catch(absent))
    )
      return {
        file: '/usr/bin/aa-exec',
        args: ['-p', 'dev-workbench-codex', '--', '/usr/bin/bwrap', ...args],
      };
    return { file: '/usr/bin/bwrap', args };
  }
}
