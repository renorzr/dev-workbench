import { readdir, readFile, readlink, realpath, lstat, mkdtemp, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { git } from './git.js';

export const retainedArtifactNames = new Set([
  'manifest.json',
  'deploy.json',
  'scripts',
  'deployment.log',
  'files.json',
  'changes.json',
  'published-resources.json',
  'static-publication.json',
]);
const generatedDirectories = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.output',
  '.cache',
  '.vite',
  '.pytest_cache',
  '.mypy_cache',
  '__pycache__',
]);
const within = (path: string, parent: string) => path === parent || path.startsWith(parent + sep);

// Reject redirects through symlinks and mounted subtrees. Only direct children of
// the application's dedicated resource directories may ever be removed.
export async function assertOwnedDirectory(path: string, parent: string) {
  if (dirname(resolve(path)) !== resolve(parent)) throw new Error('路径不属于本项目的资源目录');
  const canonicalParent = await realpath(parent);
  const canonicalPath = await realpath(path);
  if (
    canonicalPath !== join(canonicalParent, basename(path)) ||
    (await lstat(path)).isSymbolicLink()
  )
    throw new Error('资源目录经过符号链接，已保留');
  const mounts = await readFile('/proc/self/mountinfo', 'utf8');
  for (const line of mounts.split('\n')) {
    const field = line.split(' ')[4];
    if (!field) continue;
    const mount = field.replace(/\\([0-7]{3})/g, (_, code) =>
      String.fromCharCode(parseInt(code, 8)),
    );
    if (within(mount, canonicalPath)) throw new Error('资源目录包含挂载点，已保留');
  }
}

export async function workingTree(path: string) {
  if (await git(path, ['ls-files', '--unmerged'])) throw new Error('工作区存在未解决的冲突');
  const temp = await mkdtemp(join(tmpdir(), 'workbench-cleanup-index-'));
  try {
    const env = { GIT_INDEX_FILE: join(temp, 'index') };
    await git(path, ['read-tree', 'HEAD'], undefined, env);
    await git(path, ['add', '-A', '--', '.'], undefined, env);
    return await git(path, ['write-tree'], undefined, env);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function assertDisposableIgnoredFiles(path: string) {
  const emptyDirectory = async (directory: string): Promise<boolean> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !(await emptyDirectory(join(directory, entry.name))))
        return false;
    }
    return true;
  };
  const ignored = await git(path, [
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
    '-z',
  ]);
  for (const entry of ignored.split('\0').filter(Boolean)) {
    const name = entry.replace(/\/$/, '');
    const metadata = await lstat(join(path, name));
    // Removing a symlink never removes its target. Preserve ordinary ignored
    // files (local data/credentials) unless under recognized generated folders.
    if (metadata.isSymbolicLink()) continue;
    if (
      !name.split('/').some((part) => generatedDirectories.has(part)) &&
      !(metadata.isDirectory() && (await emptyDirectory(join(path, name))))
    )
      throw new Error(`存在未保存的忽略文件或目录 ${name}，已保留工作区`);
  }
  const stages = await git(path, ['ls-files', '--stage']);
  if (stages.split('\n').some((line) => line.startsWith('160000 ')))
    throw new Error('工作区包含子模块，已保留');
}

// Inspect processes owned by this service's user. Current/rollback deployments
// and queued jobs are protected independently in the database as well.
export async function processReference(
  paths: string[],
  removingOnly = false,
): Promise<string | null> {
  const roots = await Promise.all(paths.map((path) => realpath(path).catch(() => resolve(path))));
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    const proc = join('/proc', pid);
    try {
      if ((await lstat(proc)).uid !== process.getuid?.()) continue;
      // Zombies have released cwd, mappings and descriptors. Their /proc files
      // can be root-owned; treating that EACCES as an unknown live owner would
      // prevent every project from ever being collected until the parent reaps.
      const args = (await readFile(join(proc, 'cmdline'), 'utf8')).split('\0').filter(Boolean);
      if (!args.length && /^State:\s+[ZX]\b/m.test(await readFile(join(proc, 'status'), 'utf8')))
        continue;
      if (removingOnly) {
        if (
          basename(args[0] ?? '') !== 'git' ||
          !args.includes('worktree') ||
          !args.includes('remove')
        )
          continue;
      }
      if (
        args.some((arg) =>
          roots.some(
            (root) => arg === root || arg.startsWith(root + '/') || arg.includes('=' + root),
          ),
        )
      )
        return `进程 ${pid} 仍引用资源`;
      if (removingOnly) continue;
      // Non-dumpable login/service brokers can reject /proc inspection. They
      // do not execute project applications in their own process; their
      // user shells and application children are inspected separately.
      const command = (await readFile(join(proc, 'comm'), 'utf8')).trim();
      if (['sshd', 'sudo', 'su', 'systemd', 'dbus-daemon', '(sd-pam)'].includes(command)) continue;
      const absent = (error: NodeJS.ErrnoException) => {
        if (['ENOENT', 'ESRCH'].includes(error.code ?? '')) return '';
        throw error;
      };
      const locations = await Promise.all(
        ['cwd', 'exe'].map((name) => readlink(join(proc, name)).catch(absent)),
      );
      for (const fd of await readdir(join(proc, 'fd')).catch((error: NodeJS.ErrnoException) => {
        absent(error);
        return [];
      }))
        locations.push(await readlink(join(proc, 'fd', fd)).catch(absent));
      if (
        locations.some((location) =>
          roots.some((root) => within(location.replace(/ \(deleted\)$/, ''), root)),
        )
      )
        return `进程 ${pid} 仍在使用资源目录`;
      const maps = await readFile(join(proc, 'maps'), 'utf8').catch(absent);
      if (roots.some((root) => maps.includes(' ' + root + '/')))
        return `进程 ${pid} 仍在映射资源文件`;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const status = await readFile(join(proc, 'status'), 'utf8').catch(() => '');
      if (!['ENOENT', 'ESRCH'].includes(code ?? '') && !/^State:\s+[ZX]\b/m.test(status))
        throw new Error(`无法核验进程 ${pid} 的资源引用，暂缓回收`);
    }
  }
  return null;
}

export async function artifactChildren(path: string) {
  return (await readdir(path)).filter((name) => !retainedArtifactNames.has(name));
}
