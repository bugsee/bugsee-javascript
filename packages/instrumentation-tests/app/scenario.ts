// The instrumentation battery the app runs under each real runtime. One scenario module, three runtime
// entries (entry-node/bun) inject their own runtime's launch(). Everything here is plain portable
// JS the SDK's public surface drives — no fakes, no injected seams: a real process, real timers, a real
// outgoing fetch, real console output, the real V8 CPU profiler, and the real worker-thread hang
// watchdog. The only "mock" is the upload destination (the collector), exactly as a customer's backend
// would be the destination in production.
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import process from 'node:process';
import type { Bugsee, BugseeLaunchOptions } from '@bugsee/node';
import { fireBeforeCases } from './before-fail-open';

// The id this file is stamped with (the `//# debugId=` comment at its end: a runtime that maps stacks, tsx's `--enable-source-maps`,
// only joins a registration whose file still carries it).
const E2E_SCENARIO_DEBUG_ID = '5f3c1c2e-7a4b-4c1e-9d2a-0b6e8f4a1c77';

// What the build plugin's injected stub does for a stamped bundle: register this module's debug id under the stack whose TOP frame
// is this very file. The report's crash frames, and (#621) the CPU profile's `debugIds`, join to a source map through it.
const registry = globalThis as unknown as { _bugseeDebugIds?: Record<string, string> };
registry._bugseeDebugIds = registry._bugseeDebugIds ?? {};
registry._bugseeDebugIds[new Error().stack ?? ''] = E2E_SCENARIO_DEBUG_ID;

export type LaunchFn = (token: string, options?: BugseeLaunchOptions) => Bugsee | Promise<Bugsee>;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Busy-block the main thread for ~ms so the event-loop watchdog observes a real hang. Named distinctively
 * (`e2eHangSpin`) and given real arithmetic self-work so the V8 CPU profiler samples THIS frame during the
 * stall — the e2e then asserts the AppHang bundle's profile contains it (the native-free "where is the main
 * thread stuck" stack). `acc` is kept observably live so the spin work is not optimized away.
 */
function e2eHangSpin(ms: number): void {
  const end = Date.now() + ms;
  let acc = 0;
  while (Date.now() < end) {
    acc += Math.sqrt(acc + 1);
  }
  if (acc < 0) {
    throw new Error('unreachable'); // keeps `acc` live (never thrown — acc is always >= 0)
  }
}

/**
 * ~ms of named CPU work in the stamped scenario module, run before the programmatic report so the profile attached to it holds
 * a sampled frame of THIS file (the e2e joins its `debugIds` entry to that frame's url). Without it the segment could hold only
 * SDK frames.
 */
function e2eStampedWork(ms: number): number {
  const end = Date.now() + ms;
  let acc = 0;
  while (Date.now() < end) {
    acc += Math.sqrt(acc + 1);
  }
  return acc;
}

const noteOnError = (e: unknown): void => {
  // Surface SDK internal errors in the e2e process output (console is the standalone app's only sink).
  console.error('[bugsee onError]', e);
};

/**
 * Non-fatal battery: console logs, a captured outgoing request, a thrown-and-logged exception (an error
 * report bundle), a rolling CPU profile, and a deliberate event-loop hang (an AppHang report). Exits 0.
 */
async function runMainScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    appBuild: '42',
    profiling: true,
    profilingSamplingIntervalMicros: 1000,
    detectHangs: true,
    hangFairMs: 100,
    hangMediumMs: 5000,
    hangSevereMs: 10_000,
    recover: false, // in-memory store; no durable queue needed for the live path
    onError: noteOnError,
  });

  // Console → logs.json (the app deliberately logs so the console interceptor captures it).
  console.log('e2e log line: hello from the instrumented app');
  console.error('e2e error log line: something noteworthy');

  // A real outgoing request the network interceptor captures (not internal-tagged → recorded).
  const res = await fetch(`${collectorUrl}/echo?probe=instrumentation`);
  await res.text();

  e2eStampedWork(60); // under the 100 ms hang threshold: not a hang itself

  // A logged exception → an error report bundle (drains the capture window: logs + network).
  await client.logException(new Error('e2e instrumented failure'));

  // An explicit upload carrying application attachments (one text, one binary, one with a traversal file name).
  await client.upload({
    summary: 'e2e attachment upload',
    attachments: [
      { name: 'state.json', data: '{"cart":3}', mimeType: 'application/json' },
      { name: 'blob', data: new Uint8Array([0, 1, 2, 255]), fileName: '../../etc/blob.bin' },
    ],
  });

  // A deliberate main-thread hang past the fair threshold → the worker watchdog fires an AppHang report.
  // The CPU profiler keeps sampling through the stall, so `e2eHangSpin` lands in the profile attached to it.
  //
  // Waiting for the report to ENTER the pipeline, not for a fixed delay. `flush()` awaits reports that
  // have already been submitted, so the race is entirely about whether the watchdog has fired by the time
  // flush is called. A fixed `sleep(700)` lost that race on a contended CI runner: flush found nothing
  // pending, `stop()` tore down the inspector session, and the hang report then assembled with no
  // profiler to snapshot — the bundle still uploaded, so "an AppHang report was delivered" passed while
  // "the AppHang bundle carries a CPU profile" failed. That is the intermittent CI failure this replaces.
  //
  // `before` runs at report entry, ahead of assembly and therefore ahead of the profile snapshot, and it
  // returns the request unchanged so nothing about the bundle differs.
  let hangEntered: () => void = () => {};
  const hangSubmitted = new Promise<void>((resolve) => {
    hangEntered = resolve;
  });
  client.setReportHandler({
    before: (request) => {
      if (request.source.mechanism === 'hang') {
        hangEntered();
      }
      return request;
    },
  });

  e2eHangSpin(400);
  // A ceiling, not a wait: the happy path resolves as soon as the watchdog fires. If it never does, the
  // assertions downstream report that clearly rather than this hanging the scenario.
  await Promise.race([hangSubmitted, sleep(15_000)]);

  // Generous flush/stop budgets: the AppHang report's assembly snapshots the real CPU profiler and the
  // upload pipeline's first retry backoff is ~5s — under CPU-contended CI a tighter budget could time out
  // before the (already-submitted) hang bundle is delivered. The budgets are ceilings, not waits, so the
  // happy path is unaffected.
  await client.flush(20_000);
  await client.stop(20_000);
}

/**
 * Crash battery: arm the SDK, then throw asynchronously so it surfaces as a real `uncaughtException`.
 * The SDK's crash handler flushes the crash report then `process.exit(1)` — so this run exits non-zero
 * by design, and the collector must have captured the crash bundle before exit.
 */
/**
 * The values this scenario expects to see come back on the crash frame, and the one that must NOT.
 * Exported so the e2e asserts against the same constants the app used rather than a second copy.
 */
export const LOCALS_ORDER_ID = 4242;
export const LOCALS_SECRET = 'sk-live-e2e-MUST-NOT-SHIP';

/**
 * Throws with real locals LIVE at the throw site, so V8's local scope for frame 0 actually contains
 * them. The condition keeps all three referenced right up to the `throw` — a value the optimizer can
 * prove dead may not appear in the scope at all, which would make this scenario silently vacuous.
 */
function e2eLocalsThrow(): void {
  const orderId = LOCALS_ORDER_ID;
  const apiKey = LOCALS_SECRET;
  const customer = { plan: 'pro' };
  if (orderId > 0 && apiKey.length > 0 && customer.plan === 'pro') {
    throw new Error('e2e locals crash');
  }
}

/**
 * Local variables + source context, end to end through a REAL crash: a real `node:inspector` session,
 * a real V8 `Debugger.paused`, a real uncaught exception, a real bundle upload.
 *
 * This is the one thing the unit suites cannot do. They inject a fake inspector session and drive the
 * pause by hand, so nothing there proves V8 actually pauses where we think, that the thrown object can
 * be stamped and matched back, or that any of it survives assembly and upload.
 */
async function runLocalsScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    exitOnUncaught: true,
    shutdownTimeoutMs: 5000,
    captureLocalVariables: true,
    captureSourceContext: true,
    onError: noteOnError,
  });

  console.log('e2e locals scenario armed'); // marks the run in the e2e output
  // Async, so this is an uncaughtException rather than a module-eval error — and `pauseOnExceptions` is
  // 'uncaught' by default, so only a genuinely uncaught throw exercises the capture.
  setTimeout(e2eLocalsThrow, 20);

  await sleep(10_000); // stay alive until the SDK flushes the crash bundle and exits
}

async function runCrashScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    exitOnUncaught: true,
    shutdownTimeoutMs: 5000,
    onError: noteOnError,
  });

  console.log('e2e crash scenario armed'); // marks the run in the e2e output
  // Async throw → uncaughtException (a synchronous top-level throw would be a module-eval error instead).
  setTimeout(() => {
    throw new Error('e2e uncaught crash');
  }, 20);

  // Stay alive until the crash fires, the SDK flushes the crash bundle, and it calls process.exit(1).
  await sleep(10_000);
}

/**
 * Incoming-server battery: launch with the default-on `instrumentIncomingRequests`, stand up a REAL
 * `node:http` server (works on node/bun via their node:http compat — the slice-4 spikes proved the
 * emit patch fires on all three), hit it once with a real request, and report FROM the handler. The proof:
 * the node:http emit patch opens a per-request context for the in-flight request, so (a) the handler's log
 * line and (b) the handler-raised error report both carry the SAME request `context_id`. (The `http.server`
 * APM transaction needs the performance extension, which the umbrella wires and this bare-@bugsee/node
 * harness does not — that path is covered by the unit + per-adapter integration suites.) Exits 0.
 */
async function runServerScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    onError: noteOnError,
    // instrumentIncomingRequests defaults to TRUE — the server below is auto-instrumented, no flag passed.
  });

  const http = await import('node:http');
  const server = http.createServer((req, res) => {
    // Emitted INSIDE the handler → it runs in the request's run-scoped context, so this line is stamped
    // with the request's context_id (the end-to-end proof the emit patch opened the context).
    client.log(`handling ${req.method} ${req.url}`);
    // A report raised from the handler → an error bundle that merges the active context (same context_id).
    void client.logException(new Error('e2e server handler failure'));
    res.statusCode = 200;
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  // A real incoming request the default-on emit patch brackets with a per-request context.
  const res = await fetch(`http://127.0.0.1:${port}/orders/42`);
  await res.text();

  await new Promise<void>((resolve) => server.close(() => resolve()));
  await client.flush(20_000);
  await client.stop(20_000);
}

/** Whether a bundle is on disk within `timeoutMs`; the store renames it into place, so a name seen is a whole file. */
async function bundleStaged(dataDir: string, timeoutMs: number): Promise<boolean> {
  const staged = (sub: string): boolean => {
    try {
      return readdirSync(join(dataDir, sub, 'pending')).some((f) => f.endsWith('.bundle'));
    } catch {
      return false; // no pending/ yet
    }
  };
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; ) {
    if (readdirSync(dataDir).some(staged)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/**
 * Multi-instance recovery battery (phases over a SHARED dataDir, one process each):
 *   seed    — a DOOMED instance persists an incident to the shared dataDir, then dies (process.exit) WITHOUT
 *             delivering it — its endpoint is unreachable, so the durable bundle stays in its own subtree's
 *             pending/ queue and its pid is now gone.
 *   recover — a FRESH instance launches on the SAME dataDir; its coordinator finds the dead sibling subtree
 *             (dead pid), recovers its persisted bundle, and delivers it to the real collector.
 *   offline — (optional, repeatable, between the two) a FRESH instance that is STILL offline: its scan tries
 *             the dead siblings' incident and the process ends with that upload still in flight.
 * Proves cross-PROCESS recovery end-to-end with the real liveness gate, on each runtime.
 */
async function runMultiInstanceScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const dataDir = process.env.BUGSEE_E2E_DATADIR ?? '';
  if (process.env.BUGSEE_E2E_PHASE === 'seed') {
    const client = await launch('e2e-app-token', {
      endpoint: 'http://127.0.0.1:1', // unreachable → the upload fails, the bundle stays persisted
      dataDir,
      detectHangs: false,
      profiling: false,
      recover: true,
      onError: noteOnError,
    });
    const reported = client.logException(new Error('e2e multi-instance incident'));
    // By default the seed waits until the upload has given up (about 75 s of retries): the bundle is kept after that.
    // `abandon` dies with the upload still retrying, for a case whose subject is what the NEXT launches do.
    if (process.env.BUGSEE_E2E_SEED !== 'abandon') {
      await reported;
      await client.flush(2000); // assembly+persist complete; the upload fails (unreachable) — bundle kept
    } else if (!(await bundleStaged(dataDir, 30_000))) {
      // flush() cannot tell this: it waits for the upload too. Exit 3, so it does not read as the intended death below.
      process.stderr.write('seed: no staged bundle within 30 s\n');
      process.exit(3);
    }
    process.exit(1); // die — this instance's pid is now gone (a dead sibling for the recoverer)
  }
  if (process.env.BUGSEE_E2E_PHASE === 'offline') {
    // A relaunch that is STILL offline: its scan finds the dead sibling(s) and tries to deliver, and the
    // process ends with that upload still in flight. The incident must keep exactly ONE owner on disk.
    // The endpoint is the test's: it takes the request and never answers (a refused port fails at once).
    const client = await launch('e2e-app-token', {
      endpoint: process.env.BUGSEE_E2E_OFFLINE_ENDPOINT ?? '',
      dataDir,
      detectHangs: false,
      profiling: false,
      recover: true,
      onError: noteOnError,
    });
    await client.stop(5000); // bounded: the scan's upload is still in flight, so this times out
    process.exit(1); // die like the seed did: this subtree is a dead sibling for the next launch
  }
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    dataDir,
    detectHangs: false,
    profiling: false,
    recover: true,
    onError: noteOnError,
  });
  await sleep(3000); // let the fire-and-forget sibling-recovery scan + enqueue the recovered bundle (generous
  // so slow CI doesn't race the flush; recovery of one small bundle is normally well under this)
  await client.flush(10_000); // deliver it
  await client.stop(3000);
}

/**
 * Disk-capture recovery battery (server write-path: "a crash loses nothing"). Unlike multi-instance
 * (which recovers an already-ASSEMBLED+persisted bundle), this proves the MARKER path: an incident that
 * died BEFORE its bundle was assembled is rebuilt next launch from the durable on-disk CAPTURE chunks.
 *   seed    — launch with the DEFAULT on-disk capture, log a distinctive breadcrumb, fire an incident (its
 *             marker is written synchronously), then `process.exit` IMMEDIATELY — no graceful flush, so only
 *             the marker + the capture chunks survive (the 'exit' hook persists the buffered chunk). No
 *             bundle is assembled, and the endpoint is unreachable, so nothing delivers live.
 *   recover — a FRESH instance on the SAME dataDir rebuilds the dead sibling's incident bundle from its
 *             marker + capture chunks and delivers it; the bundle's logs.json carries the seed's breadcrumb,
 *             proving the pre-crash capture survived on disk and was recovered.
 */
async function runDiskRecoveryScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const dataDir = process.env.BUGSEE_E2E_DATADIR ?? '';
  if (process.env.BUGSEE_E2E_PHASE === 'seed') {
    const client = await launch('e2e-app-token', {
      endpoint: 'http://127.0.0.1:1', // unreachable → nothing is delivered live
      dataDir, // shared on-disk root; capturedDataStore defaults to 'disk'
      detectHangs: false,
      profiling: false,
      recover: true, // arms the marker store + recovery
      exitOnUncaught: false,
      onError: noteOnError,
    });
    console.log('e2e disk-recovery breadcrumb 7f3a'); // must survive on disk → reappear in the recovered bundle
    await sleep(150); // let the console→log capture append the breadcrumb to the disk chunk
    // Fire an incident: the marker is written SYNCHRONOUSLY here. Then die at once WITHOUT assembling the
    // bundle — only the marker + the on-disk chunks remain (the marker-recovery path must rebuild from them).
    void client.logException(new Error('e2e disk-recovery incident'));
    process.exit(0);
  }
  if (process.env.BUGSEE_E2E_PHASE === 'seed-retrying') {
    // Round 24 (item 7): the host handles an uncaught exception (`process.once`, added after launch), so the process lives on with
    // nothing left to do; the SDK's report (an unhandled error: the process survives) cannot reach the (unreachable) endpoint and retries. Uninstrumented the process exits
    // at once; the retry back-offs held it ~70 s. It must now exit on its own, the report staged in the durable queue for the next launch.
    // Round 25 (item 1): …but only WITH a durable queue. `BUGSEE_E2E_STORE` = `memory` (capturedDataStore 'memory') or `norecover`
    // (on disk, recover:false) leaves the report only in memory: its retry back-off must keep the process alive until it is delivered,
    // or it is lost. `BUGSEE_E2E_HOST=none` + exitOnUncaught:false: no host handler, the SDK does not exit (no flush either).
    // The endpoint is the test's (a collector that fails the first attempt), so the seed's attempts are observable.
    const store = process.env.BUGSEE_E2E_STORE ?? 'disk';
    const hostHandles = process.env.BUGSEE_E2E_HOST !== 'none';
    await launch('e2e-app-token', {
      endpoint: collectorUrl,
      ...(store === 'memory' ? { capturedDataStore: 'memory' as const } : { dataDir }),
      detectHangs: false,
      profiling: false,
      recover: store !== 'norecover',
      ...(hostHandles ? {} : { exitOnUncaught: false }),
      onError: noteOnError,
    });
    if (hostHandles) {
      process.once('uncaughtException', (e) =>
        console.log(`e2e retrying handled ${(e as Error).message}`),
      );
    }
    const started = Date.now();
    process.on('exit', () => console.log(`e2e retrying exited after ${Date.now() - started} ms`));
    setTimeout(() => {
      throw new Error('e2e retrying report');
    }, 20);
    // Never settles: the entry's process.exit(0) after a scenario would end the process regardless, and leaving on its own IS the
    // claim. A pending promise holds nothing, so the process exits when its loop drains.
    await new Promise<never>(() => undefined);
  }
  if (process.env.BUGSEE_E2E_PHASE === 'seed-host-exit') {
    // #691: the host's own `uncaughtException` listener logs the error and then ends the process (`exit1`: process.exit(1); `exit0`:
    // process.exit(0)), or lets the process live on (`survive`, which exits 0 on its own timer later). The endpoint is unreachable, so
    // nothing is delivered live: the next launch on the same data folder recovers what the dead process left behind, and the TYPE
    // of that report is what the test reads (crash only when the process died with a non-zero code).
    const mode = process.env.BUGSEE_E2E_HOSTEXIT ?? 'survive';
    await launch('e2e-app-token', {
      endpoint: 'http://127.0.0.1:1',
      dataDir,
      detectHangs: false,
      profiling: false,
      recover: true,
      onError: noteOnError,
    });
    process.on('uncaughtException', (e) => {
      console.log(`e2e host-exit logged ${(e as Error).message}`);
      if (mode === 'exit1') process.exit(1);
      if (mode === 'exit0') process.exit(0);
    });
    setTimeout(() => {
      throw new Error('e2e host-exit report');
    }, 20);
    await sleep(1500); // `survive`: the process is still here after the exception, and the report is assembled and staged
    console.log('e2e host-exit survived');
    process.exit(0);
  }
  if (process.env.BUGSEE_E2E_PHASE === 'seed-same-id') {
    // Two incidents whose `before` gives both the SAME id, then SIGKILL (no exit hook runs): each submission is keyed by the client's
    // own id, so BOTH markers survive and the next launch recovers both. Sharing the id once shared one marker: one incident was lost.
    const client = await launch('e2e-app-token', {
      endpoint: 'http://127.0.0.1:1',
      dataDir,
      detectHangs: false,
      profiling: false,
      recover: true,
      exitOnUncaught: false,
      onError: noteOnError,
    });
    client.setReportHandler({ before: (request) => ({ ...request, id: 'my-report' }) });
    void client.logException(new Error('e2e same-id incident A'));
    void client.logException(new Error('e2e same-id incident B'));
    process.kill(process.pid, 'SIGKILL');
    await sleep(10_000); // never reached
  }
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    dataDir,
    detectHangs: false,
    profiling: false,
    recover: true,
    onError: noteOnError,
  });
  await sleep(3000); // let the fire-and-forget recovery scan rebuild + enqueue the recovered bundle
  await client.flush(10_000); // deliver it
  await client.stop(3000);
}

/**
 * Off-thread capture-writer battery (the off-thread writer — the INSURANCE path). Boot with
 * `captureWriter: 'worker'` so the rolling capture is drained to disk by a REAL worker_threads worker over
 * the shared zero-copy SAB ring — exercising, on each runtime, the worker_threads spawn + the `Atomics`
 * flush-and-ack handshake + the SharedArrayBuffer ring + the worker-owns-the-fds design. A burst of logs
 * drives the ring under real throughput (the worker drains concurrently while the main thread keeps
 * producing); the error report then drains the capture window, which reads the OFF-THREAD-written chunks
 * back off disk — so the delivered bundle's logs.json + network.json are the end-to-end proof that the
 * off-thread path produces correct bundles on the runtime. (If a runtime lacked worker_threads the writer
 * would degrade to the on-thread drainer and still be correct — but node/bun both have it.) Exits 0.
 */
async function runWorkerWriterScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const dataDir = process.env.BUGSEE_E2E_DATADIR ?? '';
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    dataDir, // on-disk capture (capturedDataStore defaults to 'disk') → a ChunkStorage writer is used…
    captureWriter: (process.env.BUGSEE_E2E_WRITER as 'inline' | 'worker') || 'worker', // off-thread by default
    detectHangs: false,
    profiling: false,
    recover: false,
    onError: noteOnError,
  });

  // A distinctive breadcrumb that MUST survive the off-thread path, then a burst that exercises the ring
  // under real throughput (the producer keeps committing while the worker drains on its own thread).
  console.log('e2e worker-writer breadcrumb 9b2e');
  for (let i = 0; i < 100; i++) {
    console.log(`e2e worker-writer burst ${i}`);
  }

  // A real outgoing request → network.json, captured + written through the same off-thread path.
  const res = await fetch(`${collectorUrl}/echo?probe=worker`);
  await res.text();

  // An error report → drains the capture window: the bundle is rebuilt from the OFF-THREAD-written chunks
  // (the ring writer's read() flush-and-acks the worker first, so the snapshot sees everything on disk).
  await client.logException(new Error('e2e worker-writer failure'));

  await client.flush(20_000);
  await client.stop(20_000);
}

// A known upstream (frontend-like) trace context the test injects as the INBOUND request — so the assertions
// can check that the backend continued THIS exact trace and re-propagated it onward.
const INBOUND_TRACE = '0af7651916cd43dd8448eb211c80319c'; // 16-byte W3C trace id
const INBOUND_SPAN = 'b7ad6b7169203331'; // 8-byte upstream span id

/**
 * Cross-project distributed-tracing round-trip. One auto-instrumented
 * node:http backend, hit with an inbound `traceparent`+`tracestate` (the originator/frontend side). The
 * backend (a) CONTINUES that trace as a child, (b) makes an allowlisted OUTGOING call from the handler that
 * the propagation decorator stamps with the continued `traceparent` + `bugsee=` tracestate, and (c) reports
 * from the handler — whose request.json carries `trace_id` = the inbound trace. The e2e then asserts the
 * SAME trace id flows: inbound → report → outbound. Exits 0.
 */
async function runPropagationScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    propagateTrace: true,
    tracePropagationTargets: [collectorUrl], // allow injecting onto the collector's /echo (our "downstream")
    onError: noteOnError,
  });
  // Distributed tracing needs the performance extension (it mints the trace/span ids + the http.server txn).
  // The bare @bugsee/node harness omits it (the umbrella normally wires it), so wire it here for the e2e.
  const { createPerformanceExtension } = await import('@bugsee/performance');
  createPerformanceExtension().setup(
    client as unknown as Parameters<ReturnType<typeof createPerformanceExtension>['setup']>[0],
  );

  const http = await import('node:http');
  const server = http.createServer((_req, res) => {
    void (async () => {
      // Runs inside the request's continued-trace context. This outgoing call is decorated: the propagation
      // injects `traceparent` (continuing the inbound trace) + `bugsee=` onto it → the collector records them.
      const echo = await fetch(`${collectorUrl}/echo?probe=propagation`);
      await echo.text();
      // A report from the handler → request.json carries trace_id = the inbound trace (and continuation).
      await client.logException(new Error('e2e propagation handler failure'));
      res.statusCode = 200;
      res.end('ok');
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  // The INBOUND request carries a known upstream W3C trace context (the originator/frontend).
  const res = await fetch(`http://127.0.0.1:${port}/orders/42`, {
    headers: {
      traceparent: `00-${INBOUND_TRACE}-${INBOUND_SPAN}-01`,
      tracestate: 'bugsee=r1:sfe-session',
    },
  });
  await res.text();

  await new Promise<void>((resolve) => server.close(() => resolve()));
  await client.flush(20_000);
  await client.stop(20_000);
}

/**
 * Privacy battery. A direct re-run of the probe that FOUND the leaks:
 * drive real traffic whose
 * every secret-bearing position is filled with a distinctive marker, then let the e2e scan the uploaded
 * bytes for those markers. The original probe recovered QUERY_APIKEY, QUERY_PLAIN and URL_USERINFO from the
 * SDK's own dataDir while headers and JSON bodies were correctly redacted — so the markers are placed to
 * distinguish "redaction ran" from "redaction ran on this field".
 *
 * Deliberately end-to-end rather than unit: the unit suites for these paths were at ~100% coverage while
 * every one of these leaks was live. Only the emitted bytes settle it. Exits 0.
 */
async function runPrivacyScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    onError: noteOnError,
  });

  // 1. Query-string secrets on a real captured outgoing request.
  const q = await fetch(`${collectorUrl}/echo?api_key=QUERYAPIKEYSECRET&plain=QUERYPLAINVALUE`);
  await q.text();

  // 2. URL userinfo — node:http fully supports `user:pass@`, and this is the node-exclusive half of the
  //    finding. Routed at the collector's own host so the request really is made and really is captured.
  const withoutScheme = collectorUrl.replace(/^https?:\/\//, '');
  const u = await fetch(`http://alice:URLUSERINFOSECRET@${withoutScheme}/echo`).catch(
    () => undefined, // some runtimes reject userinfo in fetch(); the capture still happened
  );
  await u?.text();

  // 3. The canonical form login POST. The SDK itself stamps the urlencoded Content-Type when the caller
  //    sets none, which is what keeps the body past the capture gate — so this must be sent WITHOUT one.
  const f = await fetch(`${collectorUrl}/echo`, {
    method: 'POST',
    body: new URLSearchParams({ username: 'bob', password: 'FORMPASSWORDSECRET' }),
  });
  await f.text();

  // 4. A SHAPE-matched secret — one with no key name to match, caught only by the pattern pass.
  //    Review found this path had zero e2e coverage: neutering `redactShapes` entirely left the whole
  //    privacy scenario green.
  const s = await fetch(`${collectorUrl}/echo?ref=AKIAIOSFODNN7EXAMPLE`);
  await s.text();

  // 5. Controls: a header and a JSON body secret. These were ALREADY redacted before this wave; if a
  //    marker of theirs ever appears, the regression is in the pre-existing sanitizer, not the new code.
  const j = await fetch(`${collectorUrl}/echo`, {
    method: 'POST',
    headers: { authorization: 'Bearer HEADERAUTHSECRET', 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'JSONBODYSECRET' }),
  });
  await j.text();

  // An incident drains the capture window, so every entry above rides into this bundle.
  await client.logException(new Error('e2e privacy probe'));
  await client.flush(20_000);
  await client.stop(20_000);
}

/**
 * Process-lifecycle battery. Two claims that can ONLY be made about a real process:
 *
 *  exit-clean — launch with the DEFAULTS (hang detection on) and then simply return. The process must exit
 *    on its own. It did not: the watchdog worker is unref'd at spawn, but attaching its `message` listener
 *    re-refs the MessagePort, so every CLI / migration / CI job / cron task that called launch() hung
 *    forever. A unit test cannot see this — the pin is real Node MessagePort behaviour, not SDK logic.
 *
 *  reject — raise an unhandled rejection and let the process do what it will. Node's default since v15 is
 *    to crash with exit 1; merely REGISTERING a listener disables that, so the SDK silently turned a
 *    crashing service into exit 0. The assertion is the exit code, which is exactly what a supervisor sees.
 */
async function runExitCleanScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    recover: false,
    onError: noteOnError,
    // detectHangs and profiling left at their DEFAULTS — the defect is in the default configuration.
  });
  console.log('e2e exit-clean launched');
  // Do a little work first. Returning immediately would let the process exit before the watchdog worker has
  // even spawned — the test would then pass whether or not the pin exists, which is exactly how a
  // verification test becomes theatre. 300 ms is comfortably past worker startup.
  await sleep(300);
  console.log('e2e exit-clean work done');
  // Deliberately no stop() and no flush(): a short-lived program just ends, and the SDK must not keep the
  // event loop alive on its own account.
}

async function runRejectScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    onError: noteOnError,
    // unhandledRejections left at its DEFAULT ('preserve').
  });
  console.log('e2e reject armed');
  // A genuine unhandled rejection: no catch, nothing awaiting it.
  void Promise.reject(new Error('e2e unhandled rejection'));
  await sleep(10_000); // stay alive; the SDK's policy is what must end this process
}

/**
 * stop-unreachable — the upload endpoint refuses every connection, one `logException`, then `stop(2000)`, then the
 * program simply returns. The process must end promptly once stop() has given up. It did not: the upload pipeline's
 * retry back-off timers (~10 s, ~20 s, ~40 s) outlived stop(), so the process lingered ~67 s after the SDK was
 * stopped — every CLI, Lambda and test runner that met a dead network paid that on its way out. Prints the stop()
 * verdict and how long it took. The endpoint is a port this process bound and released, so nothing listens there.
 */
async function runStopUnreachableScenario(launch: LaunchFn): Promise<void> {
  const { createServer } = await import('node:net');
  const port = await new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address() as { port: number };
      probe.close(() => resolve(address.port));
    });
  });
  const client = await launch('e2e-app-token', {
    endpoint: `http://127.0.0.1:${port}`,
    appVersion: '1.2.3',
    dataDir: process.env.BUGSEE_E2E_DATADIR ?? '',
    detectHangs: false,
    profiling: false,
    // `recover` left at its DEFAULT: the durable queue must keep the undelivered bundle for the next launch.
  });
  console.log('e2e stop-unreachable launched');
  void client.logException(new Error('e2e unreachable report'));
  await sleep(300); // let the first attempt reach the dead endpoint and fall into its retry back-off
  const started = Date.now();
  const drained = await client.stop(2000);
  console.log(`e2e stop-unreachable stopped drained=${drained} ms=${Date.now() - started}`);
  // Deliberately nothing after this: the SDK has been stopped and must not keep the event loop alive.
}

/**
 * A string rejection nothing handles (`Promise.reject('...')`, then an executor `reject('...')`): no Error, so no stack. The rejection
 * hook must give each report the application function that rejected it. Runs with `unhandledRejections: 'warn'` so both reports can flush
 * before the process ends (the exit-1 policy itself is the `reject` scenario's).
 */
function failsToChargeCard(): void {
  void Promise.reject('e2e string rejection');
}
function failsToSyncUsers(): void {
  void new Promise((_resolve, reject) => reject('e2e executor rejection'));
}
async function runRejectStringScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    unhandledRejections: 'warn', // keep the process alive so both reports can flush; the policy itself is covered by `reject`
    onError: noteOnError,
  });
  console.log('e2e reject-string armed');
  failsToChargeCard();
  failsToSyncUsers();
  await sleep(500);
  await client.flush();
}

/**
 * `ReportHandler.before` FAILS OPEN (`flood-control.e2e.ts`, `app/before-fail-open.ts`): one `logException` per misbehaving handler
 * case, then a flush. Every case but the explicit `null` veto must upload, each told to onError once.
 */
async function runBeforeFailOpenScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    onError: noteOnError,
  });
  console.log('e2e before-fail-open armed');
  await fireBeforeCases(client);
  await client.flush();
}

/**
 * One stackless rejection SITE flooding (`flood-control.e2e.ts`): ORIGIN_FLOOD identical rejections of a plain object (no stack, so
 * the rejection hook's recorded call site is what locates it), more than the hook ever had a per-minute budget for (200). Every one
 * must sign the same, so flood control keeps them to ONE signature and at most its burst of 5 reports.
 */
const ORIGIN_FLOOD = 300;
function rejectsStacklessFromOneSite(): void {
  void Promise.reject({ name: 'NS_ERROR_FAILURE', message: 'e2e stackless flood' });
}
async function runOriginFloodScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    unhandledRejections: 'warn', // not fatal: every rejection is a limited detected report
    onError: noteOnError,
  });
  let seen = 0;
  // Counted after the SDK's own listener (added later, so it runs later): once all are seen, the SDK has decided every one.
  process.on('unhandledRejection', () => {
    seen++;
  });
  console.log('e2e origin-flood armed');
  for (let i = 0; i < ORIGIN_FLOOD; i++) rejectsStacklessFromOneSite();
  const deadline = Date.now() + 20_000;
  while (seen < ORIGIN_FLOOD && Date.now() < deadline) await sleep(20);
  console.log(`e2e origin-flood dispatched ${seen}`);
  await client.flush();
}

/**
 * Flood control in a REAL process (`flood-control.e2e.ts`). 120 DISTINCT unhandled rejections (each its own signature, so only the
 * long-window cap of 100 bounds them) with `unhandledRejections: 'warn'` (not fatal, so limited), then one uncaught throw: that report
 * ends the process, so it is exempt from flood control and carries the count of what was dropped.
 *  flood-fatal    — the above: 100 rejection reports + the fatal one, exit 1.
 *  flood-preserve — the same rejections with the DEFAULT policy ('preserve'): the first one ends the process, so the exit policy is
 *                   unchanged by flood control (exit 1, that one report).
 */
const FLOOD_REJECTIONS = 120;
function floodsDistinctRejections(): void {
  for (let i = 0; i < FLOOD_REJECTIONS; i++) {
    void Promise.reject(new Error(`e2e flood rejection ${i}`));
  }
}
async function runFloodScenario(
  launch: LaunchFn,
  collectorUrl: string,
  policy: 'warn' | 'preserve',
): Promise<void> {
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    ...(policy === 'warn' ? { unhandledRejections: 'warn' } : {}),
    onError: noteOnError,
  });
  console.log(`e2e flood-${policy} armed`);
  if (policy === 'preserve') {
    // No listener of our own here: ANY unhandledRejection listener is the application handling rejections, and then neither Node nor
    // the SDK ends the process on one (that is the policy under test).
    floodsDistinctRejections();
    await sleep(10_000); // the first rejection must end the process
    return;
  }
  let seen = 0;
  // Counted after the SDK's own listener (added later, so it runs later): once all are seen, the SDK has decided every one.
  process.on('unhandledRejection', () => {
    seen++;
  });
  floodsDistinctRejections();
  const deadline = Date.now() + 20_000;
  while (seen < FLOOD_REJECTIONS && Date.now() < deadline) await sleep(20);
  console.log(`e2e flood dispatched ${seen}`);
  await client.flush(); // the admitted reports are uploaded before the process is ended
  setTimeout(() => {
    throw new Error('e2e fatal after the flood');
  }, 0);
  await sleep(10_000); // stay alive; the SDK's exit policy is what must end this process
}

/**
 * An interval that throws every millisecond (`flood-control.e2e.ts`): the first uncaught exception ends the process, but only after the
 * shutdown flush window, and the interval keeps throwing inside it. Only that FIRST report is exempt from flood control; the rest are
 * limited, so the uploads and the on-disk incident markers stay bounded. `BUGSEE_E2E_PHASE=offline` points the SDK at a closed port,
 * so every admitted report leaves its marker behind for the test to count.
 */
async function runFatalStormScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const offline = process.env.BUGSEE_E2E_PHASE === 'offline';
  await launch('e2e-app-token', {
    endpoint: offline ? 'http://127.0.0.1:1' : collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    dataDir: process.env.BUGSEE_E2E_DATADIR ?? '', // recovery ON (the default): it is what writes the incident markers
    onError: noteOnError,
  });
  console.log('e2e fatal-storm armed');
  setInterval(() => {
    throw new Error('e2e storm');
  }, 1);
  await sleep(20_000); // stay alive; the SDK's exit policy is what must end this process
}

/** The error a call raised, or a marker when it unexpectedly did not throw (so the test sees a report either way). */
function raisedBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return new Error('e2e native-frames: the call did not throw');
}

/** A builtin the runtime implements in JS refuses its argument: Bun shows `new Promise (native:1:11)`, V8 `new Promise (<anonymous>)`. */
function appConstructsAPromise(): unknown {
  const executor = 5 as unknown as () => void;
  const promise = new Promise(executor);
  return promise;
}

/** A host function throws from inside a builtin's callback: Bun shows `<parse> (:0)`, `parse (unknown)` and `map (native:1:11)`. */
function appParsesInAMap(): unknown {
  const parsed = ['{'].map((text) => JSON.parse(text) as unknown);
  return parsed;
}

/** A static the SDK's Promise hook forwards refuses its argument: the refusal is raised inside the forwarding wrapper. */
function appCallsPromiseAll(): Promise<unknown> {
  return Promise.all(undefined as never);
}
function appCallsPromiseRace(): Promise<unknown> {
  return Promise.race(5 as never);
}

/** node:http refuses the URL: the refusal is raised inside the SDK's node:http interceptor, which wraps `http.request`. */
function appRequestsAnInvalidUrl(http: { request: (url: string) => unknown }): unknown {
  try {
    http.request('not a url');
  } catch (error) {
    return error;
  }
  return new Error('e2e native-frames: http.request did not throw');
}

/** The error a promise rejected with. */
const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => new Error('e2e native-frames: the promise did not reject'),
    (error: unknown) => error,
  );

/**
 * Errors raised INSIDE the runtime's own builtins (`native-frames.e2e.ts`): the runtime's frames sit on top of the application's, and
 * must never be the user's (they would be every such report's grouping location). Reported with `logException`, then the process ends.
 */
async function runNativeFramesScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    onError: noteOnError,
  });
  await client.logException(raisedBy(appConstructsAPromise));
  await client.logException(raisedBy(appParsesInAMap));
  await client.logException(await rejectionOf(appCallsPromiseAll()));
  await client.logException(await rejectionOf(appCallsPromiseRace()));
  // Read through the module object at CALL time: the interceptor replaced `request` on it when the SDK launched.
  const http = (await import('node:http')).default as unknown as {
    request: (url: string) => unknown;
  };
  await client.logException(appRequestsAnInvalidUrl(http));
  // `reject` handed to `catch` unbound: the engine calls the hook's `reject` wrapper with no receiver, which the native one refuses.
  await client.logException(
    await rejectionOf(Promise.reject(new Error('first')).catch(Promise.reject)),
  );
  await client.flush(20_000);
  await client.stop(20_000);
}

/**
 * The NATIVE server path — `Bun.serve`.
 *
 * Every other server scenario goes through `node:http.createServer`, which is exactly the path idiomatic
 * Bun apps do NOT take: `Bun.serve({fetch})` bypasses node:http entirely, which
 * is why `@bugsee/bun` ships an interceptor for it. Nothing in the suite exercised those
 * interceptors, so an umbrella that resolved to `@bugsee/node` — losing them completely — was invisible.
 *
 * On node there is no native serve to instrument, so the scenario reports that and exits cleanly rather
 * than pretending to have covered something.
 */
async function runNativeServerScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const g = globalThis as {
    Bun?: { serve(o: unknown): { port: number; stop(): void } };
  };
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    onError: noteOnError,
  });

  const handler = (req: Request): Response => {
    // Inside the handler → the request's run-scoped context, so this entry carries its context_id.
    client.log(`native handling ${req.method} ${new URL(req.url).pathname}`);
    void client.logException(new Error('e2e native server handler failure'));
    return new Response('ok');
  };

  let port = 0;
  let stop: () => Promise<void> | void = () => {};
  if (g.Bun !== undefined) {
    const server = g.Bun.serve({ port: 0, fetch: handler });
    port = server.port;
    stop = () => server.stop();
  } else {
    console.log('[e2e] no native serve on this runtime — nothing to instrument');
    await client.flush(20_000);
    await client.stop(20_000);
    return;
  }

  const res = await fetch(`http://127.0.0.1:${port}/native/42`);
  await res.text();
  await stop();
  await client.flush(20_000);
  await client.stop(20_000);
}

/**
 * `Bun.serve({ fetch, error })` — the application's own `error` callback is a recovery path the SDK can see (#698).
 * `BUGSEE_E2E_VARIANT` picks what that callback does for a fetch handler that throws: `returns` (a Response, sync), `returns-async`,
 * `returns-string` (Bun ignores it), `abort` (the client disconnects before the handler fails: Bun never calls the callback), `rethrows`/`rethrows-async` (the request's own error), `throws`, `rejects`, or `none` (no callback at all: Bun's default 500). The report is filed after the callback settles: handled when it
 * answered, unhandled when it threw/rejected/was absent. Bun-only (no native serve elsewhere).
 */
async function runNativeServerErrorScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const g = globalThis as { Bun?: { serve(o: unknown): { port: number; stop(): void } } };
  const variant = process.env.BUGSEE_E2E_VARIANT ?? 'none';
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    onError: noteOnError,
  });
  if (g.Bun === undefined) {
    console.log('[e2e] no native serve on this runtime — nothing to instrument');
    await client.stop(20_000);
    return;
  }
  const callbacks: Record<string, ((e: unknown) => unknown) | undefined> = {
    returns: () => new Response('recovered', { status: 500 }),
    'returns-string': () => 'not a Response', // Bun ignores it and sends its default 500: no recovery
    abort: () => new Response('recovered', { status: 500 }), // never called: the client left first
    'returns-async': async () => new Response('recovered', { status: 500 }),
    rethrows: (e) => {
      throw e; // the request's own error, handed back
    },
    'rethrows-async': async (e) => {
      throw e;
    },
    throws: () => {
      throw new Error('e2e callback itself failed');
    },
    rejects: async () => {
      throw new Error('e2e callback itself rejected');
    },
    none: undefined,
  };
  const error = callbacks[variant];
  const server = g.Bun.serve({
    port: 0,
    fetch: async () => {
      await sleep(variant === 'abort' ? 300 : 5);
      throw new Error(`e2e bun serve error ${variant}`);
    },
    ...(error !== undefined ? { error } : {}),
  });
  if (variant === 'abort') {
    const aborter = new AbortController();
    setTimeout(() => aborter.abort(), 50);
    await fetch(`http://127.0.0.1:${server.port}/boom`, { signal: aborter.signal }).catch(
      () => undefined,
    );
    await sleep(600); // the handler fails AFTER the disconnect
  } else {
    const res = await fetch(`http://127.0.0.1:${server.port}/boom`);
    await res.text();
  }
  server.stop();
  await sleep(300); // a SECOND report (a rethrown error filed twice) would land in this window
  await client.flush(20_000);
  await client.stop(20_000);
}

/**
 * OVERLAPPING requests with distinct identities.
 *
 * The `server` scenario issues ONE request, so every per-request mechanism it exercises — the context, the
 * transaction, the outgoing-call attribution — is trivially correct: there is nothing to confuse it with.
 * A server's actual job is concurrency, and that is where two defects lived: an outgoing `http.client` span
 * parented to whichever request started LAST (so A's database call shipped inside B's trace), and the
 * cross-request identity bleed the same single-slot shape produces.
 *
 * Three requests are held open with staggered delays so their lifetimes genuinely overlap, each carrying
 * its own user and issuing its own outgoing call. Every assertion is per-request: the report, the handler's
 * log and the outgoing call must all agree on ONE identity.
 */
async function runConcurrentServerScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    onError: noteOnError,
  });

  const http = await import('node:http');
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const who = url.searchParams.get('who') ?? 'anon';
    const holdMs = Number(url.searchParams.get('hold') ?? 0);
    client.log(`concurrent handling ${who}`);
    // An OUTGOING call from inside this request, while the other requests are mid-flight. Its span must be
    // parented to THIS request's transaction, not to whichever one started most recently.
    await fetch(`${collectorUrl}/echo?who=${who}`).then((r) => r.text());
    await new Promise((resolve) => setTimeout(resolve, holdMs));
    void client.logException(new Error(`concurrent failure ${who}`));
    res.statusCode = 200;
    res.end(who);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  // Staggered holds so the three lifetimes overlap rather than merely queueing: alice is still open when
  // carol arrives, which is precisely the window that produced the misattribution.
  await Promise.all(
    [
      { who: 'alice', hold: 120 },
      { who: 'bob', hold: 60 },
      { who: 'carol', hold: 10 },
    ].map(({ who, hold }) =>
      fetch(`http://127.0.0.1:${port}/work?who=${who}&hold=${hold}`).then((r) => r.text()),
    ),
  );

  await new Promise<void>((resolve) => server.close(() => resolve()));
  await client.flush(20_000);
  await client.stop(20_000);
}
/**
 * The report's own attributes reach the uploaded manifest (owner, 2026-12-06): a real 503 from a local server is reported by the HTTP-error
 * detector, whose `http_*` attributes ride `report.attributes`, next to a global attribute set on the client.
 */
async function runReportAttributesScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    detectHttpErrors: true,
    onError: noteOnError,
  });
  client.setAttribute('e2e_global', 'g');
  const http = await import('node:http');
  const server = http.createServer((_req, res) => {
    res.writeHead(503, 'Service Unavailable');
    res.end('down');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const response = await fetch(`http://127.0.0.1:${port}/e2e-attributes/fail`);
  await response.text();
  await sleep(200); // the detector reports on the completed response
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await client.flush(20_000);
  await client.stop(20_000);
}

/**
 * The application's `catch (e) { logException(e); throw e }` under a `before` that drops ONE report type (`veto-type.e2e.ts`, round 15,
 * finding 2): only an explicit null vetoes THAT report. BUGSEE_E2E_VETO=error: the logged error is dropped and the uncaught crash of the
 * same object is still filed (it used to stay quiet behind the error's veto: nothing reached the collector). =crash: the logged error is
 * filed and its crash upgrade is dropped, so the error stands. The uncaught throw ends the process (exit 1) after the flush.
 */
async function runVetoTypeScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const vetoed = process.env.BUGSEE_E2E_VETO;
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    onError: noteOnError,
  });
  client.setReportHandler({
    before: (request) => {
      console.log(`e2e veto-type before ${request.report.type}`);
      return request.report.type === vetoed ? null : request;
    },
  });
  console.log(`e2e veto-type armed ${vetoed}`);
  // In a timer task, so the rethrow is uncaughtException (thrown here it would reject the scenario's promise instead).
  setTimeout(() => {
    const error = new Error(`e2e veto-type ${vetoed}`);
    try {
      throw error;
    } catch (caught) {
      void client.logException(caught);
      throw caught;
    }
  });
  await sleep(10_000); // stay alive; the SDK's uncaught-exception policy is what must end this process
}

/**
 * #649: a profile of a BUNDLED, stamped app run under `--enable-source-maps` (the harness sets it through NODE_OPTIONS). The bundle
 * (`BUGSEE_E2E_BUNDLE`, built by the test with its map on disk and the `sourcemaps inject` stub + `//# debugId=` tail) does named CPU
 * work, then a logged exception attaches the profile. Its debug-id registration is mapped to the ORIGINAL source by the runtime
 * (and so rejected by the verifier), which is exactly the case where only the script's own stamp can join the profile.
 */
async function runProfileStampScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const bundle = process.env.BUGSEE_E2E_BUNDLE as string;
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appRoot: process.env.BUGSEE_E2E_APP_ROOT as string,
    appVersion: '1.2.3',
    appBuild: '42',
    profiling: true,
    profilingSamplingIntervalMicros: 1000,
    recover: false,
    onError: noteOnError,
  });
  const app = createRequire(import.meta.url)(bundle) as { spin: (ms: number) => number };
  await sleep(200); // the profiler session is up
  app.spin(150);
  await client.logException(new Error('e2e profile stamp'));
  await client.flush(30_000);
  await client.stop(10_000);
}

/** The lines the `report-block` scenario captures before it reports (sized so a synchronous assembly is a visible stall). */
const REPORT_BLOCK_LINES = 60_000;
/** The runner may ask for more (`REPORT_BLOCK_LINES` in the environment) when its machine is too fast for the default to stall. */
const reportBlockLines = (): number => Number(process.env.REPORT_BLOCK_LINES ?? REPORT_BLOCK_LINES);

/**
 * #738: how long a report holds the event loop. Captures a fixed volume of console output, then times a handled report
 * (`logException` + `flush`, upload included) against a loop probe and prints ONE `REPORT_BLOCK {json}` line: the longest gap
 * between two turns of the loop while the report ran, and the report's wall time. The runner counts the
 * captured log lines in the uploaded bundle itself. `BLOCK_YIELD=off` hands the SDK a scheduler WITHOUT `yield` (the old behaviour,
 * the in-test baseline the runner compares against).
 */
async function runReportBlockScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const noYield = process.env.BLOCK_YIELD === 'off';
  const client = await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    maxRecordingTime: 120,
    onError: noteOnError,
    ...(noYield
      ? {
          scheduler: {
            setInterval: (callback: () => void, ms: number) => {
              const handle = setInterval(callback, ms);
              handle.unref();
              return handle;
            },
            clearInterval: (handle: unknown) => clearInterval(handle as NodeJS.Timeout),
          },
        }
      : {}),
  });
  const lines = reportBlockLines();
  for (let i = 0; i < lines; i += 1) {
    console.log(`e2e report-block line ${i} ${'x'.repeat(90)} user=alice@example.com session=${i}`);
    if (i % 1000 === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve)); // the capture keeps pace, as an app's own loop would let it
    }
  }
  await sleep(300);
  let longest = 0;
  let previous = performance.now();
  const probe = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - previous - 2);
    previous = now;
  }, 2);
  const started = performance.now();
  previous = started;
  await client.logException(new Error('e2e report-block'));
  await client.flush(60_000);
  const wallMs = performance.now() - started;
  longest = Math.max(longest, performance.now() - previous); // a block after the probe's last tick
  clearInterval(probe);
  console.log(`REPORT_BLOCK ${JSON.stringify({ longestBlockMs: longest, wallMs, noYield })}`);
  await client.stop(20_000);
}

/**
 * #839: the node:http interceptor is a process singleton; a relaunch used to keep the FIRST launch's body policy. Launch with the FIRST
 * policy, stop, launch again with the SECOND, make one node:http POST (request body `e2e-request-body`) and file an error report whose
 * network.json carries what the SECOND launch captured. BUGSEE_E2E_BODIES_FIRST / _SECOND = "on" | "off" (captureNetworkBodies),
 * BUGSEE_E2E_LIMIT_FIRST / _SECOND = the byte cap (maxNetworkBodySize).
 */
async function runBodyPolicyRelaunchScenario(
  launch: LaunchFn,
  collectorUrl: string,
): Promise<void> {
  const policy = (which: 'FIRST' | 'SECOND'): BugseeLaunchOptions => ({
    captureNetworkBodies: process.env[`BUGSEE_E2E_BODIES_${which}`] !== 'off',
    ...(process.env[`BUGSEE_E2E_LIMIT_${which}`] !== undefined
      ? { maxNetworkBodySize: Number(process.env[`BUGSEE_E2E_LIMIT_${which}`]) }
      : {}),
  });
  const base = {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    onError: noteOnError,
  };
  const first = await launch('e2e-app-token', { ...base, ...policy('FIRST') });
  await first.stop(20_000);
  const client = await launch('e2e-app-token', { ...base, ...policy('SECOND') });
  // `.default`: the patched CommonJS module object (the ESM namespace's named `request` is bound to the original at load)
  const http = (await import('node:http')).default;
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('e2e-response-body');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      `http://127.0.0.1:${port}/e2e-body-policy`,
      { method: 'POST', headers: { 'content-type': 'text/plain' } },
      (res) => {
        res.on('data', () => {});
        res.on('end', () => resolve());
      },
    );
    req.on('error', reject);
    req.end('e2e-request-body');
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await sleep(200);
  await client.logException(new Error('e2e body policy relaunch'));
  await client.flush(20_000);
  await client.stop(20_000);
}

/** Dispatch by the BUGSEE_E2E_SCENARIO the runner sets when spawning. */
export async function runScenario(
  launch: LaunchFn,
  opts: { collectorUrl: string; scenario: string },
): Promise<void> {
  if (opts.scenario === 'report-block') {
    await runReportBlockScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'report-attributes') {
    await runReportAttributesScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'profile-stamp') {
    await runProfileStampScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'locals') {
    await runLocalsScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'crash') {
    await runCrashScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'concurrent-server') {
    return runConcurrentServerScenario(launch, opts.collectorUrl);
  }
  if (opts.scenario === 'server') {
    await runServerScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'native-server') {
    return runNativeServerScenario(launch, opts.collectorUrl);
  }
  if (opts.scenario === 'body-policy-relaunch') {
    await runBodyPolicyRelaunchScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'native-server-error') {
    return runNativeServerErrorScenario(launch, opts.collectorUrl);
  }
  if (opts.scenario === 'multi-instance') {
    await runMultiInstanceScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'disk-recovery') {
    await runDiskRecoveryScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'worker') {
    await runWorkerWriterScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'propagation') {
    await runPropagationScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'exit-clean') {
    await runExitCleanScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'stop-unreachable') {
    await runStopUnreachableScenario(launch);
    return;
  }
  if (opts.scenario === 'reject') {
    await runRejectScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'reject-string') {
    await runRejectStringScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'native-frames') {
    await runNativeFramesScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'fatal-storm') {
    await runFatalStormScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'flood-fatal' || opts.scenario === 'flood-preserve') {
    await runFloodScenario(
      launch,
      opts.collectorUrl,
      opts.scenario === 'flood-fatal' ? 'warn' : 'preserve',
    );
    return;
  }
  if (opts.scenario === 'before-fail-open') {
    await runBeforeFailOpenScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'veto-type') {
    await runVetoTypeScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'origin-flood') {
    await runOriginFloodScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'privacy') {
    await runPrivacyScenario(launch, opts.collectorUrl);
    return;
  }
  if (opts.scenario === 'once-handlers') {
    await runOnceHandlersScenario(launch, opts.collectorUrl);
    return;
  }
  await runMainScenario(launch, opts.collectorUrl);
}

/**
 * Round 23: the application handles a process event with `process.once`, registered BEFORE launch(). The SDK decided "does the host
 * handle this?" inside its own listener, after the host's once listener had run and removed itself: it re-raised a SIGTERM the host was
 * shutting down gracefully on, and exited 1 on an exception or a rejection the host had handled. `BUGSEE_E2E_ONCE` picks the event
 * (`sigterm` | `uncaught` | `rejection`); `BUGSEE_E2E_ONCE_HOST=none` registers no host handler (the control: node's own outcome).
 * Uninstrumented, a handled event leaves the process running: it prints `survived` and the runner exits 0 (SIGTERM: the host's
 * graceful shutdown prints `graceful done` and exits 0).
 */
async function runOnceHandlersScenario(launch: LaunchFn, collectorUrl: string): Promise<void> {
  const what = process.env.BUGSEE_E2E_ONCE ?? 'sigterm';
  const host = process.env.BUGSEE_E2E_ONCE_HOST !== 'none';
  if (what.startsWith('double-')) {
    await runDoubleSignal(launch, collectorUrl, what.slice('double-'.length) as NodeJS.Signals);
    return;
  }
  if (host && what === 'sigterm') {
    process.once('SIGTERM', () => {
      console.log('e2e once graceful started');
      setTimeout(() => {
        console.log('e2e once graceful done');
        process.exit(0);
      }, 300);
    });
  } else if (host && what === 'uncaught') {
    process.once('uncaughtException', (e) =>
      console.log(`e2e once handled ${(e as Error).message}`),
    );
  } else if (host) {
    process.once('unhandledRejection', (e) =>
      console.log(`e2e once handled ${(e as Error).message}`),
    );
  }
  await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    shutdownTimeoutMs: 2000,
    onError: noteOnError,
  });
  console.log('e2e once armed');
  setTimeout(() => {
    if (what === 'sigterm') process.kill(process.pid, 'SIGTERM');
    else if (what === 'uncaught') throw new Error('e2e once boom');
    else void Promise.reject(new Error('e2e once rejected'));
  }, 50);
  await sleep(2500);
  console.log('e2e once survived');
}

/**
 * Round 24: the host handles the FIRST signal with `process.once` and starts a slow graceful shutdown; a SECOND signal ("Ctrl-C again
 * to force quit", an orchestrator's repeated SIGTERM) must end the process with the runtime's default, as it does uninstrumented.
 * Both Bugsee handlers stood down after the first signal and the recording sentinel stayed as the only listener: it swallowed the
 * second signal and the process finished its graceful shutdown (exit 0). `BUGSEE_E2E_ONCE_WHEN=after` registers the host handler after
 * launch() instead of before.
 */
async function runDoubleSignal(
  launch: LaunchFn,
  collectorUrl: string,
  signal: NodeJS.Signals,
): Promise<void> {
  const graceful = (): void => {
    console.log('e2e once graceful started');
    setTimeout(() => {
      console.log('e2e once graceful done');
      process.exit(0);
    }, 3000);
  };
  const after = process.env.BUGSEE_E2E_ONCE_WHEN === 'after';
  if (!after) process.once(signal, graceful);
  await launch('e2e-app-token', {
    endpoint: collectorUrl,
    appVersion: '1.2.3',
    detectHangs: false,
    profiling: false,
    recover: false,
    shutdownTimeoutMs: 2000,
    onError: noteOnError,
  });
  if (after) process.once(signal, graceful);
  console.log('e2e once armed');
  setTimeout(() => process.kill(process.pid, signal), 50);
  setTimeout(() => {
    console.log(`e2e once listeners ${process.listenerCount(signal)}`);
    process.kill(process.pid, signal);
  }, 500);
  await sleep(5000);
  console.log('e2e once survived');
}

//# debugId=5f3c1c2e-7a4b-4c1e-9d2a-0b6e8f4a1c77
