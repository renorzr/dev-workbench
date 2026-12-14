import { test, expect } from '@playwright/test';
import { mkdtemp, mkdir, rm, writeFile, symlink, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';
import { git } from '../../apps/server/src/infrastructure/git.js';

test('repository browses without switching, commits only the index and pushes to a local remote', async ({
  page,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-code-'));
  try {
    const dir = await repo(root);
    await git(root, ['clone', '--bare', dir, 'remote.git']);
    await git(dir, ['remote', 'add', 'origin', join(root, 'remote.git')]);
    await git(dir, ['fetch', 'origin']);
    await git(dir, ['branch', 'other']);
    await mkdir(join(dir, 'src'));
    await writeFile(join(dir, 'src', 'hello.ts'), 'export const value = 42;\n');
    await writeFile(join(dir, 'README.md'), 'updated readme\n');
    await writeFile(join(dir, '.env'), 'SECRET=value');
    await writeFile(join(dir, '.gitignore'), '.env\nexternal\n');
    await symlink(join(root, 'remote.git'), join(dir, 'external'));
    const project = await (
      await page.request.post('/api/projects', {
        data: { name: 'Code browser', repositoryPath: dir, deploymentMode: 'NONE' },
      })
    ).json();
    const url = '/api/projects/' + project.id + '/repository';
    for (const path of ['.env', '../remote.git/config', 'external/config', '.git/config']) {
      const response = await page.request.get(url + '/file', { params: { path } });
      expect(response.ok()).toBe(false);
    }
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto('/projects/' + project.id + '/code');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await expect(page.locator('.repo-source')).toContainText('updated readme', { timeout: 10000 });
    await page.locator('.repo-tree').getByText('src', { exact: true }).click({ timeout: 5000 });
    await page
      .locator('.repo-tree')
      .getByText('hello.ts', { exact: true })
      .click({ timeout: 5000 });
    await expect(page.locator('.repo-viewer strong')).toHaveText('src/hello.ts');
    await expect(page.getByText('42', { exact: true }).first()).toBeVisible();
    const selector = page.getByLabel('浏览工作区或版本');
    await selector.selectOption({ label: 'other' });
    await expect(page.locator('.repo-source')).toContainText('initial');
    expect(await git(dir, ['branch', '--show-current'])).toBe('main');
    await selector.selectOption('');
    await button('更改 3').click();
    await button('暂存 src/hello.ts').click();
    await expect(button('取消暂存 src/hello.ts')).toBeVisible();
    await page.getByLabel('提交说明').fill('add hello file');
    await button('提交并推送').click();
    await expect(page.getByRole('dialog')).toContainText('add hello file');
    expect(await git(dir, ['show', 'HEAD:README.md'])).toBe('initial');
    await button('确认Push').click();
    await expect(page.getByText('Push成功')).toBeVisible();
    expect(await git(join(root, 'remote.git'), ['rev-parse', 'main'])).toBe(
      await git(dir, ['rev-parse', 'HEAD']),
    );
    await button('历史').click();
    await expect(page.locator('.repo-message')).toContainText('add hello file');
    await expect(page.locator('.repo-viewer strong')).toHaveText('src/hello.ts');
    await expect(page.getByText('42', { exact: true }).first()).toBeVisible();
    await button('并排').click();
    await button('浏览此版本').click();
    await expect(page.locator('.repo-source')).toContainText('initial');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    const old = await (await page.request.get(url + '/state')).json();
    await writeFile(join(dir, 'README.md'), 'later\n');
    expect(
      (
        await page.request.post(url, {
          data: { operation: 'discard', token: old.token, path: 'README.md' },
        })
      ).status(),
    ).toBe(409);
    expect(await readFile(join(dir, 'README.md'), 'utf8')).toBe('later\n');
    expect(errors).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('remote operations, discard and retry use the reviewed working tree and a local bare repository', async ({
  request,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-remote-'));
  try {
    const dir = await repo(root);
    const remote = join(root, 'remote.git');
    await git(root, ['clone', '--bare', dir, remote]);
    await git(dir, ['remote', 'add', 'origin', remote]);
    await git(root, ['clone', remote, 'peer']);
    const peer = join(root, 'peer');
    await git(peer, ['config', 'user.name', 'Test']);
    await git(peer, ['config', 'user.email', 'test@example.test']);
    const project = await (
      await request.post('/api/projects', {
        data: { name: 'Remote operations', repositoryPath: dir, deploymentMode: 'NONE' },
      })
    ).json();
    const url = '/api/projects/' + project.id + '/repository';
    async function state() {
      return (await request.get(url + '/state')).json();
    }
    async function run(operation: string, path?: string, message?: string, ok = true) {
      const { token } = await state();
      const response = await request.post(url, { data: { token, operation, path, message } });
      expect(response.ok(), await response.text()).toBe(ok);
    }
    await writeFile(join(peer, 'README.md'), 'remote version\n');
    await git(peer, ['commit', '-am', 'remote update']);
    await git(peer, ['push', 'origin', 'main']);
    await run('fetch');
    expect((await state()).behind).toBe(1);
    await run('pull');
    expect(await readFile(join(dir, 'README.md'), 'utf8')).toBe('remote version\n');
    await writeFile(join(dir, 'README.md'), 'local version\n');
    await writeFile(join(dir, '中文 file.txt'), 'next\n');
    await run('stage');
    expect((await state()).changes.filter((c: { staged: boolean }) => c.staged)).toHaveLength(2);
    await run('unstage');
    await run('discard', 'README.md');
    expect(await readFile(join(dir, 'README.md'), 'utf8')).toBe('remote version\n');
    await run('stage', '中文 file.txt');
    await run('commit', undefined, 'add file');
    const head = await git(dir, ['rev-parse', 'HEAD']);
    await git(remote, ['config', 'receive.denyNonFastForwards', 'true']);
    await git(dir, ['remote', 'set-url', '--push', 'origin', join(root, 'missing.git')]);
    await run('push', undefined, undefined, false);
    expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(head);
    await git(dir, ['remote', 'set-url', '--push', 'origin', remote]);
    await run('push');
    expect(await git(remote, ['rev-parse', 'main'])).toBe(head);
    await git(peer, ['pull', '--ff-only']);
    await writeFile(join(dir, 'README.md'), 'local only');
    await git(dir, ['commit', '-am', 'local only']);
    const local = await git(dir, ['rev-parse', 'HEAD']);
    await writeFile(join(peer, 'README.md'), 'diverged\n');
    await git(peer, ['commit', '-am', 'diverged']);
    await git(peer, ['push', 'origin', 'main']);
    await run('pull', undefined, undefined, false);
    expect(await git(dir, ['rev-parse', 'HEAD'])).toBe(local);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
