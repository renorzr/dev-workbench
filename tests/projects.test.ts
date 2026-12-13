import { it, expect } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '@workbench/database';
import { Projects } from '../apps/server/src/modules/projects.js';
import { git } from '../apps/server/src/infrastructure/git.js';
it('M1 registers independent Git projects, rejects invalid or duplicate repositories', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-projects-'));
  const store = openDatabase(':memory:');
  try {
    await git(dir, ['init', '-b', 'main']);
    await git(dir, ['config', 'user.email', 'test@example.test']);
    await git(dir, ['config', 'user.name', 'Test']);
    await writeFile(join(dir, 'README.md'), 'test');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-m', 'initial']);
    const manager = new Projects(store.db);
    const p = await manager.create({ name: 'Repository', repositoryPath: dir });
    expect(p.defaultBranch).toBe('main');
    expect(manager.list()).toHaveLength(1);
    await expect(manager.create({ name: 'Duplicate', repositoryPath: dir })).rejects.toMatchObject({
      code: 'REPOSITORY_REGISTERED',
    });
    await expect(
      manager.create({ name: 'Invalid', repositoryPath: '/not/existing' }),
    ).rejects.toMatchObject({ code: 'INVALID_REPOSITORY' });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
