import { constants, createReadStream, readFile as readBytes } from 'node:fs';
import { promisify } from 'node:util';
import { basename, resolve, dirname, isAbsolute } from 'node:path';
import type { FileProgress } from './deployment-progress.js';
import { eq } from 'drizzle-orm';
import { deployments, projects, type Db } from '@workbench/database';
import { requireValue } from '@workbench/core';
import {
  readFile,
  readdir,
  writeFile,
  mkdir,
  copyFile,
  link,
  chmod,
  lstat,
  readlink,
  realpath,
  rename,
  symlink,
  rm,
} from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';

type Deployment = typeof deployments.$inferSelect;
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const hostSchema = z
  .object({
    repositoryPath: z.string(),
    targetRelativePath: z.string(),
    // Explicit enrollment of a reviewed collect + full rewrite recipe. Its hash
    // covers the frozen config and scripts, never infer this from files.json.
    fullInventoryConfigHash: sha256.optional(),
  })
  .strict();
export type StaticPublication = z.infer<typeof hostSchema>;
const hostsSchema = z
  .object({ version: z.literal(1), projects: z.record(z.string(), hostSchema) })
  .strict();
const inventorySchema = z.array(
  z.object({
    path: z.string(),
    sha256,
    bytes: z.number().int().nonnegative(),
  }),
);
type Inventory = z.infer<typeof inventorySchema>;
type StaticPlan = {
  deploymentId: string;
  items: Inventory;
  reusable: Map<string, Inventory[number]>;
  previousTarget: string | null;
  compatibility: Inventory;
};
function managed(d: Deployment) {
  const deploy = d.config?.deploy;
  return !!deploy && typeof deploy === 'object' && 'type' in deploy && deploy.type === 'static';
}

// Drain in-flight operations before returning an error or releasing the deployment lock.
async function forFiles(items: Inventory, visit: (item: Inventory[number]) => Promise<void>) {
  let cursor = 0;
  async function worker() {
    try {
      while (cursor < items.length) await visit(items[cursor++]!);
    } catch (error) {
      cursor = items.length;
      throw error;
    }
  }
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(items.length, 6) }, worker),
  );
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}
// The callback API avoids a chain of promises per chunk on the small-file path.
const readPayload = promisify(readBytes);
async function matches(file: string, size: number, item: Inventory[number]) {
  if (size !== item.bytes) return false;
  if (size <= 8 * 1024 * 1024) return digest(await readPayload(file)) === item.sha256;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === item.sha256;
}
const publicationState = z.object({
  target: z.string(),
  previousTarget: z.string().nullable(),
  inventoryHash: sha256.optional(),
  compatibility: inventorySchema.optional(),
});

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
  private async regularStat(file: string) {
    const stat = await lstat(file);
    if (!stat.isFile() || (await realpath(file)) !== file)
      throw new Error('静态产物包含符号链接或非普通文件');
    return stat;
  }
  private async regular(file: string) {
    await this.regularStat(file);
    return file;
  }
  private async state(d: Deployment) {
    const file = resolve(d.artifactPath, 'static-publication.json');
    if (!(await lstat(file).catch(absent))) return null;
    const state = publicationState.parse(
      JSON.parse(await readFile(await this.regular(file), 'utf8')),
    );
    if (state.target !== this.site(d)) throw Error('静态发布目录与部署记录不符');
    if (this.completeInventory(d) && (!state.inventoryHash || !state.compatibility))
      throw Error('静态发布清单校验信息缺失');
    return state;
  }
  private async verifyMarker(site: string, d: Deployment) {
    const path = this.markerPath(d).slice(this.site(d).length + 1);
    const marker = JSON.parse(
      await readFile(await this.regular(this.relative(site, path)), 'utf8'),
    );
    if (
      marker.deploymentId !== d.id ||
      marker.projectId !== d.projectId ||
      marker.configHash !== d.configHash ||
      marker.sourceHash !== d.sourceHash
    )
      throw new Error('静态发布目录的版本归属不一致');
  }
  private async inventory(d: Deployment) {
    const raw = await readFile(await this.regular(resolve(d.artifactPath, 'files.json')));
    const items = inventorySchema.parse(JSON.parse(raw.toString('utf8')));
    const paths = new Set<string>();
    const marker = this.markerPath(d).slice(this.site(d).length + 1);
    for (const { path } of items) {
      if (
        !path ||
        /^[a-z]:/i.test(path) ||
        /[\\\0]/.test(path) ||
        path.split('/').some((part) => !part || part === '.' || part === '..') ||
        paths.has(path) ||
        path === marker ||
        path.startsWith(marker + '/') ||
        marker.startsWith(path + '/')
      )
        throw Error('静态清单路径无效、重复或占用版本标识：' + path);
      paths.add(path);
    }
    if (!paths.size) throw Error('静态发布清单为空');
    for (const path of paths) {
      for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1))
        if (paths.has(path.slice(0, slash))) throw Error('静态清单文件与目录冲突：' + path);
    }
    return { items, paths, hash: digest(raw) };
  }
  private completeInventory(d: Deployment) {
    const pin = d.executionContract?.staticPublication?.fullInventoryConfigHash;
    return managed(d) || (!!pin && pin === d.configHash);
  }
  private async fullRewrite(d: Deployment) {
    if (!this.completeInventory(d)) return false;
    const scripts = z.array(z.string()).parse(d.config?.scripts ?? []);
    const scriptHashes: Record<string, string> = Object.create(null);
    for (const path of scripts) {
      const file = this.relative(resolve(d.artifactPath, 'scripts'), path);
      scriptHashes[path] = digest(await readFile(await this.regular(file)));
    }
    if (digest(Buffer.from(JSON.stringify({ config: d.config, scriptHashes }))) !== d.configHash)
      throw Error('完整发布配方或冻结脚本校验失败');
    return true;
  }
  // Check the exact set without reading payloads twice. activate verifies every
  // published byte against the inventory pinned before the publisher ran.
  private async checkTree(root: string, paths: Set<string>) {
    if (!paths.has('index.html')) throw Error('完整发布清单缺少 index.html');
    if ((await realpath(root)) !== root) throw Error('静态产物目录不能经过符号链接');
    const pending = [''];
    let count = 0;
    while (pending.length) {
      const prefix = pending.pop()!;
      for (const entry of await readdir(resolve(root, prefix), { withFileTypes: true })) {
        const path = prefix + entry.name;
        if (entry.isDirectory()) pending.push(path + '/');
        else if (entry.isFile() && paths.has(path)) count++;
        else throw Error('静态产物不在完整清单内或类型不安全：' + path);
      }
    }
    if (count !== paths.size) throw Error('完整清单包含不存在的静态产物');
  }
  private async ensureParent(root: string, parent: string, checked: Set<string>) {
    if (parent === root || checked.has(parent)) return;
    if (!parent.startsWith(root + '/')) throw Error('无效的静态发布目录');
    await this.ensureParent(root, dirname(parent), checked);
    const existing = await lstat(parent).catch(absent);
    if (!existing) await mkdir(parent);
    else if (!existing.isDirectory()) throw Error('静态发布目录不能经过符号链接或普通文件');
    checked.add(parent);
  }
  private async copyInventory(
    items: Inventory,
    source: string,
    target: string,
    missingOnly = false,
    track?: Track,
    readonlyFiles = false,
  ) {
    let completed = 0;
    const directories = new Set<string>();
    for (const item of items) {
      const destination = this.relative(target, item.path);
      if (missingOnly && (await lstat(destination).catch(absent))) {
        await this.regular(destination);
        continue;
      }
      const bytes = await readFile(await this.regular(this.relative(source, item.path)));
      if (bytes.length !== item.bytes || digest(bytes) !== item.sha256)
        throw new Error(`静态产物校验失败：${item.path}`);
      await this.ensureParent(target, dirname(destination), directories);
      await writeFile(destination, bytes, { flag: 'wx', mode: readonlyFiles ? 0o444 : 0o666 });
      track?.({ label: '准备兼容资源', completed: ++completed, total: items.length });
    }
  }
  private async verifyInventory(inventory: Inventory, site: string, track?: Track) {
    let completed = 0;
    await forFiles(inventory, async (item) => {
      const file = this.relative(site, item.path);
      const stat = await this.regularStat(file);
      if (!(await matches(file, stat.size, item)))
        throw new Error(`静态候选版本尚未完整发布：${item.path}`);
      track?.({ label: '检查本地产物', completed: ++completed, total: inventory.length });
    });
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
  private async switch(projectId: string, target: string | null, checkActive?: () => void) {
    const pointer = this.pointer(projectId);
    await mkdir(dirname(pointer), { recursive: true });
    if (target === null) {
      await rm(pointer, { force: true });
      return;
    }
    const temporary = pointer + '.' + randomUUID() + '.next';
    try {
      await symlink(target, temporary);
      checkActive?.();
      await rename(temporary, pointer);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  async register(projectId: string, targetRelativePath: string, fullInventoryConfigHash?: string) {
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
    if (
      fullInventoryConfigHash !== undefined &&
      sha256.parse(fullInventoryConfigHash) !== current.configHash
    )
      throw Error('完整清单声明必须绑定当前已审核的部署配方');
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
        await this.copyInventory(
          (await this.inventory(d)).items,
          resolve(d.artifactPath, 'site'),
          this.site(d),
        );
        await mkdir(dirname(this.markerPath(d)), { recursive: true });
        await copyFile(resolve(d.artifactPath, 'manifest.json'), this.markerPath(d));
      }
      await this.verifyMarker(this.site(d), d);
    }
    if (entries[1])
      await this.copyInventory(
        (await this.inventory(entries[1])).items,
        this.site(entries[1]),
        this.site(current),
        true,
      );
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
    // Apply the capability only to future deployments. Existing publications
    // have no preparation-time inventory pin and retain their old contract.
    hosts.projects[projectId] = { ...contract, fullInventoryConfigHash };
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
    if (previousTarget === this.site(d)) throw Error('不能覆盖正在服务的版本');
    if ((await readdir(this.site(d))).length) {
      // The scheduler only resumes a stopped pre-publication build. Discard
      // that deployment's private partial copies, never an active publication.
      if (!d.stopConfirmed || !d.recoveryAttempts || !['BUILDING', 'PREPARING'].includes(d.phase))
        throw Error('静态候选目录已被占用，拒绝在已有版本上发布');
      await rm(this.site(d), { recursive: true });
      await this.ensureSite(d);
    }
    const next = (await this.fullRewrite(d)) ? await this.inventory(d) : undefined;
    if (next) await this.checkTree(resolve(d.artifactPath, 'site'), next.paths);
    const reusable = new Map<string, Inventory[number]>();
    let compatibility: Inventory | undefined = next ? [] : undefined;
    if (d.previousDeploymentId) {
      if (!previousTarget) throw new Error('已登记的静态站点入口丢失，不能覆盖');
      const previous = this.record(d.previousDeploymentId);
      if (previous.projectId !== d.projectId || previousTarget !== this.site(previous))
        throw Error('静态站点入口与上一版本不符');
      await this.verifyMarker(previousTarget, previous);
      // Only the preceding manifest is eligible, never its inherited extras.
      const old = await this.inventory(previous);
      const pin = (await this.state(previous))?.inventoryHash;
      if ((this.completeInventory(previous) || pin) && pin !== old.hash)
        throw Error('上一版静态清单已变化');
      // Path ownership, not digest equality, determines who writes a file.
      compatibility = next ? old.items.filter((item) => !next.paths.has(item.path)) : undefined;
      await this.copyInventory(
        compatibility ?? old.items,
        previousTarget,
        this.site(d),
        false,
        track,
        managed(d),
      );
      if (managed(d)) {
        if (managed(previous) && pin === old.hash)
          for (const item of old.items) reusable.set(item.path, item);
      } else {
        await mkdir(dirname(this.markerPath(d)), { recursive: true });
        await copyFile(this.markerPath(previous), this.markerPath(d), constants.COPYFILE_EXCL);
      }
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
    const statePath = resolve(d.artifactPath, 'static-publication.json');
    const temporary = statePath + '.' + randomUUID();
    await writeFile(
      temporary,
      JSON.stringify(
        { previousTarget, target: this.site(d), inventoryHash: next?.hash, compatibility },
        null,
        2,
      ),
      { flag: 'wx' },
    );
    await rename(temporary, statePath);
    if (managed(d) && next && compatibility)
      return { deploymentId: d.id, items: next.items, previousTarget, reusable, compatibility };
  }
  async publishStaticInventory(d: Deployment, plan: StaticPlan, track?: Track) {
    if (!managed(d) || plan.deploymentId !== d.id) throw Error('静态发布计划与部署不匹配');
    const target = this.site(d),
      source = resolve(d.artifactPath, 'site');
    const started = performance.now();
    const directories = new Set<string>();
    for (const item of plan.items)
      await this.ensureParent(target, dirname(this.relative(target, item.path)), directories);
    const stats = {
      directoriesMs: performance.now() - started,
      // Summed worker durations overlap. Only elapsedMs is wall time.
      frozenCheckWorkerMs: 0,
      linkWorkerMs: 0,
      copyWorkerMs: 0,
      frozenCheckBytes: 0,
      elapsedMs: 0,
      linked: 0,
      copied: 0,
      copiedBytes: 0,
      compatibility: plan.compatibility.length,
      compatibilityBytes: plan.compatibility.reduce((sum, item) => sum + item.bytes, 0),
    };
    await forFiles(plan.items, async (item) => {
      const file = this.relative(source, item.path);
      const frozen = await this.regularStat(file);
      const dest = this.relative(target, item.path);
      const old = plan.reusable.get(item.path);
      let linked = false;
      if (plan.previousTarget && old && old.bytes === item.bytes && old.sha256 === item.sha256) {
        // Reuse must never mask corruption of the independent restore artifact.
        const checking = performance.now();
        if (!(await matches(file, frozen.size, item)))
          throw Error('静态产物校验失败：' + item.path);
        stats.frozenCheckWorkerMs += performance.now() - checking;
        stats.frozenCheckBytes += item.bytes;
        const linking = performance.now();
        const candidate = this.relative(plan.previousTarget, item.path);
        const stat = await this.regularStat(candidate);
        if (!(stat.mode & 0o222) && stat.uid === process.getuid?.() && stat.size === item.bytes) {
          try {
            await link(candidate, dest);
            linked = true;
          } catch (error) {
            if (
              !['EXDEV', 'EPERM', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'].includes(
                (error as NodeJS.ErrnoException).code ?? '',
              )
            )
              throw error;
          }
        }
        stats.linkWorkerMs += performance.now() - linking;
      }
      if (linked) stats.linked++;
      else {
        const copying = performance.now();
        await copyFile(file, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        await chmod(dest, 0o444);
        stats.copyWorkerMs += performance.now() - copying;
        stats.copied++;
        stats.copiedBytes += item.bytes;
      }
      track?.({
        label: '发布静态文件',
        completed: stats.linked + stats.copied,
        total: plan.items.length,
      });
    });
    const marker = this.markerPath(d);
    await this.ensureParent(target, dirname(marker), directories);
    await copyFile(
      await this.regular(resolve(d.artifactPath, 'manifest.json')),
      marker,
      constants.COPYFILE_EXCL,
    );
    await chmod(marker, 0o444);
    stats.elapsedMs = performance.now() - started;
    return stats;
  }
  async activate(d: Deployment, track?: Track, checkActive?: () => void) {
    if (!this.enabled(d)) return;
    const started = performance.now();
    await this.verifyMarker(this.site(d), d);

    const state = requireValue(await this.state(d), '静态发布记录');
    const inventory = await this.inventory(d);
    if (state.inventoryHash !== undefined && inventory.hash !== state.inventoryHash)
      throw Error('静态发布清单在发布期间发生变化');
    const extra = state.compatibility ?? [];
    const checkingTree = performance.now();
    if (managed(d)) {
      const paths = new Set([
        ...inventory.paths,
        ...extra.map((item) => item.path),
        this.markerPath(d).slice(this.site(d).length + 1),
      ]);
      await this.checkTree(this.site(d), paths);
    }
    const hashing = performance.now();
    const files = [...inventory.items, ...extra];
    await this.verifyInventory(files, this.site(d), track);
    const switching = performance.now();
    const actual = await this.target(d.projectId);
    if (actual !== state.previousTarget && actual !== this.site(d))
      throw new Error('静态站点入口在部署期间被其他操作修改');
    await this.switch(d.projectId, this.site(d), checkActive);
    return {
      inventoryMs: checkingTree - started,
      treeMs: hashing - checkingTree,
      verifyMs: switching - hashing,
      switchMs: performance.now() - switching,
      verifiedFiles: files.length,
      verifiedBytes: files.reduce((sum, item) => sum + item.bytes, 0),
    };
  }
  async rollback(d: Deployment) {
    if (!this.enabled(d)) return;
    const state = await this.state(d);
    if (!state) return; // Nothing was switched before preparation failed.
    const actual = await this.target(d.projectId);
    if (actual === state.previousTarget) return;
    if (actual !== this.site(d)) throw new Error('站点入口已变化，拒绝覆盖其他版本');
    if (state.previousTarget !== null) {
      const previous = this.record(requireValue(d.previousDeploymentId));
      if (previous.projectId !== d.projectId || state.previousTarget !== this.site(previous))
        throw Error('回退目标与上一版本不符');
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
    const releases = resolve(this.root, 'artifacts/deployments');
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
      '--ro-bind',
      releases,
      releases,
      ...(phase === 'BUILDING' || !managed(d) ? ['--bind', d.artifactPath, d.artifactPath] : []),
      phase !== 'BUILDING' && managed(d) ? '--ro-bind' : '--bind',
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
