import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve, sep } from 'node:path';
import { z } from 'zod';
import { DomainError, id } from '@workbench/core';
import { attachmentMaxBytes, attachmentPattern } from '@workbench/shared';

const maxEncoded = Math.ceil(attachmentMaxBytes / 3) * 4;
export const attachmentUpload = z
  .object({
    name: z.string().trim().min(1).max(180),
    data: z
      .string()
      .min(1)
      .max(maxEncoded)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();
export const attachmentBodyLimit = maxEncoded + 4096;

export const exportAttachmentInput = z
  .object({
    name: z.string().trim().min(1).max(180),
    text: z.string().max(250_000).optional(),
    path: z.string().min(1).max(500).optional(),
  })
  .strict()
  .refine((input) => (input.text === undefined) !== (input.path === undefined));

export const exportAttachmentTool = {
  type: 'function' as const,
  name: 'workbench_attach_file',
  description:
    '返回可下载附件。只读角色可传 text 生成文本文件。Developer 可先把产物写入本轮指定的附件输出目录，然后传相对 path。返回 Markdown 可直接用于回复或报告，图片可内嵌，音视频链接会显示播放器。',
  inputSchema: z.toJSONSchema(exportAttachmentInput),
};

export function detectMedia(bytes: Buffer) {
  const tag = (at: number, length: number) => bytes.toString('ascii', at, at + length);
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(tag(0, 6))) return 'image/gif';
  if (tag(0, 4) === 'RIFF' && tag(8, 4) === 'WEBP') return 'image/webp';
  if (tag(0, 4) === 'RIFF' && tag(8, 4) === 'WAVE') return 'audio/wav';
  if (tag(0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0))
    return 'audio/mpeg';
  if (tag(0, 4) === 'OggS') return 'audio/ogg';
  if (tag(4, 4) === 'ftyp') return 'video/mp4';
  if (bytes.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex'))) return 'video/webm';
  return 'application/octet-stream';
}

const imageExtensions: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};
const blobName = (type: string) => 'file' + (imageExtensions[type] ?? '');

const storedAttachment = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  name: z.string(),
  size: z.number(),
  type: z.string(),
});

export class Attachments {
  constructor(readonly root: string) {}
  async save(projectId: string, original: string, bytes: Buffer) {
    if (!bytes.length || bytes.length > attachmentMaxBytes)
      throw new DomainError('ATTACHMENT_SIZE', '附件须大于 0 字节且不超过 25 MiB', 400);
    const name =
      basename(original.replaceAll('\\', '/'))
        .replace(/[\u0000-\u001f\u007f\uD800-\uDFFF]/gu, '_')
        .trim()
        .slice(0, 160) || 'attachment';
    const value = { id: id(), projectId, name, size: bytes.length, type: detectMedia(bytes) };
    const folder = this.folder(projectId, value.id);
    await mkdir(dirname(folder), { recursive: true, mode: 0o700 });
    await mkdir(folder, { mode: 0o700 });
    try {
      await writeFile(resolve(folder, blobName(value.type)), bytes, { mode: 0o600, flag: 'wx' });
      await writeFile(resolve(folder, 'metadata.json'), JSON.stringify(value), {
        mode: 0o600,
        flag: 'wx',
      });
    } catch (error) {
      await rm(folder, { recursive: true, force: true });
      throw error;
    }
    return this.link(value);
  }
  link(value: z.infer<typeof storedAttachment>) {
    const { projectId, name } = value;
    const url = `/api/projects/${projectId}/attachments/${value.id}/${encodeURIComponent(name).replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29'))}`;
    const label = name.replace(/[\\[\]]/g, '_');
    return {
      ...value,
      url,
      markdown: `${value.type.startsWith('image/') ? '!' : ''}[${label}](${url})`,
    };
  }
  private folder(projectId: string, attachmentId: string) {
    return resolve(
      this.root,
      'data/attachments',
      z.uuid().parse(projectId),
      z.uuid().parse(attachmentId),
    );
  }
  async get(projectId: string, attachmentId: string) {
    const directory = this.folder(projectId, attachmentId);
    try {
      const metadata = storedAttachment.parse(
        JSON.parse(await readFile(resolve(directory, 'metadata.json'), 'utf8')),
      );
      if (metadata.id !== attachmentId || metadata.projectId !== projectId)
        throw Error('Attachment mismatch');
      return { ...metadata, path: resolve(directory, blobName(metadata.type)) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      throw new DomainError('ATTACHMENT_NOT_FOUND', '附件不存在', 404);
    }
  }
  async materials(projectId: string, source: string) {
    const ids = [
      ...new Set(
        [...source.matchAll(attachmentPattern())]
          .filter((m) => m[1] === projectId)
          .map((m) => m[2]!),
      ),
    ].slice(-40);
    return (
      await Promise.all(
        ids.map((id) =>
          this.get(projectId, id).catch((error) => {
            if (error instanceof DomainError && error.code === 'ATTACHMENT_NOT_FOUND') return null;
            throw error;
          }),
        ),
      )
    ).filter((v) => v !== null);
  }
  async exportDirectory() {
    const parent = resolve(this.root, 'data/attachment-exports');
    await mkdir(parent, { recursive: true, mode: 0o700 });
    return mkdtemp(resolve(parent, 'run-'));
  }
  async fromExport(
    projectId: string,
    input: z.infer<typeof exportAttachmentInput>,
    directory?: string,
  ) {
    if (input.text !== undefined) return this.save(projectId, input.name, Buffer.from(input.text));
    if (!directory) throw new DomainError('ATTACHMENT_EXPORT', '当前角色可以用 text 返回文件', 400);
    const file = resolve(directory, input.path!);
    if (!file.startsWith(directory + sep) || (await realpath(file)) !== file)
      throw new DomainError('ATTACHMENT_EXPORT', '请选择本轮输出目录中的普通文件', 400);
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if ((await realpath(`/proc/self/fd/${fd.fd}`)) !== file)
        throw new DomainError('ATTACHMENT_EXPORT', '附件路径已发生变化', 409);
      const stat = await fd.stat();
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > attachmentMaxBytes)
        throw new DomainError('ATTACHMENT_SIZE', '附件须为普通文件且不超过 25 MiB', 400);
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new DomainError('ATTACHMENT_CHANGED', '附件在读取时发生变化', 409);
        offset += bytesRead;
      }
      const after = await fd.stat();
      if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs)
        throw new DomainError('ATTACHMENT_CHANGED', '附件在读取时发生变化', 409);
      return this.save(projectId, input.name, bytes);
    } finally {
      await fd.close();
    }
  }
}

export async function attachmentStream(path: string, start?: number, end?: number) {
  return (await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)).createReadStream({
    start,
    end,
  });
}
