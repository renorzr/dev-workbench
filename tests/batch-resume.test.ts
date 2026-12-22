import { it, expect } from 'vitest';
import { projects } from '@workbench/database';
import { join } from 'node:path';
import { writeFile, readFile } from 'node:fs/promises';
import { fixture, until } from './helpers.js';
import { reviewSite } from './deployment-review-helpers.js';
import { git } from '../apps/server/src/infrastructure/git.js';

it('resumes a failed integration report with the staged resolution, rejecting intervening edits', async () => {
  let path = '',
    resumed = false;
  const f = await fixture(async (o) => {
    if (o.role !== 'DEVELOPER') return;
    if (o.prompt.includes('解决合并冲突：')) {
      if (!path) {
        path = o.cwd;
        await writeFile(join(path, 'README.md'), 'a and b\n');
        await git(path, ['add', 'README.md']);
      } else if (o.prompt.includes('从原集成阶段恢复')) {
        expect(o.cwd).toBe(path);
        expect(await git(path, ['show', ':README.md'])).toBe('a and b');
        resumed = true;
      }
    } else if (!o.prompt.includes('验证补测：仅运行检查') && !path)
      await writeFile(join(o.cwd, 'README.md'), o.prompt.includes('change-a') ? 'a\n' : 'b\n');
  });
  const site = await reviewSite(f.repositoryPath, f.root);
  try {
    const p = f.project.id;
    f.store.db.update(projects).set({ deploymentMode: 'AUTO', reviewBatchSize: 0 }).run();
    const inputs: Record<string, string> = {};
    for (const title of ['change-a', 'change-b']) {
      const t = f.w.tasks.createTicket(p, {
        title,
        description: title,
        executionAuthorization: 'AUTHORIZED',
      });
      await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW', 10000);
      inputs[t.id] = f.w.tasks.ticket(t.id).currentResultId!;
    }
    const runtime = f.instances.at(-1)!;
    const run = runtime.run.bind(runtime);
    runtime.run = async (o) => {
      const result = await run(o);
      return path && !resumed ? { ...result, text: 'incomplete' } : result;
    };
    const a = f.w.scheduler.batches.request(p, inputs, 'MINIMAL');
    const status = () => f.w.tasks.action(a.id).status;
    await until(() => status() === 'FAILED', 15000);
    const job = f.w.snapshot(p).jobs.find((j) => j.targetId === a.id)!;
    expect(job.error).toContain('报告仍不完整');
    const file = join(path, 'README.md');
    const staged = await readFile(file);
    await writeFile(file, 'changed');
    await expect(f.w.scheduler.resume(p, job.id, true)).rejects.toMatchObject({
      code: 'BATCH_CHANGED',
    });
    await writeFile(file, staged);
    await f.w.scheduler.resume(p, job.id);
    await until(() => ['FAILED', 'COMPLETED'].includes(status()), 15000);
    expect(resumed).toBe(true);
    expect(status()).toBe('COMPLETED');
    expect(f.w.tasks.action(a.id).reviewBatch?.inputs).toEqual(inputs);
    expect(f.w.tasks.job(job.id).workspaceId).toBe(job.workspaceId);
  } finally {
    await f.close();
    await site.close();
  }
}, 50000);
