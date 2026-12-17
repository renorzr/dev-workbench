import { Workbench } from '../apps/server/src/workbench.js';
import { it, expect } from 'vitest';
import { fixture, until, TestRuntime } from './helpers.js';
import { Studio } from '../apps/server/src/modules/studio.js';
import { projectClaims, locks, openDatabase } from '@workbench/database';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';

it('pauses only the requesting Ticket, seals appended items, and resumes with the pinned human result', async () => {
  let n = 0,
    sid = '',
    aid = '';
  const f = await fixture(async (o) => {
    if (o.role !== 'DEVELOPER' || !o.prompt.includes('AUDIO_TASK')) return;
    const call = async (tool: string, args: unknown) => {
      const r = (await o.onRequest({
        id: tool,
        method: 'item/tool/call',
        params: { callId: tool, tool, arguments: args },
      })) as any;
      if (!r.success) throw Error(r.contentItems[0].text);
      return JSON.parse(r.contentItems[0].text);
    };
    if (++n === 1) {
      expect(o.tools?.map((t) => t.name)).toContain('workbench_wait_collaboration');
      aid = (
        await call('workbench_save_asset', {
          name: 'source',
          kind: 'segment',
          values: [{ target: 'stable', value: 55 }],
        })
      ).assetId;
      sid = (
        await call('workbench_create_collaboration', {
          title: 'Check one',
          items: [{ assetId: aid, version: 1, target: 'line', suggestion: 12 }],
        })
      ).sessionId;
      await call('workbench_append_collaboration', {
        sessionId: sid,
        items: [{ assetId: aid, version: 1, target: 'other', automatic: true, suggestion: 123 }],
      });
      await call('workbench_wait_collaboration', { sessionId: sid });
    } else {
      expect(o.prompt).toContain(sid);
      const result = await call('workbench_get_collaboration_result', { sessionId: sid });
      expect(result.items[0].value).toBe(54);
      expect(result.versions[aid]).toBe(2);
    }
  });
  try {
    const p = f.project.id,
      store = new Studio(f.store.db, f.root);
    const a = f.w.tasks.createTicket(p, {
      title: 'AUDIO_TASK',
      description: 'AUDIO_TASK',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => ['FAILED', 'PAUSED'].includes(f.w.tasks.ticket(a.id).status));
    const j = f.w.snapshot(p).jobs.find((j) => j.targetId === a.id)!;
    expect(j.error).toBe('等待人工协作');
    expect(f.store.db.select().from(projectClaims).all()).toHaveLength(0);
    expect(f.store.db.select().from(locks).all()).toHaveLength(0);
    await expect(f.w.scheduler.resume(p, j.id)).rejects.toMatchObject({
      code: 'COLLABORATION_PENDING',
    });
    const b = f.w.tasks.createTicket(p, {
      title: 'other',
      description: 'other',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => f.w.tasks.ticket(b.id).status === 'REVIEW');
    const s = store.session(p, sid);
    expect(s.state).toBe('SEALED');
    expect((await store.index(p)).sessions[0]).toMatchObject({ total: 1, automatic: 1 });
    expect(() => store.submit(p, sid, s.revision)).toThrow('必填');
    const ready = store.edit(p, sid, {
      revision: s.revision,
      changes: [{ id: s.items[0]!.id, decision: 'adjusted', value: 54 }],
    });
    const done = store.submit(p, sid, ready.revision);
    expect(store.submit(p, sid, ready.revision)).toEqual(done);
    await f.w.scheduler.pump(p);
    await until(() => f.w.tasks.ticket(a.id).status === 'REVIEW');
    expect(n).toBe(2);
    expect(store.version(p, aid, 2).values).toMatchObject({
      stable: { value: 55 },
      line: { value: 54, human: true },
      other: { value: 123, human: false },
    });
  } finally {
    await f.close();
  }
});
it('merges disjoint patches, detects stale edits and reopens only the overlapping target', async () => {
  const f = await fixture();
  try {
    const p = f.project.id,
      store = new Studio(f.store.db, f.root);
    const a = await store.assetCreate(p, { name: 'A', kind: 'data' });
    const open = (targets: string[]) =>
      store.create(p, {
        title: 'check',
        items: targets.map((target) => ({ assetId: a.id, version: 1, target, suggestion: 1 })),
      });
    const confirm = async (targets: string[]) => {
      const s = await open(targets);
      return store.edit(p, s.id, {
        revision: 1,
        changes: s.items.map((i) => ({ id: i.id, decision: 'accepted' })),
      });
    };
    const first = await confirm(['x']),
      second = await confirm(['y']),
      third = await confirm(['x', 'z']);
    expect(() => store.edit(p, first.id, { revision: 1, changes: [] })).toThrow();
    expect(() => store.session('wrong', first.id)).toThrow();
    expect(() =>
      store.edit(p, first.id, {
        revision: 2,
        changes: [{ id: third.items[0]!.id, decision: 'pending' }],
      }),
    ).toThrow();
    store.submit(p, first.id, 2);
    store.submit(p, second.id, 2);
    expect(() => store.submit(p, third.id, 2)).toThrow('其他协作');
    expect(store.sync(p, third.id, 2).items.map((i) => i.decision)).toEqual([
      'pending',
      'accepted',
    ]);
    expect(Object.keys(store.version(p, a.id, 3).values)).toEqual(['x', 'y']);
    await expect(
      store.create(p, {
        title: 'bad',
        items: [{ assetId: a.id, version: 3, target: 'x', automatic: true }],
      }),
    ).rejects.toThrow('人工');
    const t = f.w.tasks.createTicket(p, { title: 'asset', description: '@asset(' + a.id + '@2)' });
    expect((await store.index(p)).links).toContainEqual({
      ticketId: t.id,
      assetId: a.id,
      version: 2,
    });
  } finally {
    await f.close();
  }
});
it('freezes project tools per session and refuses traversal', async () => {
  const f = await fixture();
  try {
    const store = new Studio(f.store.db, f.root),
      p = f.project.id;
    await expect(
      store.assetCreate(p, { name: 'private', kind: 'audio', path: '../bad' }),
    ).rejects.toThrow();
    const a = await store.assetCreate(p, { name: 'A', kind: 'data' });
    const items = [{ assetId: a.id, version: 1, target: 'cue' }];
    const temp = await store.create(p, {
      title: 'test',
      items,
      temporaryTool: {
        id: 'my-tool',
        name: 'test',
        version: '1',
        description: '',
        html: '<b>first</b>',
      },
    });
    await store.saveTool(p, temp.id);
    const s = await store.create(p, { title: 'use', items, toolId: 'my-tool' });
    await writeFile(join(f.repositoryPath, '.workbench/tools/my-tool/index.html'), '<b>next</b>');
    expect(store.session(p, s.id).tool.html).toContain('first');
    expect((await store.create(p, { title: 'use', items, toolId: 'my-tool' })).tool.html).toContain(
      'next',
    );
  } finally {
    await f.close();
  }
});
it.each(['cancel', 'revoke', 'changed'])(
  'blocks unintended resumption after %s',
  async (action) => {
    let sid = '',
      aid = '',
      calls = 0;
    const f = await fixture(async (o) => {
      if (o.role !== 'DEVELOPER') return;
      calls++;
      const result = (await o.onRequest({
        id: 'start',
        method: 'item/tool/call',
        params: {
          callId: 'new',
          tool: 'workbench_create_collaboration',
          arguments: {
            title: 'Review',
            items: [{ assetId: aid, version: 1, target: 'cue', suggestion: 30 }],
          },
        },
      })) as any;
      sid = JSON.parse(result.contentItems[0].text).sessionId;
    });
    try {
      const p = f.project.id,
        store = new Studio(f.store.db, f.root);
      aid = (await store.assetCreate(p, { name: 'sample', kind: 'data' })).id;
      const t = f.w.tasks.createTicket(p, {
        title: 'Check',
        description: 'review',
        executionAuthorization: 'AUTHORIZED',
      });
      await until(() => f.w.tasks.ticket(t.id).status === 'PAUSED');
      const j = f.w.snapshot(p).jobs.find((job) => job.targetId === t.id)!;
      const s = store.session(p, sid);
      if (action === 'changed') {
        const workspace = f.w.snapshot(p).workspaces.find((w) => w.id === j.workspaceId)!;
        await writeFile(join(workspace.path, 'README.md'), 'changed by another editor');
        const ready = store.edit(p, sid, {
          revision: s.revision,
          changes: [{ id: s.items[0]!.id, decision: 'accepted' }],
        });
        store.submit(p, sid, ready.revision);
        await f.w.scheduler.pump(p);
        await until(() => Boolean(f.w.tasks.job(j.id).error?.includes('协作已提交')));
        expect(f.w.tasks.job(j.id).status).toBe('PAUSED');
      } else {
        if (action === 'cancel') await f.w.scheduler.cancel(p, j.id);
        else f.w.tasks.returnToApproval(t.id);
        expect(store.session(p, sid).state).toBe('CANCELLED');
        expect(() => store.submit(p, sid, s.revision)).toThrow();
        await f.w.scheduler.pump(p);
      }
      expect(calls).toBe(1);
    } finally {
      await f.close();
    }
  },
);
it('recovers a draft after restart and continues the original job on submission', async () => {
  let sid = '',
    aid = '';
  const f = await fixture(async (o) => {
    if (o.role !== 'DEVELOPER') return;
    const response = (await o.onRequest({
      id: 'start',
      method: 'item/tool/call',
      params: {
        callId: 'new',
        tool: 'workbench_create_collaboration',
        arguments: {
          title: 'Review',
          items: [{ assetId: aid, version: 1, target: 'cue', suggestion: 30 }],
        },
      },
    })) as any;
    sid = JSON.parse(response.contentItems[0].text).sessionId;
  });
  let reopened: ReturnType<typeof openDatabase> | undefined, restarted: Workbench | undefined;
  try {
    const p = f.project.id,
      store = new Studio(f.store.db, f.root);
    aid = (
      await store.assetCreate(p, {
        name: 'sample',
        kind: 'data',
        values: [{ target: 'extra', value: 72 }],
      })
    ).id;
    const t = f.w.tasks.createTicket(p, {
      title: 'Check',
      description: 'review',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => f.w.tasks.ticket(t.id).status === 'PAUSED');
    const s = store.session(p, sid);
    const extended = store.include(p, sid, aid, ['extra'], s.revision);
    store.edit(p, sid, {
      revision: extended.revision,
      changes: [{ id: s.items[0]!.id, decision: 'pending', value: 44 }],
    });
    const path = join(f.root, 'restart.db');
    await f.store.sqlite.backup(path);
    reopened = openDatabase(path);
    restarted = new Workbench(
      reopened.db,
      f.root,
      () => {},
      () => new TestRuntime(),
    );
    await restarted.start();
    const recovered = new Studio(reopened.db, f.root),
      draft = recovered.session(p, sid);
    expect(draft.items[0]?.value).toBe(44);
    expect(draft.items[1]?.value).toBe(72);
    const ready = recovered.edit(p, sid, {
      revision: draft.revision,
      changes: draft.items.map((i) => ({ id: i.id, decision: 'adjusted' })),
    });
    recovered.submit(p, sid, ready.revision);
    await until(() => restarted!.tasks.ticket(t.id).status === 'REVIEW');
    expect(restarted.tasks.job(s.jobId!).status).toBe('COMPLETED');
  } finally {
    await restarted?.close();
    reopened?.close();
    await f.close();
  }
});
