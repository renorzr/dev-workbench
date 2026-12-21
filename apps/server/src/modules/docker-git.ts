import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { git } from '../infrastructure/git.js';
import { docker } from './docker-resources.js';
import type { DockerInput } from './docker-workers.js';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
export const privateGitRoot = (root: string, workspace: string) =>
  resolve(root, 'runtimes', 'docker', 'git', digest(workspace));
const optional = async (file: string) =>
  readFile(file).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
const mergeFiles = ['MERGE_HEAD', 'MERGE_MODE', 'MERGE_MSG', 'AUTO_MERGE', 'ORIG_HEAD'];
async function hostState(workspace: string, gitdir: string) {
  const branch = await git(workspace, ['symbolic-ref', 'HEAD']);
  const head = await git(workspace, ['rev-parse', 'HEAD']);
  const merge = (await optional(join(gitdir, 'MERGE_HEAD')))?.toString().trim();
  // Ignore index stat-cache timestamps: a read-only status on the host must not lose private staging.
  const index = await git(workspace, ['ls-files', '--stage', '-z'], 64 * 1024 * 1024);
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([branch, head, merge]))
    .update(index)
    .digest('hex');
  return { branch, head, merge, fingerprint };
}

export async function prepareGit(root: string, input: DockerInput, temp: string) {
  const { workspace, repo, ticket } = input;
  const gitdir = await git(workspace, ['rev-parse', '--absolute-git-dir']);
  const objects = await realpath(
    await git(workspace, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']),
  );
  const common = await realpath(
    await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
  );
  if (
    objects !== join(common, 'objects') ||
    dirname(gitdir) !== join(common, 'worktrees') ||
    (await realpath((await readFile(join(gitdir, 'gitdir'), 'utf8')).trim())) !==
      join(workspace, '.git')
  )
    throw Error('Git 工作区不属于当前项目');
  const initial = await hostState(workspace, gitdir);
  const { head, branch } = initial;
  const mainRef = 'refs/heads/' + input.defaultBranch;
  await git(repo, ['check-ref-format', mainRef]);
  const expected = 'workbench/ticket-' + ticket.slice(0, 8);
  if (
    branch !== 'refs/heads/' + input.branch ||
    !(input.branch === expected || input.branch.startsWith(expected + '-')) ||
    branch === mainRef
  )
    throw Error('Git 分支不属于当前 Ticket');
  const main = await git(repo, ['rev-parse', '--verify', mainRef + '^{commit}']);
  const refs = new Map([[mainRef, main]]);
  for (const id of input.resultIds) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw Error('无效的依赖成果编号');
    const ref = 'refs/workbench/results/' + id;
    refs.set(ref, await git(repo, ['rev-parse', '--verify', ref + '^{commit}']));
  }
  const base = input.readOnly ? temp : privateGitRoot(root, workspace);
  await mkdir(base, { recursive: true, mode: 0o700 });
  const meta = join(base, initial.fingerprint);
  if (!(await lstat(meta).catch(() => undefined))) {
    const staging = await mkdtemp(join(base, 'init-'));
    try {
      await git(staging, [
        'init',
        '--bare',
        '--object-format=' + (head.length === 64 ? 'sha256' : 'sha1'),
        '.',
      ]);
      for (const [key, value] of Object.entries({
        'core.bare': 'false',
        'core.worktree': workspace,
        'user.name': 'Workbench',
        'user.email': 'workbench@localhost',
        'gc.auto': '0',
        'gc.pruneExpire': 'never',
        'core.hooksPath': '/dev/null',
      }))
        await git(staging, ['config', key, value]);
      await writeFile(join(staging, 'HEAD'), 'ref: ' + branch + '\n');
      for (const [ref, value] of [[branch, head], ...refs]) {
        await mkdir(dirname(join(staging, ref)), { recursive: true });
        await writeFile(join(staging, ref), value + '\n');
      }
      await writeFile(join(staging, 'objects/info/alternates'), '/workbench-objects\n');
      await copyFile(join(gitdir, 'index'), join(staging, 'index'));
      const shared = await git(workspace, ['rev-parse', '--shared-index-path']);
      if (shared)
        await git(workspace, ['update-index', '--no-split-index'], undefined, {
          GIT_INDEX_FILE: join(staging, 'index'),
        });
      for (const name of mergeFiles) {
        const data = await optional(join(gitdir, name));
        if (data) await writeFile(join(staging, name), data);
      }
      if ((await hostState(workspace, gitdir)).fingerprint !== initial.fingerprint)
        throw Error('初始化期间宿主工作区已变化');
      await rename(staging, meta);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  if ((await realpath(meta)) !== meta) throw Error('私有仓库路径异常');
  const pointer = join(temp, 'pointer');
  await writeFile(pointer, 'gitdir: /workbench-git\n');
  return { meta, pointer, objects, initial, workspace, gitdir, refs, main, base };
}
export type PrivateGit = Awaited<ReturnType<typeof prepareGit>>;
const inside = (id: string, args: string[]) =>
  docker(['exec', id, 'git', '--no-replace-objects', '-c', 'core.hooksPath=/dev/null', ...args]);
export async function refreshRefs(id: string, state: PrivateGit) {
  // Never follow a private symbolic ref when refreshing upstream snapshots.
  for (const [ref, value] of state.refs) await inside(id, ['update-ref', '--no-deref', ref, value]);
}

// Only a pack crosses the trust boundary. Never run host Git with the container's config,
// hooks, index, alternates or refs. Quarantine until index-pack has checked the stream.
async function transfer(id: string, state: PrivateGit, tip: string, quarantine: string) {
  const { workspace, objects, initial, refs } = state;
  const signal = AbortSignal.timeout(180000);
  const env = {
    ...process.env,
    GIT_INDEX_FILE: join(quarantine, 'index'),
    GIT_OBJECT_DIRECTORY: quarantine,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
    GIT_NO_REPLACE_OBJECTS: '1',
  };
  const producer = spawn(
    'docker',
    [
      'exec',
      '-i',
      id,
      'git',
      '--no-replace-objects',
      'pack-objects',
      '--stdout',
      '--revs',
      '--local',
      '--quiet',
    ],
    { signal },
  );
  const consumer = spawn('git', ['index-pack', '--stdin', '--strict'], {
    cwd: workspace,
    env,
    signal,
  });
  const checked = (child: typeof producer) => {
    let err = '';
    child.stderr.on('data', (chunk) => {
      err = (err + chunk).slice(-1200);
    });
    return new Promise<void>((ok, fail) => {
      child.once('error', fail);
      child.once('close', (code) => (code === 0 ? ok() : fail(Error('Git 对象导入失败 ' + err))));
    });
  };
  let result = '';
  consumer.stdout.on('data', (chunk) => {
    result += chunk;
  });
  producer.stdin.on('error', () => {});
  producer.stdin.end(
    [tip, ...new Set([initial.head, ...refs.values()].map((sha) => '^' + sha))].join('\n') + '\n',
  );
  const outcomes = await Promise.allSettled([
    checked(producer),
    checked(consumer),
    pipeline(producer.stdout, consumer.stdin),
  ]);
  for (const r of outcomes) if (r.status === 'rejected') throw r.reason;
  const pack = result.trim().match(/^pack\s+([a-f0-9]+)$/)?.[1];
  if (!pack || pack.length !== tip.length) throw Error('Git 对象包校验失败');
  const check = (args: string[]) => git(workspace, args, undefined, env as Record<string, string>);
  if ((await check(['rev-parse', '--verify', tip + '^{commit}'])) !== tip)
    throw Error('无效的 Ticket 提交');
  const ancestor = (a: string, b: string) =>
    check(['merge-base', '--is-ancestor', a, b]).then(
      () => true,
      () => false,
    );
  if (!(await ancestor(initial.head, tip))) {
    // Permit replay onto the default branch, but not a reset to an older tip.
    if (
      initial.merge ||
      (await ancestor(tip, initial.head)) ||
      !(await ancestor(state.main, tip)) ||
      tip === state.main
    )
      throw Error('拒绝导入非快进且未变基到最新默认分支的提交');
  }
  for (const parent of initial.merge?.split(/\s+/) ?? []) {
    if (!(await ancestor(parent, tip))) throw Error('未完成宿主工作区的依赖合并');
  }
  await check([
    '-c',
    'core.whitespace=-trailing-space,-space-before-tab',
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--check',
    initial.head,
    tip,
  ]);
  await check(['read-tree', tip]);
  for (const ext of ['pack', 'idx']) {
    const name = 'pack-' + pack + '.' + ext;
    await link(join(quarantine, 'pack', name), join(objects, 'pack', name)).catch((error) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
}

export async function importGit(id: string, state: PrivateGit) {
  const { workspace, gitdir, initial, objects } = state;
  const branch = await inside(id, ['symbolic-ref', 'HEAD']);
  if (branch !== initial.branch) throw Error('私有仓库未处于原 Ticket 分支，保留现场');
  const tip = await inside(id, ['rev-parse', 'HEAD']);
  if (!/^[0-9a-f]+$/.test(tip) || tip.length !== initial.head.length)
    throw Error('无效的 Ticket 提交编号');
  if (
    (await inside(id, ['ls-files', '--unmerged'])) ||
    (await docker([
      'exec',
      id,
      'sh',
      '-ec',
      'for p in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply sequencer; do if test -e /workbench-git/$p; then echo "$p"; fi; done',
    ]))
  )
    throw Error('私有仓库仍有未完成的合并或变基，请解决冲突并在当前 Ticket 分支完成提交');
  if ((await hostState(workspace, gitdir)).fingerprint !== initial.fingerprint)
    throw Error('宿主工作区已变化，拒绝覆盖');
  if (tip === initial.head) {
    if (initial.merge) throw Error('宿主工作区合并尚未完成');
    return;
  }
  const quarantine = await mkdtemp(join(objects, 'wb-import-'));
  try {
    await mkdir(join(quarantine, 'pack'));
    await transfer(id, state, tip, quarantine);
    const index = join(gitdir, 'index');
    const lock = index + '.lock';
    await writeFile(lock, '', { flag: 'wx' });
    try {
      if ((await hostState(workspace, gitdir)).fingerprint !== initial.fingerprint)
        throw Error('导入期间宿主工作区已变化，拒绝覆盖');
      await git(workspace, [
        '-c',
        'core.hooksPath=/dev/null',
        'update-ref',
        '--no-deref',
        '-m',
        '导入 Docker Ticket 成果',
        branch,
        tip,
        initial.head,
      ]);
      try {
        await rename(join(quarantine, 'index'), index);
      } catch (error) {
        await git(workspace, [
          '-c',
          'core.hooksPath=/dev/null',
          'update-ref',
          '--no-deref',
          branch,
          initial.head,
          tip,
        ]);
        throw error;
      }
      if (initial.merge)
        await git(workspace, ['-c', 'core.hooksPath=/dev/null', 'merge', '--quit']);
    } finally {
      await rm(lock, { force: true });
    }
    const next = await hostState(workspace, gitdir);
    // Do not replace another retained private repository on a return to an older baseline.
    const target = join(state.base, next.fingerprint);
    if (!(await lstat(target).catch(() => undefined))) await rename(state.meta, target);
  } finally {
    await rm(quarantine, { recursive: true, force: true });
  }
}
