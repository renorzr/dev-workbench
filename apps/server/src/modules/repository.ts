import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, readdir, lstat, unlink } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { DomainError, requireValue } from '@workbench/core';
import { workspaces, ticketResults } from '@workbench/database';
import type { RepositoryChange, RepositoryState, RepositoryCommit } from '@workbench/shared';
import { git, gitSnapshot, snapshotHash } from '../infrastructure/git.js';
import type { Workbench } from '../workbench.js';
import { detectMedia } from './attachments.js';

const run = promisify(execFile);
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const querySchema = z.object({
  workspace: z.string().uuid().optional(),
  rev: sha.optional(),
  path: z.string().max(4096).default(''),
  ignored: z.enum(['1', '0']).optional(),
  skip: z.coerce.number().int().min(0).default(0),
  kind: z.enum(['staged', 'working', 'commit']).optional(),
  search: z.string().max(256).optional(),
  download: z.literal('1').optional(),
});
const writeSchema = z
  .object({
    operation: z.enum(['stage', 'unstage', 'discard', 'commit', 'fetch', 'pull', 'push']),
    token: z.string().length(64),
    path: z.string().min(1).optional(),
    message: z.string().trim().min(1).max(10000).optional(),
  })
  .strict();
const sensitive =
  /(^|\/)(?:\.git|\.env(?:\..*)?|\.secrets|\.ssh|\.aws|\.npmrc|\.netrc|\.git-credentials|credentials\.json|id_(?:rsa|ed25519|ecdsa)|[^/]+\.(?:pem|key|p12|pfx))(?:\/|$)/i;
const fail = (message: string): never => {
  throw new DomainError('REPOSITORY_ERROR', message);
};
function validatePath(path: string) {
  if (
    path.split('/').some((part) => !part || part === '.' || part === '..') ||
    /[\\\0]/.test(path) ||
    sensitive.test(path)
  )
    fail('路径无效或该文件受保护');
}
const literal = { GIT_LITERAL_PATHSPECS: '1', GIT_TERMINAL_PROMPT: '0' };
function entries(raw: string) {
  return raw.split('\0').filter(Boolean);
}
function safeError(e: unknown) {
  if (e instanceof DomainError || e instanceof z.ZodError) throw e;
  const error = e as { stderr?: string; code?: string };
  const reason = String(error.stderr ?? '')
    .replace(/\S+:\/\/\S+/g, '[远程地址]')
    .slice(-600);
  fail(reason || '操作失败，请刷新并检查文件、Git 配置和访问权限');
}
const projectId = (req: FastifyRequest) => z.object({ id: z.string() }).parse(req.params).id;
async function source(w: Workbench, req: FastifyRequest) {
  const project = w.projects.get(projectId(req)),
    query = querySchema.parse(req.query);
  let root = project.repositoryPath;
  if ((await realpath(root)) !== root) fail('仓库路径已更改，请检查项目设置');
  if (query.workspace) {
    const workspace = requireValue(
      w.db
        .select()
        .from(workspaces)
        .where(and(eq(workspaces.id, query.workspace), eq(workspaces.projectId, project.id)))
        .get(),
      '工作区',
    );
    if (
      workspace.resourceStatus !== 'ACTIVE' ||
      workspace.kind !== 'WORKTREE' ||
      (await realpath(workspace.path)) !== workspace.path
    )
      fail('工作区已不可用，请浏览固定成果');
    root = workspace.path;
  }
  if (query.rev) await git(root, ['rev-parse', '--verify', query.rev + '^{commit}']);
  if (query.path) validatePath(query.path);
  return { root, project, query };
}

async function history(
  root: string,
  revision: string,
  skip: number,
  limit: number,
): Promise<RepositoryCommit[]> {
  const raw = await git(root, [
    'log',
    '--no-show-signature',
    '-z',
    '--format=%H%x00%an%x00%aI%x00%s',
    '--skip=' + skip,
    '-n',
    String(limit),
    revision,
    '--',
  ]);
  const fields = raw.split('\0');
  const commits: RepositoryCommit[] = [];
  for (let i = 0; i + 3 < fields.length; i += 4) {
    const [sha, author, date, subject] = fields.slice(i, i + 4);
    commits.push({ sha, author, date, subject: subject || '（无提交说明）' });
  }
  return commits;
}
async function changes(root: string): Promise<RepositoryChange[]> {
  const rows = entries(
    await git(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']),
  );
  const result: RepositoryChange[] = [];
  for (const row of rows) {
    const path = row.slice(3);
    if (row[0] !== ' ' && row[0] !== '?') result.push({ path, status: row[0], staged: true });
    if (row[1] !== ' ') result.push({ path, status: row[1], staged: false });
  }
  return result;
}
async function state(
  root: string,
  defaultBranch: string,
  primary: boolean,
): Promise<RepositoryState> {
  const [head, branch, refs, files] = await Promise.all([
    git(root, ['rev-parse', 'HEAD']),
    git(root, ['branch', '--show-current']),
    git(root, [
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(symref)',
      'refs/heads',
      'refs/remotes',
    ]),
    changes(root),
  ]);
  const branches: RepositoryState['branches'] = [];
  const trackingRefs = new Map<string, string>();
  let remote = '',
    target = branch;
  for (const row of refs.split('\n').filter(Boolean)) {
    const [ref, commit, upstream, upstreamRef, symref] = row.split('\0');
    if (symref) continue;
    if (ref.startsWith('refs/remotes/'))
      trackingRefs.set(ref.slice('refs/remotes/'.length), commit);
    branches.push({ name: ref.replace(/^refs\/(heads|remotes)\//, ''), sha: commit });
    if (ref === 'refs/heads/' + branch && upstream && upstream !== '.') {
      remote = upstream;
      target = upstreamRef.replace(/^refs\/heads\//, '');
    }
  }
  const writable = primary && branch === defaultBranch;
  if (!remote && (await git(root, ['remote'])).split('\n').includes('origin')) remote = 'origin';
  if (!/^[\w][\w.-]*$/.test(remote)) remote = '';
  const tracking = remote && trackingRefs.get(remote + '/' + target);
  let ahead = 0,
    behind = 0;
  if (tracking)
    [ahead, behind] = (
      await git(root, ['rev-list', '--left-right', '--count', head + '...' + tracking])
    )
      .split(/\s+/)
      .map(Number);
  const outgoing =
    remote && writable ? await history(root, tracking ? tracking + '..' + head : head, 0, 100) : [];
  const digest = createHash('sha256').update(
    JSON.stringify([head, branch, remote, target, tracking, files]),
  );
  if (writable) {
    if (remote) {
      digest.update(await git(root, ['remote', 'get-url', remote]));
      digest.update(await git(root, ['remote', 'get-url', '--push', '--all', remote]));
    }
    if (files.length) {
      digest.update(snapshotHash(await gitSnapshot(root)));
      digest.update(await git(root, ['diff', '--cached', '--raw', '--no-abbrev', '-z']));
    }
  }
  let destination = '';
  if (remote && writable) {
    const addresses = (await git(root, ['remote', 'get-url', '--push', '--all', remote])).split(
      '\n',
    );
    if (addresses.length === 1) {
      const address = addresses[0];
      try {
        const url = new URL(address);
        destination = url.host + url.pathname;
      } catch {
        destination = address.replace(/^[^/]*@/, '').split(/[?#]/)[0];
      }
    }
  }
  return {
    head,
    branch,
    destination,
    branches,
    changes: files,
    results: [],
    writable,
    remote,
    target,
    ahead,
    behind,
    outgoing,
    token: digest.digest('hex'),
  };
}
async function directory(root: string, path: string, rev?: string, ignored = false) {
  if (rev) {
    const raw = await git(root, ['ls-tree', '-z', path ? rev + ':' + path : rev]);
    return entries(raw)
      .map((line) => {
        const name = line.slice(line.indexOf('\t') + 1);
        return (path ? path + '/' : '') + name + (line.startsWith('040000 ') ? '/' : '');
      })
      .filter((name) => !sensitive.test(name));
  }
  const full = resolve(root, path);
  if ((await realpath(full)) !== full) fail('无法浏览链接目录');
  const children = (await readdir(full, { withFileTypes: true }))
    .filter((d) => !d.isSymbolicLink() && (d.isDirectory() || d.isFile()))
    .map((d) => (path ? path + '/' : '') + d.name + (d.isDirectory() ? '/' : ''))
    .filter((name) => !sensitive.test(name));
  if (ignored || !children.length) return children;
  // check-ignore only supports NUL-delimited results with --stdin.
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      'git',
      ['check-ignore', '--stdin', '-z'],
      { cwd: root, timeout: 15000, maxBuffer: 12 * 1024 * 1024 },
      (err, stdout) => {
        if (err && err.code !== 1) reject(err);
        else resolve(stdout);
      },
    );
    child.stdin!.on('error', reject);
    child.stdin!.end(children.map((name) => './' + name + '\0').join(''));
  });
  const blocked = new Set(entries(output).map((name) => name.replace(/^\.\//, '')));
  return children.filter((name) => !blocked.has(name));
}
async function fileResponse(
  root: string,
  path: string,
  rev: string | undefined,
  raw: boolean,
  download: boolean,
  req: FastifyRequest,
  reply: FastifyReply,
) {
  validatePath(path);
  let file: Awaited<ReturnType<typeof open>> | undefined;
  let blob = '',
    size = 0;
  if (rev) {
    const entry = await git(root, ['ls-tree', '-z', rev, '--', path], undefined, literal);
    if (!/^100(?:644|755) blob /.test(entry)) fail('请选择普通文件');
    blob = entry.split('\t')[0].split(' ')[2];
    size = Number(await git(root, ['cat-file', '-s', blob]));
  } else {
    const full = resolve(root, path);
    if ((await realpath(full)) !== full) fail('无法读取符号链接');
    file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || (await realpath('/proc/self/fd/' + file.fd)) !== full) {
      await file.close();
      fail('请选择仓库内的普通文件');
    }
    size = info.size;
  }
  let streaming = false;
  try {
    const max = 512 * 1024;
    let bytes: Buffer;
    if (file) {
      bytes = Buffer.alloc(Math.min(size, raw || size > max ? 32 : max));
      await file.read(bytes, 0, bytes.length, 0);
    } else if (size <= max) {
      bytes = (
        await run('git', ['cat-file', 'blob', blob], {
          cwd: root,
          encoding: 'buffer',
          maxBuffer: max + 1,
        })
      ).stdout;
    } else {
      const child = spawn('git', ['cat-file', 'blob', blob], {
        cwd: root,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      try {
        bytes = (await child.stdout.iterator().next()).value?.subarray(0, 32) ?? Buffer.alloc(0);
      } finally {
        child.kill();
      }
    }
    const type = detectMedia(bytes);
    if (!raw)
      return {
        size,
        type,
        text:
          size <= max && !bytes.includes(0) && type === 'application/octet-stream'
            ? bytes.toString('utf8')
            : null,
      };
    const inline = !download && type !== 'application/octet-stream';
    reply
      .header(
        'Content-Disposition',
        (inline ? 'inline' : 'attachment') +
          "; filename*=UTF-8''" +
          encodeURIComponent(basename(path)),
      )
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "sandbox; default-src 'none'")
      .type(type);
    if (file) {
      let start = 0,
        end = size - 1;
      reply.header('Accept-Ranges', 'bytes');
      if (req.headers.range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
        start = match?.[1] ? Number(match[1]) : Math.max(0, size - Number(match?.[2]));
        if (match?.[2] && match[1]) end = Math.min(end, Number(match[2]));
        if (!match || !Number.isSafeInteger(start) || start > end)
          return reply
            .code(416)
            .header('Content-Range', 'bytes */' + size)
            .send();
        reply.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`);
      }
      if (!size) return reply.send(Buffer.alloc(0));
      streaming = true;
      return reply
        .header('Content-Length', end - start + 1)
        .send(file.createReadStream({ start, end }));
    }
    const child = spawn('git', ['cat-file', 'blob', blob], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    reply.raw.on('close', () => child.kill());
    return reply.header('Content-Length', size).send(child.stdout);
  } finally {
    if (!streaming) await file?.close();
  }
}

async function commitDiffArgs(root: string, rev: string) {
  const parents = (await git(root, ['rev-list', '--parents', '-n', '1', rev])).split(' ');
  return parents[1]
    ? ['diff', parents[1], rev]
    : ['diff-tree', '--root', '--no-commit-id', '-r', rev];
}
async function patch(root: string, path: string, kind: string, rev?: string) {
  validatePath(path);
  const options = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '-p'];
  let args: string[];
  let untracked = false;
  if (kind === 'commit') {
    args = await commitDiffArgs(root, sha.parse(rev));
  } else {
    const change = (await changes(root)).find(
      (c) => c.path === path && c.staged === (kind === 'staged'),
    );
    if (!change) fail('文件状态已变化，请刷新');
    untracked = change?.status === '?';
    args = kind === 'staged' ? ['diff', '--cached'] : ['diff'];
  }
  if (untracked) {
    const full = resolve(root, path);
    if ((await realpath(full)) !== full || !(await lstat(full)).isFile()) fail('请选择普通文件');
    args.push('--no-index');
  }
  try {
    const result = await run(
      'git',
      [
        '-c',
        'core.quotePath=false',
        ...args,
        ...options,
        '--',
        ...(untracked ? ['/dev/null'] : []),
        path,
      ],
      {
        cwd: root,
        env: { ...process.env, ...literal },
        maxBuffer: 512 * 1024,
        timeout: 15000,
      },
    );
    return result.stdout;
  } catch (e) {
    const error = e as { code: string | number; stdout: string };
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      fail('差异超过 512 KB，请下载文件后查看');
    if (untracked && error.code === 1) return error.stdout;
    throw e;
  }
}

async function write(w: Workbench, id: string, body: z.infer<typeof writeSchema>) {
  return w.cleanup.withRepositoryLock(id, async (project) => {
    const root = project.repositoryPath;
    if (
      (await realpath(root)) !== root ||
      (await realpath(
        await git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      )) !== project.repositoryKey
    )
      fail('仓库路径已更改，请检查项目设置');
    const current = await state(root, project.defaultBranch, true);
    if (!current.writable || body.token !== current.token)
      fail('分支或工作区已变化，请刷新后重新核对');
    const { operation, path } = body;
    const { remote, target, head, changes: files } = current;
    if (['stage', 'unstage', 'discard'].includes(operation)) {
      const paths = files
        .filter((f) => f.staged === (operation === 'unstage') && (!path || path === f.path))
        .map((f) => f.path);
      if (!paths.length) fail('没有符合条件的文件');
      paths.forEach(validatePath);
      if (operation === 'discard') {
        const name = z.string().min(1).parse(path);
        if (files.some((f) => f.path === name && f.status === '?')) {
          const full = resolve(root, name);
          if ((await realpath(full)) !== full || !(await lstat(full)).isFile())
            fail('无法丢弃链接或目录');
          await unlink(full);
        } else await git(root, ['restore', '--worktree', '--', name], undefined, literal);
      } else if (operation === 'stage')
        await git(root, ['add', '-A', '--', ...paths], undefined, literal);
      else await git(root, ['restore', '--staged', '--', ...paths], undefined, literal);
    } else if (operation === 'commit') {
      const staged = files.filter((f) => f.staged);
      if (!staged.length || !body.message) fail('请先暂存文件并填写提交说明');
      staged.forEach((f) => validatePath(f.path));
      await git(root, ['commit', '-m', body.message!]);
    } else {
      if (!remote) fail('当前分支没有可用远程仓库');
      if (operation === 'fetch') await git(root, ['fetch', '--no-recurse-submodules', remote]);
      if (operation === 'pull') {
        if (files.length) fail('请先提交或处理本地修改');
        await git(root, ['fetch', '--no-recurse-submodules', remote, 'refs/heads/' + target]);
        if (
          (await git(root, ['rev-parse', 'HEAD'])) !== head ||
          (await git(root, ['branch', '--show-current'])) !== current.branch ||
          (await changes(root)).length
        )
          fail('工作区已变化，请刷新');
        await git(root, ['merge', '--ff-only', '--no-autostash', 'FETCH_HEAD']);
      }
      if (operation === 'push') {
        if (!current.destination) fail('请先配置唯一的推送地址');
        await git(root, ['push', '--no-follow-tags', remote, head + ':refs/heads/' + target]);
      }
    }
    return { head: await git(root, ['rev-parse', 'HEAD']) };
  });
}

export function registerRepository(app: FastifyInstance, w: Workbench) {
  const base = '/api/projects/:id/repository';
  app.post(base, async (req) => {
    try {
      return await write(w, projectId(req), writeSchema.parse(req.body));
    } catch (e) {
      safeError(e);
    }
  });
  app.get(base + '/:action', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    try {
      const { root, project, query } = await source(w, req);
      const { path, rev, workspace, kind, skip, search } = query;
      const { action } = z.object({ action: z.string() }).parse(req.params);
      if (action === 'state') {
        const data = await state(root, project.defaultBranch, !workspace && !rev);
        data.results = w.db
          .select({ ticketId: ticketResults.ticketId, sha: ticketResults.commit })
          .from(ticketResults)
          .where(eq(ticketResults.projectId, project.id))
          .orderBy(desc(ticketResults.createdAt))
          .all();
        if (rev) {
          data.head = rev;
          data.changes = [];
        }
        return data;
      }
      if (action === 'tree') {
        let paths: string[];
        if (search) {
          const raw = await git(
            root,
            rev
              ? ['ls-tree', '--name-only', '-rz', rev]
              : ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
          );
          paths = [
            ...new Set(
              entries(raw).filter(
                (p) => !sensitive.test(p) && p.toLowerCase().includes(search.toLowerCase()),
              ),
            ),
          ].slice(0, 500);
        } else paths = await directory(root, path, rev, query.ignored === '1');
        return { paths, unloadedDirectories: paths.filter((p) => p.endsWith('/')) };
      }
      if (action === 'file' || action === 'raw')
        return await fileResponse(root, path, rev, action === 'raw', !!query.download, req, reply);
      if (action === 'history') return await history(root, rev ?? 'HEAD', skip, 40);
      if (action === 'commit') {
        const commit = sha.parse(rev);
        const list = entries(
          await git(root, [
            ...(await commitDiffArgs(root, commit)),
            '--no-renames',
            '--name-status',
            '-z',
            '--',
          ]),
        );
        const files = [];
        for (let i = 0; i < list.length; i += 2) files.push({ status: list[i], path: list[i + 1] });
        return { files, message: await git(root, ['log', '-1', '--format=%B', commit]) };
      }
      if (action === 'diff') return { patch: await patch(root, path, kind ?? 'working', rev) };
      fail('未知的仓库操作');
    } catch (e) {
      safeError(e);
    }
  });
}
