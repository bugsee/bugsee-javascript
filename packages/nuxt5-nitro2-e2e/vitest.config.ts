import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Runs the Nuxt 4 suite's e2e files (re-imported by `test/*.e2e.ts`) against THIS package's fixture app: Nuxt 5 on Nitro v2 (nitropack).
// Not part of `pnpm test` — run via `pnpm --filter @bugsee/nuxt5-nitro2-e2e test:e2e`.
const appDir = dirname(fileURLToPath(import.meta.url));
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.e2e.ts'],
    // Nitro 2 still has the `vercel_edge` preset the shared edge test builds by default.
    env: { BUGSEE_E2E_APP_DIR: appDir, BUGSEE_E2E_PORT: '3741' },
    testTimeout: 120_000,
    hookTimeout: 180_000,
    // Every file runs `nuxi build` in the same app dir — run files SERIALLY so the builds don't race.
    fileParallelism: false,
  },
});
