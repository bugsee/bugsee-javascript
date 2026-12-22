import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Runs the Nuxt 4 suite's e2e files (re-imported by `test/*.e2e.ts`) against THIS package's fixture app: Nuxt 5 on Nitro v3.
// Not part of `pnpm test` — run via `pnpm --filter @bugsee/nuxt5-e2e test:e2e`.
const appDir = dirname(fileURLToPath(import.meta.url));
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.e2e.ts'],
    env: {
      BUGSEE_E2E_APP_DIR: appDir,
      BUGSEE_E2E_PORT: '3740',
      // Nitro 3 has no `vercel-edge` preset: the edge build is a Cloudflare worker.
      BUGSEE_E2E_EDGE_PRESET: 'cloudflare_module',
      BUGSEE_E2E_EDGE_DIR: '.output/server',
      BUGSEE_E2E_EDGE_CLEAN: '.output',
    },
    testTimeout: 120_000,
    hookTimeout: 180_000,
    // Every file runs `nuxi build` in the same app dir — run files SERIALLY so the builds don't race.
    fileParallelism: false,
  },
});
