// Round 23: an application that handles a process event with `process.once`, registered BEFORE launch(), in REAL node and bun
// processes. The SDK decided "does the host handle this?" inside its own listener, after the host's once listener had already run and
// removed itself: it re-raised a SIGTERM the host was shutting down gracefully on, and exited 1 on an exception or a rejection the host
// had handled. Each case runs with and without a host handler: with one, the process lives on as it does uninstrumented; without one,
// node's own outcome (the SDK's exit 1, a re-raised SIGTERM) is kept.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseBundles } from './bundle';
import { type MockCollector, startMockCollector } from './collector';
import {
  type ProcessResult,
  type RuntimeTarget,
  runScenarioProcess,
  runtimeTargets,
} from './runtimes';

/** The signal that ended the child: bun reports it as the signal, the tsx launcher of the node target as the shell code 128 + signo. */
const endedBy = (result: ProcessResult): string | undefined => {
  if (result.signal) return result.signal;
  return Object.entries(constants.signals).find(
    ([, signo]) => result.exitCode === 128 + signo,
  )?.[0];
};

const run = (target: RuntimeTarget, url: string, what: string, host: boolean) =>
  runScenarioProcess(
    target,
    url,
    'once-handlers',
    { BUGSEE_E2E_ONCE: what, ...(host ? {} : { BUGSEE_E2E_ONCE_HOST: 'none' }) },
    20_000,
  );

describe.each(
  runtimeTargets().filter((t): t is RuntimeTarget & { bin: string } => t.bin !== undefined),
)('a host handler added with process.once before launch — $name', (target) => {
  let collector: MockCollector;
  beforeAll(async () => {
    collector = await startMockCollector();
  });
  afterAll(async () => {
    await collector.close();
  });

  it('SIGTERM: the host graceful shutdown completes (no re-raise mid-shutdown)', async () => {
    const result = await run(target, collector.url, 'sigterm', true);
    expect(result.stdout, result.stderr).toContain('e2e once graceful done');
    expect(result.exitCode).toBe(0);
  }, 30_000);

  it.each([
    'uncaught',
    'rejection',
  ])('%s: the host handled it, the process lives on', async (what) => {
    const result = await run(target, collector.url, what, true);
    expect(result.stdout, result.stderr).toContain('e2e once handled');
    expect(result.stdout, result.stderr).toContain('e2e once survived');
    expect(result.exitCode).toBe(0);
  }, 30_000);

  it('control, no host handler: SIGTERM still ends the process, by the signal (143)', async () => {
    const result = await run(target, collector.url, 'sigterm', false);
    expect(result.stdout, result.stderr).toContain('e2e once armed');
    expect(result.stdout).not.toContain('e2e once survived');
    expect(result.timedOut).toBe(false);
    expect(endedBy(result), result.stderr).toBe('SIGTERM');
  }, 30_000);

  it.each(['uncaught', 'rejection'])('control, no host handler: %s still exits 1', async (what) => {
    const result = await run(target, collector.url, what, false);
    expect(result.stdout).not.toContain('e2e once survived');
    expect(result.exitCode, result.stderr).toBe(1);
  }, 30_000);
});

// Round 24: the host handles the first signal with process.once and shuts down slowly; the second signal must end the process as it
// does uninstrumented (143 / 130 / 129). The SDK's sentinel stayed as the only listener and swallowed it: "graceful done", exit 0.
// The host's once handler is added BEFORE or AFTER launch (`BUGSEE_E2E_ONCE_WHEN`).
describe.each(
  runtimeTargets().filter((t): t is RuntimeTarget & { bin: string } => t.bin !== undefined),
)('a second signal while a host once handler shuts down slowly — $name', (target) => {
  let collector: MockCollector;
  beforeAll(async () => {
    collector = await startMockCollector();
  });
  afterAll(async () => {
    await collector.close();
  });

  it.each([
    ['SIGTERM', 'before'],
    ['SIGINT', 'before'],
    ['SIGHUP', 'before'],
    ['SIGTERM', 'after'],
    ['SIGINT', 'after'],
  ] as const)(
    '%s twice, host once handler added %s launch: the second signal ends the process',
    async (signal, when) => {
      const result = await runScenarioProcess(
        target,
        collector.url,
        'once-handlers',
        { BUGSEE_E2E_ONCE: `double-${signal}`, BUGSEE_E2E_ONCE_WHEN: when },
        20_000,
      );
      expect(result.stdout, result.stderr).toContain('e2e once graceful started');
      expect(result.stdout, result.stderr).toContain('e2e once listeners 0');
      expect(result.stdout).not.toContain('e2e once graceful done');
      expect(result.timedOut).toBe(false);
      expect(endedBy(result), result.stderr).toBe(signal);
    },
    30_000,
  );
});

/** A front for `upstream` that answers 503 to its first `failures` requests and forwards the rest; it counts every request. */
async function startFlakyFront(upstream: string, failures: number) {
  let left = failures;
  let hits = 0;
  const target = new URL(upstream);
  const server = createServer((req, res) => {
    hits += 1;
    if (left > 0) {
      left -= 1;
      req.resume();
      res.writeHead(503).end('busy');
      return;
    }
    const forward = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    forward.on('error', () => res.writeHead(502).end());
    req.pipe(forward);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits: () => hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const exitedAfter = (seed: ProcessResult): number => {
  const after = /e2e retrying exited after (\d+) ms/.exec(seed.stdout);
  expect(after, seed.stdout).not.toBeNull();
  return Number(after?.[1]);
};

// Round 24 (item 7): the host handled an uncaught exception (a `process.once` added after launch) and had nothing left to do, but the
// SDK's crash report could not reach its endpoint, and the upload's retry back-offs held the process alive ~70 s (node never exited
// within 60 s, bun was alive at 43 s); uninstrumented it exits at once. With the durable queue the process now exits on its own, and
// nothing is lost: the report is staged, and the next launch on the same data folder delivers it.
//
// Round 25 (item 1): WITHOUT a durable queue (capturedDataStore 'memory', recover:false) round 24 LOST that report: the first attempt
// failed (one 503), the process ended in ~50 ms, 0 uploads, where before it was delivered after the first back-off (~10 s). Its
// back-off now holds the process until it is delivered. The same for exitOnUncaught:false with no host handler (no flush, no exit).
// The endpoint answers 503 to the first request, so every seed's attempts are observable.
describe.each(
  runtimeTargets().filter((t): t is RuntimeTarget & { bin: string } => t.bin !== undefined),
)('a report still retrying when the host has nothing left to do — $name', (target) => {
  const cases = {
    disk: { BUGSEE_E2E_STORE: 'disk' },
    memory: { BUGSEE_E2E_STORE: 'memory' },
    norecover: { BUGSEE_E2E_STORE: 'norecover' },
    exitOnUncaughtFalse: { BUGSEE_E2E_STORE: 'memory', BUGSEE_E2E_HOST: 'none' },
  } as const;
  type Name = keyof typeof cases;
  type Outcome = {
    seed: ProcessResult;
    seedHits: number;
    seedDelivered: number;
    recover?: ProcessResult;
    delivered: number;
    /** `type` + `source.mechanism` of the delivered report(s) of the seed's own exception. */
    filed: string[];
  };
  const outcomes = {} as Record<Name, Outcome>;
  const cleanups: Array<() => Promise<void>> = [];
  beforeAll(async () => {
    await Promise.all(
      (Object.keys(cases) as Name[]).map(async (name) => {
        const collector = await startMockCollector();
        const front = await startFlakyFront(collector.url, 1);
        const dataDir = mkdtempSync(join(tmpdir(), 'bugsee-retrying-'));
        cleanups.push(async () => {
          await front.close();
          await collector.close();
          rmSync(dataDir, { recursive: true, force: true });
        });
        const ours = () =>
          parseBundles(collector).filter((b) =>
            JSON.stringify(b.request).includes('e2e retrying report'),
          ).length;
        const seed = await runScenarioProcess(
          target,
          front.url,
          'disk-recovery',
          { BUGSEE_E2E_DATADIR: dataDir, BUGSEE_E2E_PHASE: 'seed-retrying', ...cases[name] },
          45_000,
        );
        const seedHits = front.hits();
        const seedDelivered = ours();
        const recover =
          name === 'disk'
            ? await runScenarioProcess(target, front.url, 'disk-recovery', {
                BUGSEE_E2E_DATADIR: dataDir,
                BUGSEE_E2E_PHASE: 'recover',
              })
            : undefined;
        outcomes[name] = {
          seed,
          seedHits,
          seedDelivered,
          ...(recover !== undefined ? { recover } : {}),
          delivered: ours(),
          filed: parseBundles(collector)
            .filter((b) => JSON.stringify(b.request).includes('e2e retrying report'))
            .map((b) => {
              const r = b.request as { type?: string; source?: { mechanism?: string } };
              return `${r.type}/${r.source?.mechanism}`;
            }),
        };
      }),
    );
  }, 120_000);
  afterAll(async () => {
    await Promise.all(cleanups.map((cleanup) => cleanup()));
  });

  it('disk (durable queue): the seed exits on its own, promptly, with 0, after ONE failed attempt and nothing delivered', () => {
    const { seed, seedHits, seedDelivered } = outcomes.disk;
    expect(seed.timedOut, `the process never exited:\n${seed.stdout}\n${seed.stderr}`).toBe(false);
    expect(seed.stdout).toContain('e2e retrying handled e2e retrying report');
    expect(seed.exitCode, seed.stderr).toBe(0);
    expect(exitedAfter(seed)).toBeLessThan(5_000); // a back-off is ~10 s, three of them ~70 s
    expect(seedHits).toBe(1); // it really tried (the 503), and left before the retry
    expect(seedDelivered).toBe(0);
  });

  // #679: "crash" means the process died. Here the host handled the exception (or exitOnUncaught:false), so the process survived.
  it.each([
    'memory',
    'norecover',
    'exitOnUncaughtFalse',
  ] as const)('%s: the process survived the uncaught exception, so it is filed as an unhandled error, not a crash', (name) => {
    expect(outcomes[name].filed).toEqual(['error/uncaught']);
  });

  it('disk: the next launch delivers the report, once', () => {
    const { recover, delivered } = outcomes.disk;
    expect(recover?.exitCode, recover?.stderr).toBe(0);
    expect(delivered).toBe(1);
  });

  it.each([
    'memory',
    'norecover',
    'exitOnUncaughtFalse',
  ] as const)('%s (no durable queue): the process lives through the back-off and delivers the report, once, then exits 0 on its own', (name) => {
    const { seed, seedHits, seedDelivered, delivered } = outcomes[name];
    expect(seed.timedOut, `the process never exited:\n${seed.stdout}\n${seed.stderr}`).toBe(false);
    expect(seed.exitCode, seed.stderr).toBe(0);
    if (name !== 'exitOnUncaughtFalse') {
      expect(seed.stdout).toContain('e2e retrying handled e2e retrying report');
    }
    const after = exitedAfter(seed);
    expect(after).toBeGreaterThan(5_000); // it waited for the retry (round 24: ~50 ms, nothing delivered)
    expect(after).toBeLessThan(30_000); // …and only for that one: delivered, it lets go
    expect(seedHits).toBeGreaterThan(1);
    expect(seedDelivered).toBe(1);
    expect(delivered).toBe(1);
  });
});
