import { createApp } from './app.js';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { acquireInstance } from './infrastructure/instance.js';
if (existsSync('.env')) process.loadEnvFile('.env');
const release = await acquireInstance(resolve('data/backend.lock'));
try {
  const { app } = await createApp({
    allowedOrigin: process.env.WORKBENCH_ORIGIN,
    accessToken: process.env.WORKBENCH_TOKEN,
    logger: true,
  });
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => {
      if (stopping) return;
      stopping = true;
      void app.close().finally(async () => {
        await release();
        process.exit(0);
      });
    });
  try {
    await app.listen({ host: '127.0.0.1', port: Number(process.env.PORT ?? 4310) });
  } catch (error) {
    await app.close();
    throw error;
  }
} catch (error) {
  await release();
  throw error;
}
