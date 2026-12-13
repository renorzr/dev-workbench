import { describe, it, expect } from 'vitest';
import { createApp } from '../apps/server/src/app.js';
import { projects } from '@workbench/database';
import { stamp } from '@workbench/core';
describe('M0 foundation', () => {
  it('persists SQLite data through Drizzle and serves health', async () => {
    const { app, store } = await createApp({ databasePath: ':memory:' });
    try {
      store.db
        .insert(projects)
        .values({
          id: 'p1',
          name: 'Test',
          repositoryPath: '/tmp/test',
          repositoryKey: '/tmp/test/.git',
          defaultBranch: 'main',
          ...stamp(),
        })
        .run();
      expect(store.db.select().from(projects).get()?.name).toBe('Test');
      const res = await app.inject('/api/health');
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe('ok');
      const invalid = await app.inject({ url: '/api/health', headers: { host: 'evil.example' } });
      expect(invalid.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
  it('accepts a WebSocket and broadcasts business events', async () => {
    const { app, broadcast } = await createApp({ databasePath: ':memory:' });
    await app.ready();
    const socket = await app.injectWS('/ws', { headers: { host: 'localhost' } });
    try {
      const received = new Promise<string>((resolve) =>
        socket.once('message', (data) => resolve(String(data))),
      );
      broadcast({ type: 'ticket.created', projectId: 'p1' });
      expect(JSON.parse(await received).type).toBe('ticket.created');
    } finally {
      socket.close();
      await app.close();
    }
  });
});
