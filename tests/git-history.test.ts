import { it, expect } from 'vitest';
import { fixture, until } from './helpers.js';
import { git } from '../apps/server/src/infrastructure/git.js';
import { Dependencies } from '../apps/server/src/modules/dependencies.js';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
it('describes each delivery and revision in Git without adding a redundant merge parent', async () => {
  let revision = 0;
  const f = await fixture(async (o) => {
    if (o.role === 'DEVELOPER') await writeFile(join(o.cwd, 'preview.txt'), String(++revision));
  });
  try {
    const runtime = await f.w.runtimes.start(f.project.id);
    const original = runtime.run.bind(runtime);
    runtime.run = async (o) => {
      const result = await original(o);
      if (o.role === 'DEVELOPER' && revision === 2) {
        const report = JSON.parse(result.text);
        report.summary = '调整开场镜头并延长停留时间。\n\n验证记录见本机日志';
        result.text = JSON.stringify(report);
      }
      return result;
    };
    const t = f.w.tasks.createTicket(f.project.id, {
      title: '增加开场镜头',
      description: 'preview',
      executionAuthorization: 'AUTHORIZED',
    });
    const latest = () =>
      new Dependencies(f.store.db).result(f.w.tasks.ticket(t.id).currentResultId!);
    await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW');
    const first = latest();
    const log = (commit: string) => git(f.repositoryPath, ['show', '-s', '--format=%B', commit]);
    const shortId = 'T-' + t.id.slice(0, 8).toUpperCase();
    expect(await log(first.commit)).toBe(shortId + ' 增加开场镜头');
    f.w.tasks.requestChanges(t.id, '修正停留时间');
    await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW' && latest().id !== first.id);
    const second = latest(),
      message = await log(second.commit);
    expect(message).toBe(shortId + ' 调整开场镜头并延长停留时间');
    expect(message).not.toContain(t.id);
    expect(message).not.toContain('本机日志');
    expect(await git(f.repositoryPath, ['show', '-s', '--format=%P', second.commit])).toBe(
      first.commit,
    );
  } finally {
    await f.close();
  }
});
