import { readdirSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { longestFirst, shardOf } from './test/e2e-shards.ts';

// In CI each instrumentation job names its shard (test/e2e-shards.ts). Without one, everything runs, one file after another.
const shard = shardOf(
  process.env.E2E_SHARD,
  (readdirSync(new URL('./test/', import.meta.url), { recursive: true }) as string[])
    .filter((f) => f.endsWith('.e2e.ts'))
    .map((f) => `test/${f}`),
);

// The cross-runtime e2e harness. Unlike the unit packages this is NOT a coverage-gated suite: it spawns
// real node/bun processes and asserts their uploaded bundles, so it is intentionally excluded from
// the default `pnpm test` (the root config globs *.test.ts; these are *.e2e.ts) and run on demand via
// `pnpm test:e2e`. Generous timeouts cover process spin-up + the deliberate hang/profile windows; the
// per-runtime suites spawn their processes sequentially (one beforeAll at a time), and a shard that holds one runs its
// files one after another, so the spawned runtimes never contend for CPU (which would skew the hang watchdog).
class LongestFirst extends BaseSequencer {
  override async sort(specs: TestSpecification[]): Promise<TestSpecification[]> {
    return longestFirst(specs);
  }
}

export default defineConfig({
  test: {
    environment: 'node',
    include: shard?.files ?? ['test/**/*.e2e.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: (shard?.workers ?? 1) > 1,
    ...(shard ? { maxWorkers: shard.workers, sequence: { sequencer: LongestFirst } } : {}),
  },
});
