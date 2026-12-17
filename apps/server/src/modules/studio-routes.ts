import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { tickets, workspaces, collaborations } from '@workbench/database';
import { DomainError, requireValue, emit } from '@workbench/core';
import type { Workbench } from '../workbench.js';
import { Studio, createInput, appendInput, assetInput, editInput } from './studio.js';
import { attachmentBodyLimit, attachmentStream, attachmentUpload } from './attachments.js';
import { gitSnapshot, sameSnapshot } from '../infrastructure/git.js';
import { Dependencies } from './dependencies.js';

export function registerStudio(app: FastifyInstance, w: Workbench) {
  const store = new Studio(w.db, w.root),
    base = '/api/projects/:pid/studio',
    session = base + '/sessions/:sid';
  const param = (r: FastifyRequest, k: string) =>
    z
      .string()
      .uuid()
      .parse((r.params as Record<string, string>)[k]);
  const pid = (r: FastifyRequest) => param(r, 'pid'),
    sid = (r: FastifyRequest) => param(r, 'sid'),
    aid = (r: FastifyRequest) => param(r, 'aid');
  const revision = (r: FastifyRequest) =>
    z.object({ revision: z.number().int().positive() }).parse(r.body).revision;
  app.get(base, (r) =>
    store.index(
      pid(r),
      z
        .object({ ticketId: z.string().uuid().optional(), sessionId: z.string().uuid().optional() })
        .parse(r.query),
    ),
  );
  app.post(base + '/assets', { bodyLimit: attachmentBodyLimit }, async (r) => {
    const { upload, fromTicket, ...asset } = assetInput
      .extend({ upload: attachmentUpload.optional(), fromTicket: z.string().uuid().optional() })
      .parse(r.body);
    let repo: string | undefined;
    if (fromTicket) {
      const t = requireValue(
        w.db
          .select()
          .from(tickets)
          .where(and(eq(tickets.id, fromTicket), eq(tickets.projectId, pid(r))))
          .get(),
      );
      const result = new Dependencies(w.db).result(requireValue(t.currentResultId, '固定成果'));
      const ws = requireValue(
        w.db
          .select()
          .from(workspaces)
          .where(and(eq(workspaces.projectId, pid(r)), eq(workspaces.id, result.workspaceId)))
          .get(),
      );
      if (
        ws.resourceStatus !== 'ACTIVE' ||
        !sameSnapshot(result.snapshot, await gitSnapshot(ws.path))
      )
        throw new DomainError(
          'WORKSPACE_CHANGED',
          '成果工作区已回收或变动，请从固定版本导出后上传',
        );
      repo = ws.path;
    }
    return store.assetCreate(
      pid(r),
      asset,
      repo,
      upload ? { name: upload.name, data: Buffer.from(upload.data, 'base64') } : undefined,
    );
  });
  app.get(base + '/assets/:aid/versions/:v', async (r) =>
    store.version(
      pid(r),
      aid(r),
      z.coerce
        .number()
        .int()
        .positive()
        .parse((r.params as { v: string }).v),
    ),
  );
  app.post(base + '/assets/:aid/link', async (r) => {
    const input = z
      .object({ ticketId: z.string().uuid(), version: z.number().int().positive() })
      .parse(r.body);
    return store.bind(pid(r), input.ticketId, aid(r), input.version);
  });
  app.get(base + '/assets/:aid/media', async (r, reply) => {
    const source = requireValue(store.asset(pid(r), aid(r)).source, '素材');
    const file = store.blob(pid(r), source.sha256);
    reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cache-Control', 'private, no-cache')
      .header('Accept-Ranges', 'bytes')
      .type(source.mime);
    const range = r.headers.range;
    if (!range)
      return reply.header('Content-Length', source.size).send(await attachmentStream(file));
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    const start = m?.[1] ? Number(m[1]) : Math.max(0, source.size - Number(m?.[2] || 0));
    const end = Math.min(source.size - 1, m?.[1] && m[2] ? Number(m[2]) : source.size - 1);
    if (!m || start > end || !Number.isSafeInteger(start) || !Number.isSafeInteger(end))
      return reply
        .code(416)
        .header('Content-Range', 'bytes */' + source.size)
        .send();
    return reply
      .code(206)
      .header('Content-Range', `bytes ${start}-${end}/${source.size}`)
      .header('Content-Length', end - start + 1)
      .send(await attachmentStream(file, start, end));
  });
  app.post(base + '/sessions', (r) => store.create(pid(r), createInput.parse(r.body)));
  app.get(session, async (r) => store.session(pid(r), sid(r)));
  app.post(session + '/include', async (r) => {
    const { assetId, targets } = z
      .object({
        assetId: z.string().uuid(),
        targets: z.array(z.string().trim().min(1).max(180)).min(1).max(4000),
      })
      .parse(r.body);
    return store.include(pid(r), sid(r), assetId, targets, revision(r));
  });
  app.post(session + '/items', async (r) =>
    store.append(pid(r), sid(r), appendInput.pick({ items: true }).parse(r.body).items),
  );
  app.patch(session, async (r) => store.edit(pid(r), sid(r), editInput.parse(r.body)));
  app.post(session + '/sync', async (r) => store.sync(pid(r), sid(r), revision(r)));
  app.post(session + '/submit', async (r) => {
    const s = store.submit(pid(r), sid(r), revision(r));
    if (s.jobId) void w.scheduler.pump(s.projectId);
    return s;
  });
  app.post(session + '/save-tool', (r) => store.saveTool(pid(r), sid(r)));
  app.post(session + '/cancel', async (r) => {
    const s = store.session(pid(r), sid(r));
    if (s.jobId || s.state !== 'SEALED' || s.revision !== revision(r))
      throw new DomainError('NOT_CANCELABLE', '请从原 Ticket 控制协作任务');
    w.db
      .update(collaborations)
      .set({ state: 'CANCELLED', updatedAt: Date.now() })
      .where(eq(collaborations.id, s.id))
      .run();
    emit(w.db, s.projectId, 'collaboration.cancelled', { sessionId: s.id });
    return { ok: true };
  });
}
