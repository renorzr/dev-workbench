import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import staticFiles from '@fastify/static';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ZodError } from 'zod';
import { openDatabase } from '@workbench/database';
import { DomainError } from '@workbench/core';
import type { WebSocket } from 'ws';
import { Workbench } from './workbench.js';
import { registerRoutes } from './routes.js';
import type { RuntimeFactory } from './modules/runtimes.js';

export interface AppOptions {
  databasePath?: string;
  root?: string;
  webRoot?: string;
  allowedOrigin?: string;
  accessToken?: string;
  logger?: boolean;
  runtimeFactory?: RuntimeFactory;
  scheduling?: boolean;
}
export async function createApp(options: AppOptions = {}) {
  const root = options.root ?? process.cwd();
  const store = openDatabase(
    options.databasePath ?? resolve(root, 'data/workbench.db'),
    resolve(root, 'packages/database/migrations'),
  );
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 1024 * 1024 });
  const clients = new Set<WebSocket>();
  await app.register(websocket);
  app.setErrorHandler((err, request, reply) => {
    const error = err as Error & { code?: string; statusCode?: number };
    const status = err instanceof ZodError ? 400 : (error.statusCode ?? 500);
    if (status >= 500) request.log.error(err);
    reply
      .status(status)
      .send({
        error: {
          code: err instanceof ZodError ? 'VALIDATION_ERROR' : (error.code ?? 'INTERNAL_ERROR'),
          message:
            err instanceof ZodError
              ? err.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ')
              : error.message,
          requestId: request.id,
        },
      });
  });
  app.addHook('onRequest', async (request, reply) => {
    const hostname = request.hostname;
    const local = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname);
    const allowedHost = options.allowedOrigin ? new URL(options.allowedOrigin).hostname : null;
    if (!local && hostname !== allowedHost)
      throw new DomainError('INVALID_HOST', '不允许的 Host', 403);
    const origin = request.headers.origin;
    const localOrigins = [
      `http://127.0.0.1:${request.port}`,
      `http://localhost:${request.port}`,
      ...(process.env.NODE_ENV !== 'production'
        ? ['http://127.0.0.1:5174', 'http://localhost:5174']
        : []),
    ];
    if (origin && origin !== options.allowedOrigin && !localOrigins.includes(origin))
      throw new DomainError('INVALID_ORIGIN', '不允许的 Origin', 403);
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
      !request.headers['content-type']?.startsWith('application/json')
    )
      throw new DomainError('JSON_REQUIRED', '请使用 application/json', 415);
    if (
      !local &&
      (request.url.startsWith('/api/') || request.url.startsWith('/ws')) &&
      !request.url.startsWith('/api/auth')
    ) {
      const cookies = request.headers.cookie?.split(';').map((x) => x.trim()) ?? [];
      const token = cookies.find((x) => x.startsWith('wb_session='))?.slice(11);
      if (!options.accessToken || token !== options.accessToken)
        return reply
          .status(401)
          .send({ error: { code: 'AUTH_REQUIRED', message: '请输入本机访问令牌' } });
    }
  });
  app.post('/api/auth', async (request, reply) => {
    const token = (request.body as { token?: string })?.token;
    if (!options.accessToken || token !== options.accessToken)
      throw new DomainError('AUTH_FAILED', '访问令牌错误', 401);
    reply.header(
      'set-cookie',
      `wb_session=${options.accessToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800${options.allowedOrigin?.startsWith('https:') ? '; Secure' : ''}`,
    );
    return { ok: true };
  });
  app.get('/api/health', async () => ({
    status: 'ok',
    database: store.sqlite.prepare('select 1 as ok').get(),
    version: '0.1.0',
  }));
  app.get('/ws', { websocket: true }, (socket) => {
    clients.add(socket);
    socket.send(JSON.stringify({ type: 'connected' }));
    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => clients.delete(socket));
  });
  const broadcast = (event: unknown) => {
    const data = JSON.stringify(event);
    for (const client of clients) if (client.readyState === 1) client.send(data);
  };
  const workbench = new Workbench(store.db, root, broadcast, options.runtimeFactory);
  registerRoutes(app, workbench);
  if (options.scheduling !== false) await workbench.start();
  app.addHook('onClose', async () => {
    for (const client of clients) client.close();
    await workbench.close();
    store.close();
  });
  const webRoot = options.webRoot ? resolve(options.webRoot) : resolve(root, 'apps/web/dist');
  if (existsSync(webRoot)) {
    await app.register(staticFiles, { root: webRoot });
    app.setNotFoundHandler((request, reply) =>
      request.url.startsWith('/api/')
        ? reply.status(404).send({ error: { code: 'NOT_FOUND', message: '接口不存在' } })
        : reply.sendFile('index.html'),
    );
  }
  return { app, store, broadcast, workbench };
}
