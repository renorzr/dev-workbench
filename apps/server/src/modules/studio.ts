import { and, eq, desc, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { basename, join, resolve, sep } from 'node:path';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, realpath, stat, rm, link, writeFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import {
  studioAssets as assets,
  assetVersions as versions,
  assetLinks as links,
  collaborations as sessions,
  projects,
  tickets,
  jobs,
  runs,
  workspaces,
  projectClaims,
  type Db,
} from '@workbench/database';
import { DomainError, emit, id, requireValue } from '@workbench/core';
import type {
  WorkItem,
  StudioTool,
  AssetValue,
  StudioSession,
  MediaSource,
  StudioIndex,
} from '@workbench/shared';
import { detectMedia } from './attachments.js';

const label = z.string().trim().min(1).max(180);
const target = label.refine((v) => !['__proto__', 'constructor', 'prototype'].includes(v));
const version = z.number().int().positive();
const uid = z.string().uuid();
const value = z.json();
const itemInput = z
  .object({
    assetId: uid,
    version,
    target,
    suggestion: value.optional(),
    reason: z.string().max(1500).optional(),
    confidence: z.number().min(0).max(1).optional(),
    required: z.boolean().optional(),
    automatic: z.boolean().optional(),
  })
  .strict();
const toolInput = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{1,63}$/),
  name: label,
  description: z.string().max(600),
  version: label,
  html: z.string().min(1).max(450000),
});
export const createInput = z
  .object({
    title: label,
    toolId: label.optional(),
    temporaryTool: toolInput.optional(),
    items: z.array(itemInput).min(1).max(4000),
  })
  .strict();
export const assetInput = z
  .object({
    name: label,
    kind: label,
    path: z.string().min(1).max(500).optional(),
    values: z.array(z.object({ target, value })).max(4000).optional(),
  })
  .strict();
export const appendInput = z.object({ sessionId: uid, items: z.array(itemInput).min(1).max(4000) });
export const resultInput = z.object({
  sessionId: uid,
  offset: z.number().int().nonnegative().optional(),
});
export const editInput = z.object({
  revision: version,
  changes: z
    .array(
      z.object({
        id: uid,
        decision: z.enum(['accepted', 'adjusted', 'return', 'issue', 'pending']),
        value: value.optional(),
        note: z.string().max(2000).optional(),
      }),
    )
    .min(1)
    .max(4000),
});
export const builtins: StudioTool[] = [
  {
    id: 'audio-segmenter',
    kind: 'audio',
    origin: 'builtin',
    version: '1.0.0',
    name: '语音切分',
    description: '查看波形、试听前后片段，按毫秒调整切分点。',
  },
  {
    id: 'review',
    kind: 'json',
    origin: 'builtin',
    version: '1.0.0',
    name: '数据审核',
    description: '逐项核对 AI 建议，编辑文本、数值或 JSON 标注。',
  },
];
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new DomainError('STUDIO_CONFLICT', message, 409);
}
const mutable = ['OPEN', 'SEALED'] as const;
export const activeSession = (jobId: string) =>
  and(eq(sessions.jobId, jobId), inArray(sessions.state, [...mutable]));
function validate(tool: StudioTool, items: WorkItem[]) {
  check(
    items.length <= 4000 && JSON.stringify(items).length < 8_000_000,
    '单个工作集最多 4000 项或 8 MB，请分批处理',
  );
  const seen = new Set<string>();
  const sourceVersions = new Map<string, number>();
  for (const i of items) {
    check(
      !sourceVersions.has(i.assetId) || sourceVersions.get(i.assetId) === i.version,
      '资产版本不一致',
    );
    sourceVersions.set(i.assetId, i.version);
    const key = i.assetId + '#' + i.target;
    check(!seen.has(key), '同一工作集不能重复添加目标');
    seen.add(key);
    if (tool.kind === 'audio' && !['return', 'issue'].includes(i.decision)) {
      check(
        typeof i.value === 'number' && Number.isSafeInteger(i.value) && i.value >= 0,
        '切分位置必须是非负整数毫秒',
      );
    }
  }
}
async function safeFile(root: string, path: string, max: number) {
  check(
    path.split('/').every((p) => p && !p.startsWith('.') && !p.includes('\\')),
    '只允许目录内的普通文件',
  );
  const base = await realpath(root),
    file = resolve(base, path);
  check(
    file.startsWith(base + sep) && (await realpath(file)) === file,
    '不允许符号链接或跨目录访问',
  );
  const st = await stat(file);
  check(st.isFile() && st.size > 0 && st.size <= max, '文件为空、过大或不是普通文件');
  return file;
}
async function libraryDir(repo: string, create = false) {
  let dir = await realpath(repo);
  for (const part of ['.workbench', 'tools']) {
    dir = join(dir, part);
    if (create)
      await mkdir(dir).catch((e) => {
        if (e.code !== 'EEXIST') throw e;
      });
    check((await realpath(dir)) === dir, '工具目录不能包含符号链接');
  }
  return dir;
}
export class Studio {
  constructor(
    readonly db: Db,
    readonly root: string,
  ) {}
  project(pid: string) {
    return requireValue(this.db.select().from(projects).where(eq(projects.id, pid)).get(), '项目');
  }
  async library(repo: string, fallback?: string) {
    const tools = [...builtins],
      warnings: string[] = [];
    try {
      const dir = await libraryDir(repo);
      for (const entry of (await readdir(dir, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .slice(0, 100)) {
        try {
          const manifest = JSON.parse(
            await readFile(await safeFile(dir, entry.name + '/tool.json', 20000), 'utf8'),
          );
          const html = await readFile(
            await safeFile(dir, entry.name + '/' + (manifest.entry ?? 'index.html'), 450000),
            'utf8',
          );
          const tool = toolInput.parse({ ...manifest, html });
          check(
            tool.id === entry.name && !tools.some((t) => t.id === tool.id),
            '工具标识重复或与目录不同',
          );
          tools.push({ ...tool, kind: 'html', origin: 'project' });
        } catch {
          warnings.push(entry.name + ' 的工具清单或单文件页面无效');
        }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
        warnings.push('工具目录不可用，请检查权限及符号链接');
    }
    if (fallback && fallback !== repo) {
      const main = await this.library(fallback);
      tools.push(...main.tools.filter((t) => !tools.some((local) => local.id === t.id)));
    }
    return { tools, warnings };
  }
  async saveTool(pid: string, sid: string) {
    const s = this.session(pid, sid),
      p = this.project(pid);
    check(s.tool.origin === 'temporary' && s.tool.html, '仅临时工具可保存');
    check(
      !this.db.select().from(projectClaims).where(eq(projectClaims.projectId, pid)).get(),
      '项目正在写入，稍后再保存工具',
    );
    const dir = await libraryDir(p.repositoryPath, true);
    const tool = toolInput.parse(s.tool);
    check(!builtins.some((b) => b.id === tool.id), '标识与内置工具重复');
    const dest = join(dir, tool.id);
    await mkdir(dest).catch(() => {
      throw new DomainError('TOOL_EXISTS', '同名工具已存在或不能写入，请更换标识');
    });
    const { html, ...info } = tool;
    await writeFile(join(dest, 'index.html'), html, { flag: 'wx' });
    await writeFile(
      join(dest, 'tool.json'),
      JSON.stringify({ ...info, entry: 'index.html' }, null, 2) + '\n',
      { flag: 'wx' },
    );
    return { path: '.workbench/tools/' + tool.id };
  }
  blob(pid: string, hash: string) {
    return join(
      this.root,
      'data',
      'studio',
      uid.parse(pid),
      z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .parse(hash),
    );
  }
  async media(pid: string, stream: Readable, name: string, path?: string): Promise<MediaSource> {
    const dir = join(this.root, 'data', 'studio', uid.parse(pid));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, id()),
      hash = createHash('sha256');
    let size = 0,
      head = Buffer.alloc(0);
    try {
      await pipeline(
        stream,
        new Transform({
          transform(chunk: Buffer, _, cb) {
            size += chunk.length;
            if (size > 512 * 1024 * 1024)
              return cb(new DomainError('MEDIA_SIZE', '单个素材不超过 512 MiB', 413));
            if (head.length < 32) head = Buffer.concat([head, chunk.subarray(0, 32)]);
            hash.update(chunk);
            cb(null, chunk);
          },
        }),
        createWriteStream(tmp, { flags: 'wx', mode: 0o600 }),
      );
      const mime = detectMedia(head);
      check(mime !== 'application/octet-stream', '仅支持可识别的音频、视频和图片');
      const sha256 = hash.digest('hex');
      await link(tmp, this.blob(pid, sha256)).catch((e) => {
        if (e.code !== 'EEXIST') throw e;
      });
      return { sha256, mime, size, filename: basename(name), path };
    } finally {
      await rm(tmp, { force: true });
    }
  }
  async assetCreate(
    pid: string,
    input: z.infer<typeof assetInput>,
    repo?: string,
    upload?: { data: Buffer; name: string },
  ) {
    const p = this.project(pid);
    check(!(upload && input.path), '只允许一个素材来源');
    const source = upload
      ? await this.media(pid, Readable.from([upload.data]), upload.name)
      : input.path
        ? await this.media(
            pid,
            createReadStream(
              await safeFile(repo ?? p.repositoryPath, input.path, 512 * 1024 * 1024),
            ),
            input.path,
            input.path,
          )
        : null;
    const asset = {
      id: id(),
      projectId: pid,
      name: input.name,
      kind: input.kind,
      source,
      version: 1,
      createdAt: Date.now(),
    };
    const entries = input.values ?? [];
    check(new Set(entries.map((e) => e.target)).size === entries.length, '业务标识重复');
    const values = Object.fromEntries(
      entries.map((e) => [e.target, { value: e.value, human: false }]),
    );
    this.db.transaction((tx) => {
      tx.insert(assets).values(asset).run();
      tx.insert(versions)
        .values({ assetId: asset.id, version: 1, createdAt: asset.createdAt, values })
        .run();
      emit(tx, pid, 'asset.created', { assetId: asset.id });
    });
    return asset;
  }
  asset(pid: string, aid: string) {
    return requireValue(
      this.db
        .select()
        .from(assets)
        .where(and(eq(assets.projectId, pid), eq(assets.id, aid)))
        .get(),
      '资产',
    );
  }
  version(pid: string, aid: string, v: number) {
    const a = this.asset(pid, aid);
    const row = requireValue(
      this.db
        .select()
        .from(versions)
        .where(and(eq(versions.assetId, aid), eq(versions.version, v)))
        .get(),
      '资产版本',
    );
    return { ...a, ...row };
  }
  session(pid: string, sid: string) {
    return requireValue(
      this.db
        .select()
        .from(sessions)
        .where(and(eq(sessions.projectId, pid), eq(sessions.id, sid)))
        .get(),
      '协作',
    );
  }
  async index(
    pid: string,
    scope: { ticketId?: string; sessionId?: string } = {},
  ): Promise<StudioIndex> {
    const p = this.project(pid);
    if (scope.sessionId) {
      const s = this.session(pid, scope.sessionId);
      const ids = Array.from(new Set(s.items.map((i) => i.assetId)));
      return {
        assets: this.db
          .select()
          .from(assets)
          .where(and(eq(assets.projectId, pid), inArray(assets.id, ids)))
          .all(),
        tools: [],
        warnings: [],
        sessions: [],
        links: [],
      };
    }
    const { tools, warnings } = scope.ticketId
      ? { tools: [], warnings: [] }
      : await this.library(p.repositoryPath);
    const relation = this.db
      .select({ assetId: links.assetId, ticketId: links.ticketId, version: links.version })
      .from(links)
      .innerJoin(assets, eq(assets.id, links.assetId))
      .where(
        and(
          eq(assets.projectId, pid),
          scope.ticketId ? eq(links.ticketId, scope.ticketId) : undefined,
        ),
      )
      .all();
    const list = this.db
      .select()
      .from(assets)
      .where(
        and(
          eq(assets.projectId, pid),
          scope.ticketId
            ? inArray(
                assets.id,
                relation.map((l) => l.assetId),
              )
            : undefined,
        ),
      )
      .orderBy(desc(assets.createdAt))
      .all();
    const cards = this.db
      .select({
        id: sessions.id,
        projectId: sessions.projectId,
        ticketId: sessions.ticketId,
        jobId: sessions.jobId,
        title: sessions.title,
        state: sessions.state,
        revision: sessions.revision,
        updatedAt: sessions.updatedAt,
        createdAt: sessions.createdAt,
        summary: sessions.summary,
        versions: sessions.versions,
        tool: sql<string>`json_remove(${sessions.tool},'$.html')`,
        total: sql<number>`json_array_length(${sessions.items})`,
        automatic: sql<number>`(select count(*) from json_each(${sessions.items}) where json_extract(value,'$.decision')='auto')`,
        done: sql<number>`(select count(*) from json_each(${sessions.items}) where json_extract(value,'$.decision') not in ('pending','auto'))`,
      })
      .from(sessions)
      .where(
        and(
          eq(sessions.projectId, pid),
          scope.ticketId ? eq(sessions.ticketId, scope.ticketId) : undefined,
        ),
      )
      .orderBy(desc(sessions.updatedAt))
      .all();
    return {
      assets: list,
      tools: tools.map(({ html, ...t }) => t),
      warnings,
      sessions: cards.map((c) => ({
        ...c,
        tool: JSON.parse(c.tool),
        total: c.total - c.automatic,
      })),
      links: relation,
    };
  }
  bind(pid: string, tid: string, aid: string, v: number) {
    this.version(pid, aid, v);
    const t = requireValue(
      this.db
        .select()
        .from(tickets)
        .where(and(eq(tickets.id, tid), eq(tickets.projectId, pid)))
        .get(),
      'Ticket',
    );
    check(
      !['DONE', 'CANCELLED', 'IN_PROGRESS'].includes(t.status),
      '不能改动执行中或已经结束的 Ticket 引用',
    );
    this.db
      .insert(links)
      .values({ ticketId: tid, assetId: aid, version: v })
      .onConflictDoUpdate({ target: [links.ticketId, links.assetId], set: { version: v } })
      .run();
    emit(this.db, pid, 'asset.linked', { ticketId: tid, assetId: aid, version: v });
    return { ok: true };
  }
  private items(pid: string, input: z.infer<typeof itemInput>[], tool: StudioTool) {
    const cache = new Map<string, ReturnType<Studio['version']>>();
    return input.map((i): WorkItem => {
      const a = cache.get(i.assetId) ?? this.version(pid, i.assetId, i.version);
      cache.set(i.assetId, a);
      check(a.version === i.version, '一个工作集中的同一资产须使用相同版本');
      if (tool.kind === 'audio')
        check(a.source?.mime.startsWith('audio/'), '语音切分工具需要音频资产');
      const previous = Object.hasOwn(a.values, i.target) ? a.values[i.target] : undefined;
      if (i.automatic) check(!previous?.human, '禁止自动覆盖人工确认结果');
      const suggestion =
        i.suggestion === undefined
          ? previous
            ? previous.value
            : tool.kind === 'audio'
              ? 0
              : ''
          : i.suggestion;
      check(!i.automatic || i.suggestion !== undefined || previous, '自动结果须给出建议值');
      return {
        ...i,
        id: id(),
        reason: i.reason ?? '',
        required: i.required ?? true,
        suggestion,
        value: suggestion,
        decision: i.automatic ? 'auto' : 'pending',
        note: '',
      };
    });
  }
  async create(
    pid: string,
    input: z.infer<typeof createInput>,
    owner?: { ticketId: string; jobId: string; runId: string; repo: string },
  ) {
    const p = this.project(pid);
    const tool: StudioTool = input.temporaryTool
      ? { ...input.temporaryTool, kind: 'html', origin: 'temporary' }
      : requireValue(
          (await this.library(owner?.repo ?? p.repositoryPath, p.repositoryPath)).tools.find(
            (t) => t.id === (input.toolId ?? 'review'),
          ),
          '项目工具',
        );
    const items = this.items(pid, input.items, tool);
    validate(tool, items);
    check(
      items.some((i) => i.decision !== 'auto'),
      '无需人工介入时应直接保存资产',
    );
    if (owner) {
      this.owner(pid, owner.runId);
      const others = this.db
        .select({ items: sessions.items })
        .from(sessions)
        .where(activeSession(owner.jobId))
        .all();
      const assigned = new Set(
        others.flatMap((s) => s.items.map((i) => i.assetId + '#' + i.target)),
      );
      check(
        items.every((i) => !assigned.has(i.assetId + '#' + i.target)),
        '本轮已有协作在处理相同目标',
      );
    }
    const s = {
      id: id(),
      projectId: pid,
      ticketId: owner?.ticketId ?? null,
      jobId: owner?.jobId ?? null,
      runId: owner?.runId ?? null,
      title: input.title,
      tool,
      state: owner ? ('OPEN' as const) : ('SEALED' as const),
      revision: 1,
      items,
      versions: {},
      summary: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.db.insert(sessions).values(s).run();
    emit(this.db, pid, 'collaboration.created', { sessionId: s.id, ticketId: s.ticketId });
    return s;
  }
  append(pid: string, sid: string, input: z.infer<typeof itemInput>[], runId?: string) {
    const s = this.session(pid, sid);
    check(
      runId ? s.state === 'OPEN' && s.runId === runId : !s.jobId && s.state === 'SEALED',
      '当前协作不可追加',
    );
    const items = [...s.items, ...this.items(pid, input, s.tool)];
    validate(s.tool, items);

    return this.update(s, { items });
  }
  include(pid: string, sid: string, aid: string, targets: string[], rev: number) {
    const s = this.session(pid, sid);
    check(s.state === 'SEALED' && s.revision === rev, '需在封存后扩展复核范围，请刷新');
    const item = requireValue(
      s.items.find((i) => i.assetId === aid),
      '本次协作素材',
    );
    const a = this.version(pid, aid, item.version);
    check(
      targets.every((t) => Object.hasOwn(a.values, t)),
      '仅可复核当前素材版本中已存在的目标',
    );
    const items = [
      ...s.items,
      ...this.items(
        pid,
        targets.map((target) => ({
          assetId: aid,
          version: item.version,
          target,
          reason: '主动扩大检查范围',
        })),
        s.tool,
      ),
    ];
    validate(s.tool, items);
    return this.update(s, { items });
  }
  private update(s: ReturnType<Studio['session']>, patch: Partial<StudioSession>) {
    const updated = this.db
      .update(sessions)
      .set({ ...patch, updatedAt: Date.now(), revision: s.revision + 1 })
      .where(and(eq(sessions.id, s.id), eq(sessions.revision, s.revision)))
      .returning()
      .get();
    check(updated, '协作已更新，请刷新后重试');
    emit(this.db, s.projectId, 'collaboration.updated', {
      sessionId: s.id,
      ticketId: s.ticketId,
      state: updated.state,
    });
    return updated;
  }
  edit(pid: string, sid: string, input: z.infer<typeof editInput>) {
    const s = this.session(pid, sid);
    check(
      s.revision === input.revision && ['OPEN', 'SEALED'].includes(s.state),
      '协作已更新或结束，请重新加载',
    );
    const map = new Map(s.items.map((i) => [i.id, i]));
    for (const c of input.changes) {
      const item = map.get(c.id);
      check(item, '目标不属于当前工作集');
      if (item.decision === 'auto') check(c.decision === 'pending', '请先将自动结果加入人工复核');
      item.decision = c.decision;
      item.value =
        c.decision === 'accepted' ? item.suggestion : c.value === undefined ? item.value : c.value;
      if (c.note !== undefined) item.note = c.note;
    }
    validate(s.tool, s.items);
    return this.update(s, { items: s.items });
  }
  submit(pid: string, sid: string, rev: number) {
    return this.db.transaction(
      (tx) => {
        const store = new Studio(tx, this.root),
          s = store.session(pid, sid);
        if (s.state === 'SUBMITTED') return s;
        check(s.state === 'SEALED' && rev === s.revision, '需先等待 AI 封存工作集并刷新最新进度');
        check(!s.items.some((i) => i.required && i.decision === 'pending'), '仍有必填项待确认');
        check(
          !s.items.some((i) => ['issue', 'return'].includes(i.decision) && !i.note.trim()),
          '退回和异常事项需要填写原因',
        );
        if (s.jobId) {
          const job = tx.select().from(jobs).where(eq(jobs.id, s.jobId)).get();
          check(job?.status === 'PAUSED' && job.error === waiting, '原任务已取消或状态有变化');
        }
        const output: Record<string, number> = {};
        for (const aid of new Set(s.items.map((i) => i.assetId))) {
          const a = store.asset(pid, aid),
            items = s.items.filter((i) => i.assetId === aid);
          const base = store.version(pid, aid, items[0]!.version),
            current = store.version(pid, aid, a.version);
          const merged: Record<string, AssetValue> = { ...current.values };
          let changed = false;
          for (const i of items) {
            if (!['accepted', 'adjusted', 'auto'].includes(i.decision)) continue;
            check(
              JSON.stringify(base.values[i.target]) === JSON.stringify(current.values[i.target]),
              '目标 ' + i.target + ' 已被其他协作更新，请先同步并重新确认冲突项',
            );
            check(i.decision !== 'auto' || !current.values[i.target]?.human, '不可覆盖人工结果');
            merged[i.target] = {
              value: i.value,
              human: i.decision !== 'auto',
              note: i.note,
              session: s.id,
            };
            changed = true;
          }
          const v = a.version + Number(changed);
          if (changed) {
            tx.insert(versions)
              .values({
                assetId: aid,
                version: v,
                values: merged,
                sessionId: s.id,
                createdAt: Date.now(),
              })
              .run();
            tx.update(assets).set({ version: v }).where(eq(assets.id, aid)).run();
          }
          output[aid] = v;
          if (s.ticketId) store.bind(pid, s.ticketId, aid, v);
        }
        const summary = s.items.filter((i) => ['return', 'issue'].includes(i.decision)).length;
        return store.update(s, {
          state: 'SUBMITTED',
          versions: output,
          summary: summary ? '退回或异常 ' + summary + ' 项' : '已确认',
        });
      },
      { behavior: 'immediate' },
    );
  }
  sync(pid: string, sid: string, rev: number) {
    const s = this.session(pid, sid);
    check(s.state === 'SEALED' && s.revision === rev, '请重新加载协作');
    for (const aid of new Set(s.items.map((i) => i.assetId))) {
      const list = s.items.filter((i) => i.assetId === aid);
      const old = this.version(pid, aid, list[0]!.version),
        latest = this.version(pid, aid, this.asset(pid, aid).version);
      for (const i of list) {
        if (JSON.stringify(old.values[i.target]) !== JSON.stringify(latest.values[i.target])) {
          i.decision = 'pending';
          i.required = true;
          i.suggestion = latest.values[i.target]?.value ?? i.suggestion;
          i.value = i.suggestion;
          i.note = '';
        }
        i.version = latest.version;
      }
    }
    return this.update(s, { items: s.items });
  }
  owner(pid: string, rid: string) {
    const r = requireValue(
      this.db
        .select()
        .from(runs)
        .where(and(eq(runs.id, rid), eq(runs.projectId, pid)))
        .get(),
      '本轮执行',
    );
    const j = requireValue(
      this.db
        .select()
        .from(jobs)
        .where(eq(jobs.id, r.jobId ?? ''))
        .get(),
      '队列任务',
    );
    const t = requireValue(
      this.db.select().from(tickets).where(eq(tickets.id, j.targetId)).get(),
      'Ticket',
    );
    const w = requireValue(
      this.db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, j.workspaceId ?? ''))
        .get(),
      '工作区',
    );
    check(
      r.status === 'RUNNING' &&
        r.role === 'DEVELOPER' &&
        !r.resumeContext?.independentReview &&
        j.status === 'RUNNING' &&
        j.jobType === 'TICKET' &&
        j.projectId === pid &&
        r.ticketId === t.id &&
        w.ticketId === t.id &&
        t.executionAuthorization === 'AUTHORIZED',
      '仅授权开发中的 Ticket 可发起协作',
    );
    return { ticketId: t.id, runId: r.id, jobId: j.id, repo: w.path };
  }
}
export const waiting = '等待人工协作';
