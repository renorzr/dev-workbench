import { resolve } from 'node:path';
import { createStaticHost } from './infrastructure/static-host.js';

const [directory, portText, host = '127.0.0.1'] = process.argv.slice(2);
const port = Number(portText);
if (!directory || !Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error('Usage: static-host <publication-current-path> <port> [bind-address]');
const root = resolve(directory);
const server = createStaticHost(() => root);
server.listen(port, host, () =>
  console.log(`Static publication host listening on ${host}:${port}`),
);
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => server.close(() => process.exit(0)));
