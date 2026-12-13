import { open, readFile, unlink, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { processStart } from '@workbench/runtime-adapter';
export async function acquireInstance(path: string) {
  await mkdir(dirname(path), { recursive: true });
  const identity = {
    pid: process.pid,
    start: await processStart(process.pid),
    token: randomUUID(),
  };
  for (let i = 0; i < 2; i++) {
    try {
      const handle = await open(path, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(identity));
      await handle.close();
      return async () => {
        try {
          const current = JSON.parse(await readFile(path, 'utf8'));
          if (current.token === identity.token) await unlink(path);
        } catch {}
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let previous: { pid: number; start: string | null };
      try {
        previous = JSON.parse(await readFile(path, 'utf8'));
      } catch {
        throw new Error('Backend 锁文件无法读取，请确认没有实例运行后检查 data/backend.lock');
      }
      if (!previous.start || (await processStart(previous.pid)) === previous.start)
        throw new Error('该数据目录已有 Backend 实例运行');
      await unlink(path).catch(() => {});
    }
  }
  throw new Error('无法取得 Backend 实例锁');
}
