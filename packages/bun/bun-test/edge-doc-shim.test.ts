// Runs under the REAL Bun runtime (`bun test`, the package's `test:e2e`), not vitest. Round 22, item 3 (the reviewer's t8): an edge /
// server app whose DOM shim (linkedom / domino style) assigns `globalThis.document` per render had EVERY upload refused, silently, by
// the departed-page check of the fetch transport (round 20): `@bugsee/vercel-edge` uses the shared default `fetchTransport`, which
// captured the shim document at module load and read the next render's shim as "the page has left". Only a real window realm can
// depart now: the shim present at load and the one swapped in per render are both told apart from a browser's own document.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { type MockCollector, startMockCollector } from '@bugsee/e2e-kit';

/** What this test uses of `@bugsee/vercel-edge`. */
interface EdgeModule {
  launchEdge(
    appToken: string,
    options: {
      endpoint: string;
      appVersion: string;
      appBuild: string;
      onError: (error: unknown) => void;
    },
  ): {
    logException(error: Error): Promise<{ ok: boolean }>;
    stop(): Promise<boolean>;
  };
}

let collector: MockCollector;
beforeAll(async () => {
  collector = await startMockCollector();
});
afterAll(async () => {
  await collector.close();
});

test('launchEdge with a DOM shim assigned before the SDK loads and replaced per render: the incident uploads, onError hears no refusal', async () => {
  const scope = globalThis as { document?: unknown };
  scope.document = { shim: 1 }; // the first render ran before the SDK module was loaded
  try {
    // Loaded by a non-literal specifier: its sources are typechecked against the DOM / edge lib in their own package, never against
    // this tsconfig's Bun-only types (which would follow the import into browser-utils).
    const edge = '@bugsee/vercel-edge';
    const { launchEdge } = (await import(edge)) as EdgeModule;
    const errors: unknown[] = [];
    const client = launchEdge('e2e-app-token', {
      endpoint: collector.url,
      appVersion: '1',
      appBuild: '1',
      onError: (error: unknown) => errors.push(error),
    });
    scope.document = { shim: 2 }; // the next render
    const result = await client.logException(new Error('edge doc shim'));
    expect(result.ok).toBe(true);
    expect(collector.issues).toHaveLength(1);
    expect(collector.uploads).toHaveLength(1);
    expect(collector.violations).toEqual([]);
    expect(
      errors.filter((error) => String((error as Error)?.message).includes('has left')),
    ).toEqual([]);
    await client.stop();
  } finally {
    delete scope.document;
  }
});
