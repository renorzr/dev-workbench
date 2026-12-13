import { defineConfig } from 'tsup';
export default defineConfig({
  entry: ['apps/server/src/index.ts', 'apps/server/src/static-host.ts'],
  outDir: 'dist/server',
  format: ['esm'],
  target: 'node22',
  noExternal: [/@workbench\//],
  clean: true,
  sourcemap: true,
});
