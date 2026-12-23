import { afterEach, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  writeFile,
  readFile,
  cp,
  rm,
  symlink,
  mkdtemp,
  stat,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { openDatabase, deployments } from '@workbench/database';
import { StaticPublications } from '../apps/server/src/modules/static-publications.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const marker = '.workbench-deployment.json';
const original = {
  'index.html': '<script src="old.js"></script>',
  'old.js': 'bundle',
  'img/a.png': 'v1',
  same: 'same',
};
type Row = typeof deployments.$inferSelect;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'static-inventory-'));
  const store = openDatabase(':memory:');
  store.sqlite.pragma('foreign_keys=OFF');
  cleanup.push(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const api = new StaticPublications(store.db, root);
  const projectId = randomUUID(),
    pointer = api.pointer(projectId);
  async function build(
    files: Record<string, string>,
    previous?: Row,
    mode: 'full' | 'legacy' | 'managed' | 'changed' = 'full',
  ) {
    const id = randomUUID(),
      artifactPath = join(root, 'artifacts/deployments', id);
    const config = {
      ...(mode === 'managed' ? { deploy: { type: 'static' } } : {}),
      artifactExecution: true,
      scripts: ['publish'],
    };
    const configHash = hash(
      JSON.stringify({ config, scriptHashes: { publish: hash('reviewed') } }),
    );
    const row = store.db
      .insert(deployments)
      .values({
        id,
        projectId,
        artifactPath,
        config,
        configHash,
        createdAt: 1,
        updatedAt: 1,
        jobId: id,
        runId: id,
        workspaceId: id,
        ticketId: id,
        status: 'READY',
        phase: 'READY',
        sourceHash: id,
        previousDeploymentId: previous?.id,
        executionContract: {
          artifactExecution: true,
          staticPublication: {
            repositoryPath: root,
            targetRelativePath: 'public',
            fullInventoryConfigHash:
              mode === 'full' ? configHash : mode === 'legacy' ? undefined : hash('other'),
          },
        },
      })
      .returning()
      .get();
    await mkdir(join(artifactPath, 'scripts'), { recursive: true });
    await writeFile(join(artifactPath, 'scripts/publish'), 'reviewed');
    const items = [];
    for (const [path, body] of Object.entries(files)) {
      const file = join(artifactPath, 'site', path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, body);
      items.push({ path, bytes: Buffer.byteLength(body), sha256: hash(body) });
    }
    await writeFile(join(artifactPath, 'files.json'), JSON.stringify(items));
    await writeFile(
      join(artifactPath, 'manifest.json'),
      JSON.stringify({ deploymentId: id, projectId, configHash, sourceHash: id }),
    );
    return row;
  }
  async function publish(d: Row) {
    await cp(join(d.artifactPath, 'site'), api.site(d), { recursive: true });
    await writeFile(
      join(api.site(d), marker),
      JSON.stringify({
        deploymentId: d.id,
        projectId,
        configHash: d.configHash,
        sourceHash: d.sourceHash,
      }),
    );
  }
  async function start() {
    const a = await build(original);
    await api.prepare(a);
    await expect(stat(pointer)).rejects.toMatchObject({ code: 'ENOENT' });
    await publish(a);
    await api.activate(a);
    return a;
  }
  return { api, build, publish, start, pointer };
}

it('publishes the first site, uses path ownership, keeps old page assets one generation and rolls back atomically', async () => {
  const { api, start, pointer, build, publish } = await fixture();
  const a = await start();
  const files = { 'index.html': 'new', 'img/a.png': 'v2', same: 'same', 'new.js': 'added' };
  const b = await build(files, a);
  const track = vi.fn();
  await api.prepare(b, track);
  expect(track.mock.calls).toEqual([[{ label: '准备兼容资源', completed: 1, total: 1 }]]);
  for (const path of Object.keys(files))
    await expect(stat(join(api.site(b), path))).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await stat(join(api.site(b), 'old.js'))).ino).not.toBe(
    (await stat(join(pointer, 'old.js'))).ino,
  );
  await publish(b);
  expect(await api.isServing(a)).toBe(true);
  await api.activate(b);
  for (const [path, data] of Object.entries({ ...files, 'old.js': 'bundle' }))
    expect(await readFile(join(pointer, path), 'utf8')).toBe(data);
  expect(await readFile(join(api.site(a), 'img/a.png'), 'utf8')).toBe('v1');
  const c = await build(files, b);
  track.mockClear();
  await api.prepare(c, track);
  expect(track).not.toHaveBeenCalled();
  await publish(c);
  await api.activate(c);
  await expect(stat(join(pointer, 'old.js'))).rejects.toMatchObject({ code: 'ENOENT' });
  await api.rollback(c);
  expect(await api.isServing(b)).toBe(true);
  await api.rollback(b);
  expect(await api.isServing(a)).toBe(true);
});

it.each(['legacy', 'changed'] as const)('keeps full inheritance for %s recipes', async (mode) => {
  const { api, start, build } = await fixture();
  const a = await start(),
    b = await build(original, a, mode);
  await api.prepare(b);
  expect(await readFile(join(api.site(b), 'same'), 'utf8')).toBe('same');
});
it.each([
  '../escape',
  '/absolute',
  'a//b',
  'a/./b',
  '\\bad',
  'a/../b',
  'C:/file',
  'index.html',
  marker,
  'same/child',
  '',
])('rejects unsafe or duplicate entries %j before publication', async (path) => {
  const { api, build } = await fixture();
  const d = await build(original);
  const file = join(d.artifactPath, 'files.json');
  const entries = JSON.parse(await readFile(file, 'utf8'));
  entries.push({ ...entries[0], path });
  await writeFile(file, JSON.stringify(entries));
  await expect(api.prepare(d)).rejects.toThrow(/清单/);
});
it.each([
  'missing',
  'omitted',
  'symlink',
  'script',
  'malformed',
  'previous manifest',
  'previous corruption',
  'candidate symlink',
])('blocks untrusted input (%s) without touching the current entry', async (fault) => {
  const { api, start, build } = await fixture();
  const a = await start(),
    b = await build({ 'index.html': 'next', same: 'same' }, a);
  const path = join(b.artifactPath, 'files.json'),
    site = join(b.artifactPath, 'site');
  if (fault === 'missing') await rm(join(site, 'same'));
  if (fault === 'omitted')
    await writeFile(path, JSON.stringify(JSON.parse(await readFile(path, 'utf8')).slice(0, 1)));
  if (fault === 'symlink') {
    await rm(join(site, 'same'));
    await symlink(join(site, 'index.html'), join(site, 'same'));
  }
  if (fault === 'script') await writeFile(join(b.artifactPath, 'scripts/publish'), 'altered');
  if (fault === 'malformed') await writeFile(path, 'bad');
  if (fault === 'previous manifest')
    await writeFile(join(a.artifactPath, 'files.json'), await readFile(path));
  if (fault === 'previous corruption') await writeFile(join(api.site(a), 'old.js'), 'broken');
  if (fault === 'candidate symlink') {
    await mkdir(api.site(b), { recursive: true });
    await symlink(api.site(a), join(api.site(b), 'img'));
  }
  await expect(api.prepare(b)).rejects.toThrow();
  expect(await api.isServing(a)).toBe(true);
});
it.each(['manifest', 'partial', 'corrupt', 'compatibility'])(
  'rejects %s changes during publishing and retains the live site',
  async (fault) => {
    const { api, start, build, publish } = await fixture();
    const a = await start(),
      b = await build({ 'index.html': 'next', same: 'same' }, a);
    await api.prepare(b);
    await publish(b);
    if (fault === 'partial') await rm(join(api.site(b), 'same'));
    if (fault === 'manifest')
      await writeFile(
        join(b.artifactPath, 'files.json'),
        JSON.stringify(
          JSON.parse(await readFile(join(b.artifactPath, 'files.json'), 'utf8')).slice(0, 1),
        ),
      );
    if (fault === 'corrupt') await writeFile(join(api.site(b), 'same'), 'evil');
    if (fault === 'compatibility') await writeFile(join(api.site(b), 'old.js'), 'broken');
    await expect(api.activate(b)).rejects.toThrow();
    await api.rollback(b);
    expect(await api.isServing(a)).toBe(true);
    expect(await readFile(join(api.site(a), 'old.js'), 'utf8')).toBe('bundle');
  },
);

it('resumes a stopped preparation from a clean candidate without inheriting partial or extra files', async () => {
  const { api, start, build, publish, pointer } = await fixture();
  const a = await start(),
    b = await build({ 'index.html': 'next' }, a);
  await expect(
    api.prepare(b, () => {
      throw Error('interrupt');
    }),
  ).rejects.toThrow('interrupt');
  expect(await api.isServing(a)).toBe(true);
  await writeFile(join(api.site(b), 'partial'), 'discard');
  await api.prepare({ ...b, phase: 'PREPARING', stopConfirmed: true, recoveryAttempts: 1 });
  await publish(b);
  await api.activate(b);
  await expect(stat(join(pointer, 'partial'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(pointer, 'old.js'), 'utf8')).toBe('bundle');
  await expect(
    api.prepare({ ...b, phase: 'PREPARING', stopConfirmed: true, recoveryAttempts: 1 }),
  ).rejects.toThrow('正在服务');
  expect(await api.isServing(b)).toBe(true);
});

it('reuses only immutable matching releases, expires extras and rolls back independently', async () => {
  const { api, build, pointer } = await fixture();
  async function release(d: Row) {
    const stats = await api.publishStaticInventory(d, (await api.prepare(d))!);
    await api.activate(d);
    return stats;
  }
  const a = await build(original, undefined, 'managed');
  expect(await release(a)).toMatchObject({ copied: 4, linked: 0 });
  const b = await build(original, a, 'managed');
  expect(await release(b)).toMatchObject({ copied: 0, linked: 4 });
  const same = await stat(join(pointer, 'same'));
  expect(same.mode & 0o222).toBe(0);
  expect(same.ino).toBe((await stat(join(api.site(a), 'same'))).ino);
  expect(same.ino).not.toBe((await stat(join(b.artifactPath, 'site/same'))).ino);
  const files = { 'index.html': 'next', 'img/a.png': 'v2', same: 'same', 'new.js': 'added' };
  const c = await build(files, b, 'managed');
  expect(await release(c)).toMatchObject({ linked: 1, copied: 3, compatibility: 1 });
  expect(await readFile(join(pointer, 'old.js'), 'utf8')).toBe('bundle');
  expect(await readFile(join(pointer, 'img/a.png'), 'utf8')).toBe('v2');
  expect(await readFile(join(api.site(b), 'img/a.png'), 'utf8')).toBe('v1');
  await chmod(join(pointer, 'new.js'), 0o644);
  const d = await build(files, c, 'managed');
  expect(await release(d)).toMatchObject({ linked: 3, copied: 1, compatibility: 0 });
  await expect(stat(join(pointer, 'old.js'))).rejects.toMatchObject({ code: 'ENOENT' });
  await rm(api.site(a), { recursive: true });
  expect(await readFile(join(pointer, 'same'), 'utf8')).toBe('same');
  await api.rollback(d);
  expect(await api.isServing(c)).toBe(true);
});

it('leaves the serving site alone on interruption or corrupt frozen input despite an identical inventory', async () => {
  const { api, build, start } = await fixture();
  const legacy = await start();
  const a = await build(original, legacy, 'managed');
  expect(await api.publishStaticInventory(a, (await api.prepare(a))!)).toMatchObject({
    linked: 0,
    copied: 4,
  });
  await api.activate(a);
  const b = await build(original, a, 'managed');
  await writeFile(join(b.artifactPath, 'site/same'), 'fake');
  await expect(api.publishStaticInventory(b, (await api.prepare(b))!)).rejects.toThrow('校验失败');
  const c = await build(original, a, 'managed');
  await expect(
    api.publishStaticInventory(c, (await api.prepare(c))!, () => {
      throw Error('interrupt');
    }),
  ).rejects.toThrow('interrupt');
  expect(await api.isServing(a)).toBe(true);
});

it('checks cancellation immediately before replacing the live pointer', async () => {
  const { api, build, start } = await fixture();
  const a = await start();
  const b = await build(original, a, 'managed');
  await api.publishStaticInventory(b, (await api.prepare(b))!);
  await expect(
    api.activate(b, undefined, () => {
      throw Error('cancelled');
    }),
  ).rejects.toThrow('cancelled');
  expect(await api.isServing(a)).toBe(true);
});
