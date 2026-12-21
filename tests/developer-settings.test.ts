import { it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resourceCleanupClaims } from '@workbench/database';
import { createApp } from '../apps/server/src/app.js';
import { repo } from './helpers.js';

it('saves developer settings during cleanup without releasing its claim or changing active writers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wb-developer-settings-'));
  const {
    app,
    workbench: w,
    store,
  } = await createApp({ databasePath: ':memory:', scheduling: false });
  try {
    const p = await w.projects.create({ name: 'settings', repositoryPath: await repo(root) });
    const patch = (payload: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: '/api/projects/' + p.id, payload });
    const docker = {
      developerMode: 'DOCKER',
      developerImage: 'dev-workbench/developer:1',
      parallelTickets: 3,
    };
    w.tasks.onQueued = undefined;
    w.tasks.createAction(p.id, { description: 'maintenance' });
    store.db.insert(resourceCleanupClaims).values({ projectId: p.id, startedAt: Date.now() }).run();
    const saved = await patch(docker);
    expect(saved.statusCode).toBe(200);
    expect(w.projects.get(p.id)).toMatchObject(docker);
    expect(w.cleanup.busy(p.id)).toBe(true);
    expect(w.scheduler.claim(p.id)).toBeNull();
    expect((await patch({ autoCleanupEnabled: false })).statusCode).toBe(409);
    expect((await patch({ reviewBatchSize: 0 })).statusCode).toBe(409);
    store.db.delete(resourceCleanupClaims).run();
    expect(w.scheduler.claim(p.id)).not.toBeNull();
    expect((await patch(docker)).statusCode).toBe(200);
    for (const change of [
      { developerMode: 'NATIVE' },
      { developerImage: 'other' },
      { parallelTickets: 1 },
    ]) {
      const blocked = await patch(change);
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error.code).toBe('PROJECT_BUSY');
    }
    expect(w.projects.get(p.id)).toMatchObject(docker);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
