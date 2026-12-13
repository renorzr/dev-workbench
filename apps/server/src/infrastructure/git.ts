import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath, stat, mkdir, lstat, readlink, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, isAbsolute, join } from 'node:path';
import { DomainError } from '@workbench/core';
const exec = promisify(execFile);
export async function git(
  cwd: string,
  args: string[],
  maxBuffer = 12 * 1024 * 1024,
  env: Record<string, string> = {},
) {
  const { stdout } = await exec(
    'git',
    ['--no-optional-locks', '-c', 'core.quotePath=false', ...args],
    { cwd, maxBuffer, timeout: 30000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } },
  );
  return stdout.trimEnd();
}
// Read versioned recipe bytes from the saved result, never through a symlink or
// from an ignored/local file which cannot be reproduced by acceptance.
export async function gitFile(repository: string, commit: string, path: string) {
  const entry = await git(repository, ['ls-tree', commit, '--', path]);
  if (!/^100(?:644|755) blob /.test(entry))
    throw new Error(
      `固定成果中缺少普通文件 ${path}，请在 Ticket 工作区保存配置及脚本到 Git 成果后重试`,
    );
  const { stdout } = await exec('git', ['cat-file', 'blob', `${commit}:${path}`], {
    cwd: repository,
    encoding: 'buffer',
    maxBuffer: 12 * 1024 * 1024,
    timeout: 30000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout;
}
export async function inspectRepository(path: string, defaultBranch?: string) {
  if (!isAbsolute(path)) throw new DomainError('INVALID_PATH', '仓库必须使用绝对路径', 400);
  let repo: string;
  try {
    repo = await realpath(path);
    if (!(await stat(repo)).isDirectory()) throw new Error('not directory');
  } catch {
    throw new DomainError('INVALID_REPOSITORY', '目录不存在或无法访问', 400);
  }
  try {
    const top = await realpath(await git(repo, ['rev-parse', '--show-toplevel']));
    const key = await realpath(
      await git(top, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    );
    const branch =
      defaultBranch ||
      (await git(top, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => 'main'));
    await git(top, ['check-ref-format', '--branch', branch]);
    await git(top, ['rev-parse', '--verify', '--end-of-options', `${branch}^{commit}`]);
    await git(top, ['status', '--porcelain']);
    return { repositoryPath: top, repositoryKey: key, defaultBranch: branch };
  } catch (error) {
    throw new DomainError(
      'INVALID_REPOSITORY',
      `不是可读且包含提交的 Git 仓库，或默认分支不存在：${error instanceof Error ? error.message.split('\n')[0] : '未知错误'}`,
      400,
    );
  }
}
export async function addWorktree(
  repositoryPath: string,
  path: string,
  branch: string,
  baseBranch: string,
) {
  const base = await git(repositoryPath, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${baseBranch}^{commit}`,
  ]);
  await mkdir(resolve(path, '..'), { recursive: true });
  await git(repositoryPath, ['worktree', 'add', '-b', branch, path, base]);
  return base;
}
async function trackedDiffHash(path: string) {
  const child = spawn(
    'git',
    [
      '--no-optional-locks',
      '-c',
      'core.quotePath=false',
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--binary',
      'HEAD',
    ],
    {
      cwd: path,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: AbortSignal.timeout(120_000),
    },
  );
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  const finished = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Git 快照失败 (${signal ?? code})：${stderr.trim()}`));
    });
  });
  const digest = async () => {
    const hash = createHash('sha256');
    let lastNonWhitespace = hash.copy();
    // Match the UTF-8 decoding and trimEnd() of historical stored patches.
    for await (const chunk of child.stdout.setEncoding('utf8') as AsyncIterable<string>) {
      const trimmed = chunk.trimEnd();
      hash.update(trimmed);
      if (trimmed) lastNonWhitespace = hash.copy();
      hash.update(chunk.slice(trimmed.length));
    }
    return lastNonWhitespace.digest('hex');
  };
  const [hash] = await Promise.all([digest(), finished]);
  return hash;
}

export async function gitSnapshot(path: string) {
  const untracked = await git(path, ['ls-files', '--others', '--exclude-standard', '-z']);
  const hashes: Record<string, string> = {};
  for (const file of untracked.split('\0').filter(Boolean)) {
    const full = resolve(path, file),
      metadata = await lstat(full),
      hash = createHash('sha256');
    if (metadata.isSymbolicLink()) hash.update(`symlink:${await readlink(full)}`);
    else for await (const chunk of createReadStream(full)) hash.update(chunk);
    hashes[file] = hash.digest('hex');
  }
  return {
    head: await git(path, ['rev-parse', 'HEAD']),
    status: await git(path, ['status', '--porcelain=v1', '--untracked-files=all']),
    trackedDiffHash: await trackedDiffHash(path),
    untracked,
    untrackedHashes: hashes,
  };
}
export function snapshotHash(snapshot: unknown) {
  if (
    snapshot &&
    typeof snapshot === 'object' &&
    'diff' in snapshot &&
    typeof snapshot.diff === 'string'
  ) {
    const { diff, ...legacy } = snapshot;
    snapshot = { ...legacy, trackedDiffHash: createHash('sha256').update(diff).digest('hex') };
  }
  if (snapshot && typeof snapshot === 'object' && 'trackedDiffHash' in snapshot) {
    const { head, status, trackedDiffHash, untracked, untrackedHashes } = snapshot as Awaited<
      ReturnType<typeof gitSnapshot>
    >;
    snapshot = { head, status, trackedDiffHash, untracked, untrackedHashes };
  }
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

export function sameSnapshot(left: unknown, right: unknown) {
  if (left == null || right == null) return left === right;
  return snapshotHash(left) === snapshotHash(right);
}

// An unverified preparation input, never a ticket_results entry. The original
// worktree/index stays untouched and later changes cannot enter this snapshot.
export async function freezeWorkingCopy(
  path: string,
  expectedHash: string,
  previousResult?: string,
) {
  const before = await gitSnapshot(path);
  if (snapshotHash(before) !== expectedHash)
    throw new DomainError('WORKSPACE_CHANGED', '修改已变化，请刷新差异后重新提交');
  const temporary = await mkdtemp(join(tmpdir(), 'workbench-preparation-'));
  try {
    const env = {
      GIT_INDEX_FILE: join(temporary, 'index'),
      GIT_AUTHOR_NAME: 'Workbench',
      GIT_AUTHOR_EMAIL: 'workbench@localhost',
      GIT_COMMITTER_NAME: 'Workbench',
      GIT_COMMITTER_EMAIL: 'workbench@localhost',
    };
    await git(path, ['read-tree', 'HEAD'], undefined, env);
    await git(path, ['add', '-A', '--', '.'], undefined, env);
    const tree = await git(path, ['write-tree'], undefined, env);
    const parents = [...new Set([before.head, ...(previousResult ? [previousResult] : [])])];
    const commit = await git(
      path,
      [
        'commit-tree',
        tree,
        ...parents.flatMap((parent) => ['-p', parent]),
        '-m',
        'Unverified input for isolated integration and validation',
      ],
      undefined,
      env,
    );
    if (snapshotHash(await gitSnapshot(path)) !== expectedHash)
      throw new DomainError('WORKSPACE_CHANGED', '冻结期间修改发生变化，请刷新后重试');
    return commit;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
export async function workspaceDiff(path: string, baseCommit: string) {
  let diff = await git(path, ['diff', '--no-ext-diff', '--no-textconv', baseCommit, '--']);
  const files = await git(path, ['ls-files', '--others', '--exclude-standard', '-z']);
  for (const file of files.split('\0').filter(Boolean)) {
    // --no-index exits 1 when files differ; the output still contains the patch.
    try {
      diff +=
        '\n' +
        (await git(path, [
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--no-index',
          '--',
          '/dev/null',
          resolve(path, file),
        ]));
    } catch (error) {
      const out = (error as { stdout?: string }).stdout;
      if (out) diff += '\n' + out;
      else throw error;
    }
  }
  return diff;
}
