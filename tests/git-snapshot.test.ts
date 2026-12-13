import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { git, gitSnapshot, sameSnapshot } from '../apps/server/src/infrastructure/git.js';
import { repo } from './helpers.js';

it('compares historical patches to streaming snapshots and detects content changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wb-snapshot-'));
  try {
    const path = await repo(root);
    await writeFile(join(path, 'README.md'), '文字 \n\n');
    const { trackedDiffHash, ...fields } = await gitSnapshot(path);
    const diff = await git(path, ['diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD']);
    expect(trackedDiffHash).toBe(createHash('sha256').update(diff).digest('hex'));
    expect(sameSnapshot({ ...fields, diff }, await gitSnapshot(path))).toBe(true);
    await writeFile(join(path, 'README.md'), '其他 \n\n');
    expect(sameSnapshot({ ...fields, diff }, await gitSnapshot(path))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('captures a staged binary patch larger than the Git command buffer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wb-big-snapshot-'));
  try {
    const path = await repo(root);
    await writeFile(
      join(path, 'large.bin'),
      Buffer.concat([Buffer.alloc(1), randomBytes(11 * 1024 * 1024)]),
    );
    await git(path, ['add', 'large.bin']);
    const snapshot = await gitSnapshot(path);
    expect(snapshot.status).toContain('A  large.bin');
    expect(snapshot.trackedDiffHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(snapshot).length).toBeLessThan(512);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
