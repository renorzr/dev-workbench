import { it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../apps/server/src/app.js';
import { repo, TestRuntime, until } from './helpers.js';
it('M1-M3 API validates ownership, persists conversations, and lets Monitor generate a plan', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-api-'));
  const repositoryPath = await repo(dir);
  const { app } = await createApp({
    databasePath: ':memory:',
    runtimeFactory: () => new TestRuntime(),
  });
  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'API Project', repositoryPath },
    });
    expect(created.statusCode).toBe(200);
    const p = created.json();
    const snapshot = (await app.inject(`/api/projects/${p.id}/snapshot`)).json();
    expect(snapshot.agents).toHaveLength(3);
    const message = await app.inject({
      method: 'POST',
      url: `/api/conversations/${snapshot.conversations[0].id}/messages`,
      payload: { content: 'hello' },
    });
    expect(message.statusCode).toBe(200);
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${p.id}/tickets`,
      payload: { title: 'Ticket', description: 'Implement' },
    });
    expect(res.statusCode).toBe(200);
    const ticket = res.json();
    await until(
      async () =>
        (await app.inject(`/api/tickets/${ticket.id}`)).json().status === 'AWAITING_APPROVAL',
    );
    const invalid = await app.inject({
      method: 'POST',
      url: `/api/projects/${p.id}/tickets`,
      payload: { title: '' },
    });
    expect(invalid.statusCode).toBe(400);
    const wrong = await app.inject({
      method: 'POST',
      url: `/api/projects/${p.id}/tickets`,
      payload: { title: 'wrong', description: 'wrong', conversationId: 'does-not-exist' },
    });
    expect(wrong.statusCode).toBe(404);
    const discussion = (
      await app.inject(`/api/conversations/${snapshot.conversations[0].id}/messages`)
    ).json();
    expect(discussion).toHaveLength(2);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
it('remote access needs a token and same-origin JSON; credentials stay in an HttpOnly cookie', async () => {
  const origin = 'https://test.awsdev.renorzr.top';
  const { app } = await createApp({
    databasePath: ':memory:',
    allowedOrigin: origin,
    accessToken: 'test-access',
  });
  try {
    const denied = await app.inject({
      url: '/api/projects',
      headers: { host: 'test.awsdev.renorzr.top' },
    });
    expect(denied.statusCode).toBe(401);
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth',
      headers: { host: 'test.awsdev.renorzr.top', origin },
      payload: { token: 'test-access' },
    });
    expect(login.statusCode).toBe(200);
    expect(login.headers['set-cookie']).toContain('HttpOnly');
    const headers = { host: 'test.awsdev.renorzr.top', cookie: 'wb_session=test-access' };
    expect((await app.inject({ url: '/api/projects', headers })).statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/auth',
          headers: { ...headers, origin: 'https://evil.example' },
          payload: { token: 'test-access' },
        })
      ).statusCode,
    ).toBe(403);
  } finally {
    await app.close();
  }
});
