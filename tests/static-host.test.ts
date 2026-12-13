import { it, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, symlink, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStaticHost } from '../apps/server/src/infrastructure/static-host.js';

it('serves MIME, HEAD, conditional requests and byte ranges, isolates files and follows atomic version switches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'static-host-'));
  const first = join(root, 'first'),
    second = join(root, 'second'),
    pointer = join(root, 'current');
  await mkdir(first);
  await mkdir(second);
  await writeFile(join(root, 'secret.txt'), 'private');
  await writeFile(join(first, 'index.html'), 'first');
  await writeFile(join(second, 'index.html'), 'second');
  await writeFile(join(first, 'audio.mp3'), '0123456789');
  await symlink(join(root, 'secret.txt'), join(first, 'escape.txt'));
  await symlink(first, pointer);
  const server = createStaticHost(() => pointer);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const full = await fetch(url + '/audio.mp3');
    const etag = full.headers.get('etag')!;
    expect(full.headers.get('content-type')).toBe('audio/mpeg');
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(await full.text()).toBe('0123456789');
    const range = await fetch(url + '/audio.mp3', { headers: { Range: 'bytes=2-5' } });
    expect(range.status).toBe(206);
    expect(range.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(await range.text()).toBe('2345');
    const tail = await fetch(url + '/audio.mp3', { headers: { Range: 'bytes=-3' } });
    expect(tail.status).toBe(206);
    expect(await tail.text()).toBe('789');
    const invalid = await fetch(url + '/audio.mp3', { headers: { Range: 'bytes=10-' } });
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get('content-range')).toBe('bytes */10');
    const head = await fetch(url + '/audio.mp3', {
      method: 'HEAD',
      headers: { Range: 'bytes=1-3' },
    });
    expect(head.status).toBe(206);
    expect(head.headers.get('content-length')).toBe('3');
    expect(await head.text()).toBe('');
    expect((await fetch(url + '/audio.mp3', { headers: { 'If-None-Match': etag } })).status).toBe(
      304,
    );
    const changed = await fetch(url + '/audio.mp3', {
      headers: { Range: 'bytes=1-2', 'If-Range': 'different-version' },
    });
    expect(changed.status).toBe(200);
    expect(await changed.text()).toBe('0123456789');
    expect((await fetch(url + '/escape.txt')).status).toBe(404);
    expect((await fetch(url + '/%2e%2e%2fsecret.txt')).status).toBe(404);
    expect((await fetch(url + '/%00')).status).toBe(400);
    expect((await fetch(url + '/', { method: 'POST' })).status).toBe(405);
    expect(await (await fetch(url)).text()).toBe('first');
    await symlink(second, pointer + '.next');
    await rename(pointer + '.next', pointer);
    expect(await (await fetch(url)).text()).toBe('second');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await rm(root, { recursive: true, force: true });
  }
});
