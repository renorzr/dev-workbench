import { it, expect } from 'vitest';
import { access, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { runtimeConfigs } from '@workbench/database';
import type { RunOptions } from '@workbench/runtime-adapter';
import { fixture, until } from './helpers.js';
import { git } from '../apps/server/src/infrastructure/git.js';

function context(options: RunOptions) {
  return {
    projectRoot: JSON.parse(options.prompt.match(/主项目目录 projectRoot：(.+)/)![1]!),
    workspaceRoot: JSON.parse(options.prompt.match(/当前任务工作目录 workspaceRoot：(.+)/)![1]!),
  };
}

it('exposes the primary root on initial and resumed Ticket turns, so an ignored file with a project-specific name can be consumed without changing the primary repo or capturing the credential', async () => {
  const relative = join('local-provider', 'custom voice auth.conf');
  const marker = 'synthetic-test-credential';
  const turns: RunOptions[] = [];
  const f = await fixture(async (options) => {
    turns.push(options);
    const roots = context(options);
    expect(roots.projectRoot).toBe(f.repositoryPath);
    expect(roots.workspaceRoot).toBe(options.cwd);
    expect(options.cwd).not.toBe(f.repositoryPath);
    expect(options.prompt).toContain('任务源码和固定上游成果以 workspaceRoot 为准');
    expect(options.writableRoots).toEqual([
      options.cwd,
      join(f.repositoryPath, '.git'),
      await git(options.cwd, ['rev-parse', '--absolute-git-dir']),
      expect.stringMatching(/^\S+\/data\/attachment-exports\/run-[^/]+$/),
    ]);
    const target = join(options.cwd, relative);
    await expect(access(target)).rejects.toThrow();
    expect(await git(options.cwd, ['check-ignore', relative])).toBe(relative);
    await mkdir(join(options.cwd, 'local-provider'));
    await symlink(join(roots.projectRoot, relative), target);
    // Simulate the local loader, without returning credential contents to the Runtime.
    expect(await readFile(target, 'utf8')).toBe(marker);
  });
  try {
    await writeFile(join(f.repositoryPath, '.git/info/exclude'), 'local-provider/\n');
    await mkdir(join(f.repositoryPath, 'local-provider'));
    await writeFile(join(f.repositoryPath, relative), marker, { mode: 0o600 });
    const ticket = f.w.tasks.createTicket(f.project.id, {
      title: 'WAIT_ONCE',
      description: 'WAIT_ONCE then consume the existing local provider config',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => (f.instances[0]?.active.size ?? 0) > 0);
    const initial = [...f.instances[0]!.active.values()][0]!.options;
    expect(context(initial)).toEqual({
      projectRoot: f.repositoryPath,
      workspaceRoot: initial.cwd,
    });
    const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === ticket.id)!;
    await f.w.scheduler.interrupt(f.project.id, job.id);
    await until(() => f.w.tasks.job(job.id).status === 'PAUSED');
    await f.w.scheduler.resume(f.project.id, job.id);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
    expect(turns).toHaveLength(1);
    expect(turns[0]!.cwd).toBe(initial.cwd);
    expect(turns[0]!.prompt).toContain('恢复上下文');
    expect(await git(f.repositoryPath, ['status', '--porcelain'])).toBe('');
    expect(await readFile(join(f.repositoryPath, relative), 'utf8')).toBe(marker);
    const diff = await f.w.scheduler.diff(ticket.id);
    expect(diff.diff).not.toContain(marker);
    expect(JSON.stringify(f.w.snapshot(f.project.id))).not.toContain(marker);
  } finally {
    await f.close();
  }
});

it('keeps investigations read-only even when the primary project is the workspace', async () => {
  const turns: RunOptions[] = [];
  const f = await fixture(async (options) => {
    turns.push(options);
    expect(options.role).toBe('ASSISTANT');
    expect(options.networkAccess).toBe(true);
    expect(options.sandbox).toBe('read-only');
    expect(context(options)).toEqual({
      projectRoot: f.repositoryPath,
      workspaceRoot: f.repositoryPath,
    });
    expect(options.prompt).toContain('两个目录均只读');
    expect(options.prompt).toContain('在生成差异前限制输出');
    expect(options.writableRoots).toBeUndefined();
    expect(options.prompt).toContain('不得创建凭证桥接');
    expect(options.prompt).not.toContain('可在 workspaceRoot 内为必需的单个文件建立符号链接');
  });
  try {
    const action = f.w.tasks.createAction(f.project.id, {
      description: 'Investigate the configured provider',
      type: 'INVESTIGATION',
      executionMode: 'READ_ONLY',
    });
    await until(() => f.w.tasks.action(action.id).status === 'COMPLETED');
    expect(turns).toHaveLength(1);
    expect(await git(f.repositoryPath, ['status', '--porcelain'])).toBe('');
  } finally {
    await f.close();
  }
});

it('restricts initial and resumed Ticket turns to their workspace even with full-access project settings', async () => {
  const turns: RunOptions[] = [];
  const f = await fixture(async (options) => {
    turns.push(options);
    const { projectRoot, workspaceRoot } = context(options);
    expect(projectRoot).not.toBe(workspaceRoot);
    expect(options.writableRoots).toEqual([
      options.cwd,
      join(projectRoot, '.git'),
      await git(options.cwd, ['rev-parse', '--absolute-git-dir']),
      expect.stringMatching(/^\S+\/data\/attachment-exports\/run-[^/]+$/),
    ]);
    expect(options.writableRoots).not.toContain(projectRoot);
    expect(options.networkAccess).toBe(true);
    expect(options.sandbox).toBe('workspace-write');
    expect(options.prompt).toContain('主项目目录仅供只读查找');
    expect(options.prompt).toContain('来源只读，链接不得用于写入');
    await writeFile(join(workspaceRoot, 'local-resource.txt'), 'updated by Ticket\n');
  });
  try {
    f.store.db
      .update(runtimeConfigs)
      .set({ sandboxMode: 'danger-full-access' })
      .where(eq(runtimeConfigs.projectId, f.project.id))
      .run();
    const ticket = f.w.tasks.createTicket(f.project.id, {
      title: 'Write project resource',
      description: 'Update a project-local resource and preserve Ticket changes',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
    await expect(access(join(f.repositoryPath, 'local-resource.txt'))).rejects.toThrow();
    f.w.tasks.requestChanges(ticket.id, 'Run the project maintenance once more');
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW');
    expect(turns).toHaveLength(2);
    expect(turns[1]!.cwd).toBe(turns[0]!.cwd);
    expect((await f.w.scheduler.diff(ticket.id)).diff).toContain('implemented');
    expect(await git(f.repositoryPath, ['status', '--porcelain'])).toBe('');
  } finally {
    await f.close();
  }
});

it('preserves authorized maintenance writes when the workspace is the primary project', async () => {
  const turns: RunOptions[] = [];
  const f = await fixture(async (options) => {
    turns.push(options);
    expect(context(options)).toEqual({
      projectRoot: f.repositoryPath,
      workspaceRoot: f.repositoryPath,
    });
    expect(options.prompt).toContain('两者相同时，按本任务已有授权在该工作目录操作');
  });
  try {
    const action = f.w.tasks.createAction(f.project.id, {
      description: 'Maintain a local project configuration',
      type: 'MAINTENANCE',
    });
    await until(() => f.w.tasks.action(action.id).status === 'COMPLETED');
    expect(turns).toHaveLength(1);
    expect(await readFile(join(f.repositoryPath, 'result.txt'), 'utf8')).toBe('implemented\n');
  } finally {
    await f.close();
  }
});
