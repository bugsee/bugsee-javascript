// Cross-runtime end-to-end instrumentation harness.
//
// For each available runtime (node via tsx, bun) this boots the REAL SDK in a REAL separate
// process — no fakes, real timers, the real V8 CPU profiler, the real worker-thread hang watchdog, a
// real outgoing fetch — pointed at a local mock collector, and asserts the actual uploaded bundle:
//   • one session carrying the runtime's platform identity,
//   • an error report bundle (logException) with logs.json, network.json (the captured /echo), and a
//     real profile.json (V8 CPU profile),
//   • an AppHang report bundle fired by the real event-loop watchdog,
//   • a crash bundle (uncaughtException → flush → exit 1) in the crash scenario.
//
// This is the layer the in-process vitest unit tests (which run under node with injected fakes) cannot
// reach: it proves the assembled SDK actually runs and produces the right wire output on each runtime.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, unzipSync } from '@bugsee/util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertBundleIntegrity,
  assertNoContractViolations,
  assertNoSecrets,
  type ParsedBundle as SharedParsedBundle,
  parseBundles as sharedParseBundles,
} from './bundle';
import { type MockCollector, startMockCollector } from './collector';
import { type RuntimeTarget, runScenarioProcess, runtimeTargets } from './runtimes';
import { sliceOfFile } from './slice';

interface ReportEnvelope {
  type: string;
  summary: string;
  source: { mechanism: string };
  environment: {
    platform: { type: string; version: string };
    runtime: { type: string; version: string };
  };
  /** The per-request context id, present when a request context was active at report time. */
  context_id?: string;
  /** The W3C trace id the report fired in — the cross-project join key. */
  trace_id?: string;
}
/** The shared ParsedBundle, narrowed to this suite's report envelope. */
type ParsedBundle = SharedParsedBundle & { request: ReportEnvelope };

interface LogEntry {
  message: string;
  /** NUMERIC on the wire (mobile parity): 1=Error. 5=Verbose. It shipped as the string name
   *  until it was fixed, because `logLevelToWire` had no callers — this assertion encoded that defect. */
  level: number;
  /** The context id the entry was stamped with (correlation-by-tagging). */
  context_id?: string;
}
interface NetworkEntry {
  url?: string;
}

const parseJson = <T>(bytes: Uint8Array | undefined): T =>
  JSON.parse(strFromU8(bytes as Uint8Array)) as T;

/** Shared parser (test/bundle.ts), typed to this suite's envelope. */
const parseBundles = (collector: MockCollector): ParsedBundle[] =>
  sharedParseBundles(collector) as ParsedBundle[];

// The id `app/scenario.ts` is stamped with (its `//# debugId=` tail and its registration): not imported, so this process stays unstamped.
const E2E_SCENARIO_DEBUG_ID = '5f3c1c2e-7a4b-4c1e-9d2a-0b6e8f4a1c77';

// Wall clock at load: every profile of this suite ends after it (the processes are spawned later).
const SUITE_STARTED = Date.now();

const targets = runtimeTargets();
for (const t of targets) {
  if (t.bin === undefined) {
    // process.stderr (not console.warn, which vitest intercepts) so a skipped runtime is actually visible.
    process.stderr.write(
      `[e2e] runtime "${t.name}" unavailable — skipping its instrumentation suite\n`,
    );
  }
}

// node is not optional, and saying so out loud is the point. It WAS optional in practice: its `tsx`
// resolved only at the workspace root, so on CI it came back undefined, this suite skipped every node
// case, and the run went green having tested strictly less — the exact failure the workflow's own
// comment warns about. A message on stderr was not enough, because nobody reads a green run's stderr.
if (targets.find((t) => t.name === 'node')?.bin === undefined) {
  throw new Error(
    '[e2e] the node runtime did not resolve. tsx is a devDependency of this package, so this is a ' +
      'broken install or a broken resolver — never a reason to skip the node suite and report green.',
  );
}

// bun runs only where installed.
const mine = sliceOfFile(targets, expect.getState().testPath);
const installed = mine.filter((t): t is RuntimeTarget & { bin: string } => t.bin !== undefined);
if (installed.length === 0) it.skip(`${mine[0]?.name} is not installed`, () => {});
describe.each(installed)('instrumentation e2e — $name', (target) => {
  describe('main scenario: logs · network · error report · CPU profile · ANR', () => {
    let collector: MockCollector;
    let exitCode: number | null;
    let stderr: string;
    let bundles: ParsedBundle[];

    beforeAll(async () => {
      collector = await startMockCollector();
      const result = await runScenarioProcess(target, collector.url, 'main');
      exitCode = result.exitCode;
      stderr = result.stderr;
      bundles = parseBundles(collector);
    }, 60_000);

    afterAll(async () => {
      await collector.close();
    });

    it('the app process exits cleanly', () => {
      expect(exitCode, stderr).toBe(0);
    });

    // Every uploaded bundle must be internally consistent: manifest ↔ zip agreement, no declared-but-
    // missing file, no directory-shaped stand-in, no undeclared payload, no empty declared file. Added
    // after the review found a recovered crash bundle that declared `profile.json` while the zip
    // held only `profile.json/`, and no harness assertion could see it.
    it('every uploaded bundle is internally consistent (manifest ↔ zip)', () => {
      expect(bundles.length).toBeGreaterThan(0);
      for (const bundle of bundles) assertBundleIntegrity(bundle);
    });

    // The app token is written to the `apptoken` file by design; it must appear NOWHERE else — not in
    // logs, not in a captured network entry, not in request.json. assertNoSecrets exempts `apptoken`
    // and scans every other entry (binary included), which is the shape of check that would have caught
    // the confirmed URL-credential leaks.
    it('never leaks the app token outside the apptoken file', () => {
      expect(bundles.length).toBeGreaterThan(0);
      for (const bundle of bundles) assertNoSecrets(bundle, ['e2e-app-token']);
    });

    // Every session envelope, issue envelope and bundle manifest/request.json is validated by the mock
    // collector against packages/protocol/upload-contract.schema.json as it arrives. Without this
    // assertion those violations would be recorded and ignored — the review found the collector
    // "validates nothing — it is a byte sink, not a contract".
    it('emits nothing that violates the upload contract', () => {
      assertNoContractViolations(collector);
    });

    it('opens exactly one session carrying the runtime identity, and the OS separately', () => {
      expect(collector.sessions).toHaveLength(1);
      const env = collector.sessions[0]?.environment as {
        platform: { type: string; version: string };
        runtime: { type: string; version: string };
        app: { uptime_s?: number; version?: string; build?: string };
      };
      // The identity the app supplied reaches the session envelope: never the 0.0.0 placeholder.
      expect(env.app.version).toBe('1.2.3');
      expect(env.app.version).not.toBe('0.0.0');
      // C14: process uptime at session start is a whole-second snapshot in environment.app (replaces the
      // retired per-second `process_uptime_s` trace); process.uptime() answers on real node and bun.
      expect(Number.isInteger(env.app.uptime_s)).toBe(true);
      expect(env.app.uptime_s).toBeGreaterThanOrEqual(0);
      expect(env.runtime.type).toBe(target.name);
      expect(typeof env.runtime.version).toBe('string');
      expect(env.runtime.version.length).toBeGreaterThan(0);
      // ...and `platform` is the HOST, not the runtime — on a real process the two must not coincide.
      expect(env.platform.type).not.toBe(target.name);
      expect(['macos', 'linux', 'windows']).toContain(env.platform.type);
      expect(env.platform.version.length).toBeGreaterThan(0);
    });

    it('captured the real outgoing /echo request', () => {
      // >= 1 (not === 1): a runtime's fetch could in principle make more than one connect attempt; the
      // claim is "the outgoing request was captured", and a separate assertion checks it lands in network.json.
      expect(collector.echoHits).toBeGreaterThanOrEqual(1);
    });

    it('delivered the application attachments under namespaced names with manifest metadata', () => {
      const up = bundles.find((b) => b.request.summary === 'e2e attachment upload');
      expect(up, 'no upload bundle was delivered').toBeDefined();
      const bundle = up as ParsedBundle;
      const manifest = parseJson<{
        files: { filename: string; type: string; name?: string; attrs?: Record<string, string> }[];
      }>(bundle.files['manifest.json']);
      const atts = manifest.files.filter((f) => f.type === 'attachment');
      expect(atts.map((f) => f.name)).toEqual(['state.json', 'blob']);
      for (const f of atts) {
        expect(f.filename).toMatch(/^[a-z0-9]{20}\.attachment\.bgsfile$/);
      }
      expect(atts[0]?.attrs).toMatchObject({
        mimeType: 'application/json',
        fileName: 'state.json',
      });
      expect(atts[1]?.attrs).toMatchObject({ fileName: 'blob.bin' });
      expect(strFromU8(bundle.files[atts[0]?.filename as string] as Uint8Array)).toBe('{"cart":3}');
      expect(Array.from(bundle.files[atts[1]?.filename as string] as Uint8Array)).toEqual([
        0, 1, 2, 255,
      ]);
    });

    it('delivered an error report bundle with logs, the captured network request, and a CPU profile', () => {
      const err = bundles.find((b) => b.request.source.mechanism === 'programmatic');
      expect(err, 'no programmatic error bundle was delivered').toBeDefined();
      const bundle = err as ParsedBundle;

      expect(bundle.request.type).toBe('error');
      expect(bundle.request.summary).toBe('e2e instrumented failure');
      expect(bundle.request.environment.runtime.type).toBe(target.name);

      // Assert each capture file is present before parsing, so a missing file fails with a clear message
      // rather than an opaque strFromU8 type error.
      expect(bundle.files['logs.json'], 'no logs.json in the bundle').toBeDefined();
      expect(bundle.files['network.json'], 'no network.json in the bundle').toBeDefined();

      const logs = parseJson<LogEntry[]>(bundle.files['logs.json']);
      expect(logs.some((l) => l.message.includes('hello from the instrumented app'))).toBe(true);
      // 1 = LogLevel.Error. Asserted as the NUMBER the viewer actually reads, and typed as one, so a
      // regression to the string form fails here rather than reaching the backend.
      expect(logs.some((l) => l.level === 1 && l.message.includes('something noteworthy'))).toBe(
        true,
      );
      expect(logs.every((l) => typeof l.level === 'number')).toBe(true);

      const net = parseJson<NetworkEntry[]>(bundle.files['network.json']);
      expect(net.some((n) => typeof n.url === 'string' && n.url.includes('/echo'))).toBe(true);

      // A real V8 CPU profile is attached (profiling: true).
      expect(bundle.files['profile.json'], 'no profile.json attached').toBeDefined();
      const profile = parseJson<{
        nodes: { callFrame: { functionName: string; url: string } }[];
        startTime: number;
        endTime: number;
        debugIds?: Record<string, string>;
        bugsee?: { timeOriginEpochMs: number; truncated?: true };
      }>(bundle.files['profile.json']);
      expect(Array.isArray(profile.nodes)).toBe(true);
      expect(profile.nodes.length).toBeGreaterThan(0);
      expect(typeof profile.startTime).toBe('number');

      // #621: the wall-clock anchor places the profile's last sample inside this run (node: the monotonic clock's zero is
      // boot; bun: the profile clock is already epoch, anchor ~0), and an untruncated profile carries the anchor only.
      const lastSampleMs = (profile.bugsee?.timeOriginEpochMs as number) + profile.endTime / 1000;
      expect(lastSampleMs).toBeGreaterThan(SUITE_STARTED - 1000);
      expect(lastSampleMs).toBeLessThan(Date.now() + 1000);
      expect(profile.bugsee?.truncated).toBeUndefined();
      // Frame urls are scrubbed like crash-frame files: no `file://` scheme.
      const urls = new Set(profile.nodes.map((n) => n.callFrame.url));
      for (const url of urls) expect(url.startsWith('file://')).toBe(false);
      // The stamped scenario module is joined by the EXACT url its frames carry, and only when the profile references it (which
      // frames the report's segment holds depends on which report collected it first, see the hang test below): so both outcomes
      // are asserted, never one assumed.
      const scenarioUrls = [...urls].filter((u) => u.endsWith('scenario.ts'));
      if (scenarioUrls.length === 0) {
        expect(profile.debugIds).toBeUndefined();
      } else {
        expect(Object.keys(profile.debugIds ?? {}).sort()).toEqual(scenarioUrls.sort());
        for (const id of Object.values(profile.debugIds ?? {})) {
          expect(id).toBe(E2E_SCENARIO_DEBUG_ID);
        }
      }
      for (const key of Object.keys(profile.debugIds ?? {})) expect(urls.has(key)).toBe(true);
    });

    it('the crash.json is self-describing — source_sdk routes it without the environment', () => {
      // WAVE 5.4(a). The backend picks a per-SDK crash processor. It reads `environment.sdk.type` back
      // out of the PERSISTED recording, which is a field a schema can silently drop (it did: every JS
      // crash reached the generic `managed` processor until the appserver declared the path). Worse, the
      // two documents do not travel together — on the resymbolication path crash.json comes from object
      // storage while the environment comes from a separate database read — so a crash carrying no
      // provenance of its own is unroutable whenever that environment is missing.
      //
      // Asserted on the REAL uploaded artifact, per runtime, because the value is only useful if it
      // survives assembly, zipping and upload intact.
      const err = bundles.find((b) => b.request.source.mechanism === 'programmatic');
      const bundle = err as ParsedBundle;
      expect(bundle.files['crash.json'], 'no crash.json in the bundle').toBeDefined();
      const crash = parseJson<{
        source_sdk?: string;
        source_platform?: string;
        source_arch?: string;
      }>(bundle.files['crash.json']);

      expect(crash.source_sdk).toBe('javascript');
      // The MIRROR RULE, checked across the two files in one bundle rather than against a literal: a
      // literal would still pass if both sides drifted to the same wrong value. `target.name` is the real
      // runtime this process is, so this also pins the per-runtime value end-to-end.
      expect(crash.source_platform).toBe(bundle.request.environment.platform.type);
      // ...and what it mirrors is the OS, not the runtime — bugsee-rust's conformance suite asserts the
      // same equality, and its `source_platform` is likewise an OS name.
      expect(crash.source_platform).not.toBe(target.name);
      expect(['macos', 'linux', 'windows']).toContain(crash.source_platform);
      // `source_arch` is omitted deliberately — the JS SDK reports no `hardware.arch` to mirror, and the
      // rule is that a producer emits only what its environment already states.
      expect(crash).not.toHaveProperty('source_arch');
    });

    it('delivered an AppHang report fired by the real event-loop watchdog', () => {
      const hang = bundles.find((b) => b.request.source.mechanism === 'hang');
      expect(hang, 'no AppHang bundle was delivered').toBeDefined();
      const bundle = hang as ParsedBundle;
      expect(bundle.request.summary).toBe('Main thread hang detected');
      expect(bundle.request.environment.runtime.type).toBe(target.name);
    });

    it('the AppHang bundle carries a CPU profile whose samples include the blocking frame', () => {
      // THE proof of our native-free "where is the main thread stuck" mechanism: V8 keeps sampling during
      // the stall, so the spinning function (`e2eHangSpin`) appears in the profile attached to the hang
      // report. This is what justifies NOT adopting a native stack-capture addon.
      //
      // Examined across EVERY hang bundle, not the first one delivered, and that distinction is the whole
      // fix. The watchdog reports once per hang EPISODE and re-arms when the episode ends, so a
      // CPU-starved runner produces additional, entirely genuine AppHang reports alongside the deliberate
      // spin. Each report snapshots the profiler, and snapshotting stop+restarts it — so whichever report
      // lands first takes the segment containing the spin and the others get fresh, near-empty ones.
      // `find` then picked an arbitrary member of that set.
      //
      // CI proved it rather than suggesting it: the attached profile covered 57 ms with 6 samples whose
      // busiest frames were the watchdog's own `#dispatchWorkerThreadMessage` / `post` / `emit` — a
      // segment that began AFTER the hang ended, which is precisely a second episode's report. The
      // rolling restart cannot explain a 57 ms window either: its interval is the whole recording window
      // (60 s), so a tick landing in that slot is not a coincidence worth entertaining.
      const hangs = bundles.filter((b) => b.request.source.mechanism === 'hang');
      expect(hangs.length, 'no AppHang bundle was delivered').toBeGreaterThan(0);

      const withProfile = hangs.filter((b) => b.files['profile.json'] !== undefined);
      expect(
        withProfile.length,
        // Distinct from the assertion below on purpose: "no profile at all" means the profiler was gone
        // by assembly time (look at the scenario's wait for report entry), while "profile without the
        // frame" means the segment did not cover the spin. Keeping them separate is what let the second
        // one be diagnosed from a single CI occurrence.
        `no AppHang bundle carries profile.json (was the profiler torn down before assembly?) — ${hangs.length} hang bundle(s) delivered`,
      ).toBeGreaterThan(0);

      type Profile = {
        nodes: Array<{
          id?: number;
          hitCount?: number;
          callFrame: { functionName: string; url: string };
        }>;
        debugIds?: Record<string, string>;
        startTime?: number;
        endTime?: number;
        samples?: number[];
      };
      const profiles = withProfile.map((b) => parseJson<Profile>(b.files['profile.json']));
      const blocking = profiles.some((p) =>
        p.nodes.some((n) => n.callFrame.functionName === 'e2eHangSpin'),
      );
      // #621: the profile that holds the blocking frame joins it to the scenario's debug id through the EXACT url that frame carries.
      for (const p of profiles) {
        const spinNode = p.nodes.find((n) => n.callFrame.functionName === 'e2eHangSpin');
        if (spinNode !== undefined) {
          expect(p.debugIds).toEqual({ [spinNode.callFrame.url]: E2E_SCENARIO_DEBUG_ID });
        }
      }

      // Every candidate is described on failure, so a recurrence shows whether the spin's segment went
      // somewhere else or was never recorded at all.
      const describe = (p: Profile, i: number): string => {
        const busiest = [...p.nodes]
          .sort((a, b) => (b.hitCount ?? 0) - (a.hitCount ?? 0))
          .slice(0, 6)
          .map((n) => `${n.callFrame.functionName || '(anonymous)'}:${n.hitCount ?? 0}`);
        const span =
          p.startTime !== undefined && p.endTime !== undefined
            ? `${Math.round((p.endTime - p.startTime) / 1000)}ms`
            : '?';
        return `  [${i}] window ${span}, nodes ${p.nodes.length}, samples ${p.samples?.length ?? '?'} — ${busiest.join(', ')}`;
      };
      expect(
        blocking,
        [
          `the blocking frame e2eHangSpin is in none of the ${profiles.length} AppHang profile(s)`,
          ...profiles.map(describe),
        ].join('\n'),
      ).toBe(true);
    });

    // Held by the profile, turned into frames: the AppHang report's crash.json names WHERE the loop blocked, so
    // the backend groups hangs by that frame. Asserted across every hang bundle for the reason the profile test
    // above spells out: a CPU-starved runner adds genuine extra episodes that did not see the deliberate spin.
    it('a delivered AppHang report carries a crash.json whose frames hold the blocking function', () => {
      const hangs = bundles.filter((b) => b.request.source.mechanism === 'hang');
      type Crash = {
        exception: { name: string; domain?: string; frames: Array<{ data?: { member?: string } }> };
      };
      const crashes = hangs
        .filter((b) => b.files['crash.json'] !== undefined)
        .map((b) => parseJson<Crash>(b.files['crash.json']));
      expect(
        crashes.length,
        `no AppHang bundle carries crash.json (${hangs.length} delivered)`,
      ).toBeGreaterThan(0);
      for (const crash of crashes) {
        expect(crash.exception.name).toBe('AppHang');
        expect(crash.exception.domain).toMatch(/^AppHang::(Fair|Medium|Severe)$/);
      }
      expect(
        crashes.some((c) => c.exception.frames.some((f) => f.data?.member === 'e2eHangSpin')),
        [
          `e2eHangSpin is in none of the ${crashes.length} hang crash.json(s)`,
          ...crashes.map(
            (c, i) =>
              `  [${i}] ${c.exception.domain}: ${c.exception.frames.map((f) => f.data?.member ?? '?').join(' < ') || '(no frames)'}`,
          ),
        ].join('\n'),
      ).toBe(true);
    });
  });

  describe('server scenario: node:http incoming request → per-request context', () => {
    let collector: MockCollector;
    let exitCode: number | null;
    let stderr: string;
    let bundles: ParsedBundle[];

    beforeAll(async () => {
      collector = await startMockCollector();
      const result = await runScenarioProcess(target, collector.url, 'server');
      exitCode = result.exitCode;
      stderr = result.stderr;
      bundles = parseBundles(collector);
    }, 60_000);

    afterAll(async () => {
      await collector.close();
    });

    it('the app process exits cleanly', () => {
      expect(exitCode, stderr).toBe(0);
    });

    it('the handler-raised report carries the incoming request context, correlated to the handler log', () => {
      const err = bundles.find((b) => b.request.summary === 'e2e server handler failure');
      expect(err, 'no handler error bundle was delivered').toBeDefined();
      const bundle = err as ParsedBundle;

      // The default-on node:http emit patch opened a per-request context → the report carries its id.
      const contextId = bundle.request.context_id;
      expect(
        typeof contextId,
        'report has no context_id (the emit patch did not open a context)',
      ).toBe('string');
      expect((contextId ?? '').length).toBeGreaterThan(0);

      // THE proof: the log emitted INSIDE the handler carries the SAME context_id — it ran within the
      // request's run-scoped context and the report correlated to it (no cross-request bleed).
      expect(bundle.files['logs.json'], 'no logs.json in the bundle').toBeDefined();
      const logs = parseJson<LogEntry[]>(bundle.files['logs.json']);
      const own = logs.find((l) => l.context_id === contextId);
      expect(own?.message).toContain('handling GET /orders/42');
    });
  });

  describe('multi-instance: a dead sibling process incident recovered across a shared dataDir', () => {
    let collector: MockCollector;
    let dataDir: string;
    let seed: { exitCode: number | null; stderr: string };
    let recover: { exitCode: number | null; stderr: string };
    let seedPendingBundles: number; // bundles the seed actually PERSISTED under its subtree's pending/
    let uploadsAfterSeed: number; // what the collector received during the seed phase (must be 0)

    beforeAll(async () => {
      collector = await startMockCollector();
      dataDir = mkdtempSync(join(tmpdir(), 'bugsee-mi-'));
      // Phase 1: a doomed process persists an incident to the shared dataDir then dies undelivered.
      seed = await runScenarioProcess(target, collector.url, 'multi-instance', {
        BUGSEE_E2E_DATADIR: dataDir,
        BUGSEE_E2E_PHASE: 'seed',
      });
      // The seed must have left exactly one per-instance subtree with a PERSISTED bundle in its pending/
      // queue (not just an empty dir) — that durable blob is what recovery picks up.
      const subs = readdirSync(dataDir).filter((n) => /^\d+-\d+-/.test(n));
      seedPendingBundles =
        subs.length === 1 ? readdirSync(join(dataDir, subs[0] as string, 'pending')).length : 0;
      uploadsAfterSeed = collector.uploads.length; // the seed's unreachable endpoint delivered nothing
      // Phase 2: a fresh process on the SAME dataDir recovers the dead sibling's incident.
      recover = await runScenarioProcess(target, collector.url, 'multi-instance', {
        BUGSEE_E2E_DATADIR: dataDir,
        BUGSEE_E2E_PHASE: 'recover',
      });
    }, 120_000);

    afterAll(async () => {
      await collector.close();
      rmSync(dataDir, { recursive: true, force: true });
    });

    it('the seed process dies non-zero; the recover process exits cleanly', () => {
      expect(seed.exitCode, seed.stderr).toBe(1);
      expect(recover.exitCode, recover.stderr).toBe(0);
    });

    it('the seed PERSISTED an undelivered bundle and delivered NOTHING (proves the incident must be recovered)', () => {
      expect(
        seedPendingBundles,
        `seed left no persisted bundle (${seed.stderr})`,
      ).toBeGreaterThanOrEqual(1);
      // The recover process never logs this incident itself — so if the collector got nothing in the first phase,
      // any 'e2e multi-instance incident' it later holds can ONLY have come from cross-process recovery.
      expect(uploadsAfterSeed).toBe(0);
    });

    it('a FRESH process delivers the dead sibling’s persisted incident (cross-process recovery)', () => {
      const bundles = parseBundles(collector);
      const incident = bundles.find((b) => b.request.summary === 'e2e multi-instance incident');
      expect(
        incident,
        'the dead sibling process incident was not recovered + delivered by the fresh process',
      ).toBeDefined();
      expect(incident?.request.source.mechanism).toBe('programmatic');
    });
  });

  // One incident, then several launches that are STILL offline, then one online: the collector must see
  // it ONCE. Each offline launch's scan used to replay the dead sibling's blob through the durable
  // queue, which staged a FRESH copy in the recoverer's own subtree while the retryable failure kept
  // the original too, so the incident gained one copy per offline launch (measured: 4 deliveries).
  describe('multi-instance: offline relaunches never multiply a recovered incident', () => {
    const OFFLINE_LAUNCHES = 3;
    let collector: MockCollector;
    let dataDir: string;
    const exits: Array<{ phase: string; exitCode: number | null; stderr: string }> = [];
    let uploadsWhileOffline: number;
    let pendingWhileOffline: string[][]; // staged blobs across every subtree, as `subtree/file`, after each offline launch
    // Takes a request and never answers: an upload is still in flight when an offline launch exits.
    let silent: Server;
    let attempts: number[]; // requests each offline launch made of the endpoint that never answers

    const pendingBlobs = (): string[] =>
      readdirSync(dataDir)
        .filter((n) => /^\d+-\d+-/.test(n))
        .flatMap((sub) => {
          try {
            return readdirSync(join(dataDir, sub, 'pending')).map((file) => `${sub}/${file}`);
          } catch {
            return []; // a subtree without a pending/ dir holds no blob
          }
        });

    beforeAll(async () => {
      collector = await startMockCollector();
      dataDir = mkdtempSync(join(tmpdir(), 'bugsee-mio-'));
      let requests = 0;
      silent = createServer(() => {
        requests += 1;
      });
      await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
      const silentUrl = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
      const run = async (phase: string): Promise<void> => {
        const r = await runScenarioProcess(target, collector.url, 'multi-instance', {
          BUGSEE_E2E_DATADIR: dataDir,
          BUGSEE_E2E_PHASE: phase,
          BUGSEE_E2E_OFFLINE_ENDPOINT: silentUrl,
          // the seed of this case need not sit out its retries: `dead sibling` above covers a bundle kept after they end
          BUGSEE_E2E_SEED: 'abandon',
        });
        exits.push({ phase, exitCode: r.exitCode, stderr: r.stderr });
      };
      await run('seed');
      pendingWhileOffline = [pendingBlobs()];
      attempts = [];
      for (let i = 0; i < OFFLINE_LAUNCHES; i += 1) {
        const before = requests;
        await run('offline');
        attempts.push(requests - before);
        pendingWhileOffline.push(pendingBlobs());
      }
      uploadsWhileOffline = collector.uploads.length;
      await run('recover');
    }, 300_000); // five processes

    afterAll(async () => {
      silent.closeAllConnections(); // the unanswered requests' sockets would hold the server open
      await new Promise<void>((resolve) => silent.close(() => resolve()));
      await collector.close();
      rmSync(dataDir, { recursive: true, force: true });
    });

    it('every phase ran to completion (seed + offline die non-zero by design; recover exits 0)', () => {
      expect(exits.map((e) => [e.phase, e.exitCode])).toEqual([
        ['seed', 1],
        ...Array.from({ length: OFFLINE_LAUNCHES }, () => ['offline', 1]),
        ['recover', 0],
      ]);
      expect(uploadsWhileOffline).toBe(0);
    });

    it('every offline relaunch tried to deliver the incident', () => {
      // Without this the counts below would hold just as well if the sibling scan never ran.
      expect(attempts.map((n) => n > 0)).toEqual(
        Array.from({ length: OFFLINE_LAUNCHES }, () => true),
      );
    });

    it('keeps exactly ONE staged copy of the incident, the dead seed\u2019s own, across every offline relaunch', () => {
      const [seeded] = pendingWhileOffline;
      expect(seeded).toHaveLength(1);
      expect(pendingWhileOffline).toEqual(
        Array.from({ length: OFFLINE_LAUNCHES + 1 }, () => seeded),
      );
    });

    it('delivers the incident exactly ONCE when the endpoint comes back', () => {
      const incidents = parseBundles(collector).filter(
        (b) => b.request.summary === 'e2e multi-instance incident',
      );
      expect(incidents).toHaveLength(1);
      expect(pendingBlobs()).toEqual([]); // delivered ⇒ nothing left to replay on a later launch
    });
  });

  describe('disk-recovery: a crash that beat its bundle is rebuilt from the durable capture chunks', () => {
    let collector: MockCollector;
    let dataDir: string;
    let seed: { exitCode: number | null; stderr: string };
    let recover: { exitCode: number | null; stderr: string };
    let uploadsAfterSeed: number;

    beforeAll(async () => {
      collector = await startMockCollector();
      dataDir = mkdtempSync(join(tmpdir(), 'bugsee-dr-'));
      // Phase 1: capture a breadcrumb to disk, fire an incident (marker written sync), die before assembly.
      seed = await runScenarioProcess(target, collector.url, 'disk-recovery', {
        BUGSEE_E2E_DATADIR: dataDir,
        BUGSEE_E2E_PHASE: 'seed',
      });
      uploadsAfterSeed = collector.uploads.length; // unreachable endpoint → nothing delivered live
      // Phase 2: a fresh process on the SAME dataDir rebuilds the incident from the marker + capture chunks.
      recover = await runScenarioProcess(target, collector.url, 'disk-recovery', {
        BUGSEE_E2E_DATADIR: dataDir,
        BUGSEE_E2E_PHASE: 'recover',
      });
    }, 60_000);

    afterAll(async () => {
      await collector.close();
      rmSync(dataDir, { recursive: true, force: true });
    });

    it('the seed exits before assembling/delivering anything; the recover process exits cleanly', () => {
      expect(seed.exitCode, seed.stderr).toBe(0);
      expect(recover.exitCode, recover.stderr).toBe(0);
      expect(uploadsAfterSeed).toBe(0); // proves any delivered incident came ONLY from recovery
    });

    it('rebuilds the incident bundle from the marker + disk chunks, carrying the PRE-CRASH breadcrumb', () => {
      const bundles = parseBundles(collector);
      const incident = bundles.find((b) => b.request.summary === 'e2e disk-recovery incident');
      expect(
        incident,
        `the marker-only incident was not recovered (${recover.stderr})`,
      ).toBeDefined();
      // The headline proof: capture written to disk BEFORE the crash survived and is in the recovered bundle.
      const logs = parseJson<LogEntry[]>((incident as ParsedBundle).files['logs.json']);
      expect(logs.some((l) => l.message.includes('e2e disk-recovery breadcrumb 7f3a'))).toBe(true);
    });
  });

  describe('disk-recovery: two incidents a `before` gives ONE id, then SIGKILL, are BOTH recovered', () => {
    let collector: MockCollector;
    let dataDir: string;
    let seed: { exitCode: number | null; stderr: string };
    let recover: { exitCode: number | null; stderr: string };

    beforeAll(async () => {
      collector = await startMockCollector();
      dataDir = mkdtempSync(join(tmpdir(), 'bugsee-sid-'));
      seed = await runScenarioProcess(target, collector.url, 'disk-recovery', {
        BUGSEE_E2E_DATADIR: dataDir,
        BUGSEE_E2E_PHASE: 'seed-same-id',
      });
      recover = await runScenarioProcess(target, collector.url, 'disk-recovery', {
        BUGSEE_E2E_DATADIR: dataDir,
        BUGSEE_E2E_PHASE: 'recover',
      });
    }, 60_000);

    afterAll(async () => {
      await collector.close();
      rmSync(dataDir, { recursive: true, force: true });
    });

    it('the seed is SIGKILLed; the recover process delivers both incidents, once each', () => {
      expect(seed.exitCode, seed.stderr).not.toBe(0);
      expect(recover.exitCode, recover.stderr).toBe(0);
      const summaries = parseBundles(collector)
        .map((b) => b.request.summary)
        .filter((s) => s?.startsWith('e2e same-id incident'))
        .sort();
      expect(summaries, recover.stderr).toEqual([
        'e2e same-id incident A',
        'e2e same-id incident B',
      ]);
    });
  });

  describe('worker writer: off-thread captureWriter:"worker" produces correct bundles on the real runtime', () => {
    let collector: MockCollector;
    let dataDir: string;
    let result: { exitCode: number | null; stderr: string };
    let bundles: ParsedBundle[];

    beforeAll(async () => {
      collector = await startMockCollector();
      dataDir = mkdtempSync(join(tmpdir(), 'bugsee-ww-'));
      result = await runScenarioProcess(target, collector.url, 'worker', {
        BUGSEE_E2E_DATADIR: dataDir,
      });
      bundles = parseBundles(collector);
    }, 60_000);

    afterAll(async () => {
      await collector.close();
      rmSync(dataDir, { recursive: true, force: true });
    });

    it('the app process exits cleanly', () => {
      expect(result.exitCode, result.stderr).toBe(0);
    });

    it('the off-thread-written capture round-trips into the delivered bundle (breadcrumb + burst + network)', () => {
      const err = bundles.find((b) => b.request.summary === 'e2e worker-writer failure');
      expect(err, `no worker-writer error bundle delivered (${result.stderr})`).toBeDefined();
      const bundle = err as ParsedBundle;
      expect(bundle.request.source.mechanism).toBe('programmatic');
      expect(bundle.request.environment.runtime.type).toBe(target.name);

      expect(
        bundle.files['logs.json'],
        `no logs.json in the bundle (${result.stderr})`,
      ).toBeDefined();
      const logs = parseJson<LogEntry[]>(bundle.files['logs.json']);
      // The breadcrumb written through the off-thread ring → worker → disk survived and was read back.
      expect(logs.some((l) => l.message.includes('worker-writer breadcrumb 9b2e'))).toBe(true);
      // The 100-line burst exercised the ring under real throughput; the worker drained it all to disk and
      // the snapshot (flush-and-ack first) read it back — a large majority must survive (no ring loss).
      const burst = logs.filter((l) => l.message.includes('worker-writer burst')).length;
      expect(
        burst,
        `only ${burst}/100 off-thread burst lines survived into the bundle`,
      ).toBeGreaterThanOrEqual(80);

      // The captured network request also round-tripped through the off-thread path.
      expect(bundle.files['network.json'], 'no network.json in the bundle').toBeDefined();
      const net = parseJson<NetworkEntry[]>(bundle.files['network.json']);
      expect(net.some((n) => typeof n.url === 'string' && n.url.includes('/echo'))).toBe(true);
    });
  });

  describe('propagation: cross-project trace round-trip (inbound continue → report → outbound)', () => {
    let collector: MockCollector;
    let result: { exitCode: number | null; stderr: string };
    let bundles: ParsedBundle[];

    beforeAll(async () => {
      collector = await startMockCollector();
      result = await runScenarioProcess(target, collector.url, 'propagation');
      bundles = parseBundles(collector);
    }, 60_000);

    afterAll(async () => {
      await collector.close();
    });

    it('the app process exits cleanly', () => {
      expect(result.exitCode, result.stderr).toBe(0);
    });

    it('the SAME trace id flows inbound → report → outbound (one distributed transaction)', () => {
      // (1) The handler's report carries the CONTINUED inbound trace id (continuation + report stamp).
      const report = bundles.find((b) => b.request.summary === 'e2e propagation handler failure');
      expect(report, `no propagation report delivered (${result.stderr})`).toBeDefined();
      expect((report as ParsedBundle).request.trace_id).toBe('0af7651916cd43dd8448eb211c80319c');

      // (2) The handler's OUTGOING /echo call carried the SAME trace id — the propagation decorator injected
      // it from the active per-request context, with the backend's OWN span (a child of the inbound span).
      const echo = collector.echoHeaders.find((h) => typeof h.traceparent === 'string');
      expect(echo, 'no traceparent injected on the handler’s outgoing call').toBeDefined();
      const traceparent = echo?.traceparent as string;
      expect(traceparent).toContain('0af7651916cd43dd8448eb211c80319c'); // same trace, end to end
      expect(traceparent).not.toContain('b7ad6b7169203331'); // NOT the inbound span — the backend's own span
      // (3) …and the bugsee= vendor tracestate rode along with the session-correlation id.
      expect(typeof echo?.tracestate).toBe('string');
      expect(echo?.tracestate as string).toContain('bugsee=');
    });
  });

  describe("report attributes: an HTTP error's http_* attributes reach the uploaded manifest", () => {
    let collector: MockCollector;
    let exitCode: number | null;
    let stderr: string;
    let bundles: ParsedBundle[];

    beforeAll(async () => {
      collector = await startMockCollector();
      const result = await runScenarioProcess(target, collector.url, 'report-attributes');
      exitCode = result.exitCode;
      stderr = result.stderr;
      bundles = parseBundles(collector);
    }, 60_000);

    afterAll(async () => {
      await collector.close();
    });

    it('the app process exits cleanly', () => {
      expect(exitCode, stderr).toBe(0);
    });

    it("the 503's report carries its http_* attributes over the client's global ones", () => {
      const report = bundles.find((b) => String(b.request.summary).startsWith('HTTP 503'));
      expect(
        report,
        `no HTTP 503 report: ${JSON.stringify(bundles.map((b) => b.request.summary))}`,
      ).toBeDefined();
      const manifest = parseJson<{ attrs: Record<string, unknown> }>(
        (report as ParsedBundle).files['manifest.json'],
      );
      expect(manifest.attrs).toMatchObject({
        e2e_global: 'g',
        http_status_code: 503,
        http_method: 'GET',
        http_status_text: 'Service Unavailable',
      });
      expect(String(manifest.attrs.http_url)).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/e2e-attributes\/fail$/,
      );
    });
  });

  describe('privacy: URL and body secrets never reach the uploaded bundle', () => {
    // The regression gate for the privacy fixes. The original finding was proven by reading the SDK's own
    // dataDir off disk and grepping for markers; this does the same against the delivered bundle, so a
    // future change that unwires any sanitizer fails here even if every unit test still passes.
    let collector: MockCollector;
    let exitCode: number | null;
    let stderr: string;
    let bundles: ParsedBundle[];

    beforeAll(async () => {
      collector = await startMockCollector();
      const result = await runScenarioProcess(target, collector.url, 'privacy');
      exitCode = result.exitCode;
      stderr = result.stderr;
      bundles = parseBundles(collector);
    }, 60_000);

    afterAll(async () => {
      await collector.close();
    });

    it('the app process exits cleanly', () => {
      expect(exitCode, stderr).toBe(0);
    });

    it('delivered a bundle that actually captured the probe traffic', () => {
      // Guards the whole block against passing vacuously: markers cannot leak from a bundle that holds
      // no network entries, so the absence assertions below are only meaningful once this holds.
      const probe = bundles.find((b) => b.request.summary === 'e2e privacy probe');
      expect(probe, 'no privacy probe bundle was delivered').toBeDefined();
      const network = (probe as ParsedBundle).files['network.json'];
      expect(
        network,
        'no network.json — nothing was captured, so the scan below proves nothing',
      ).toBeDefined();
      expect(strFromU8(network as Uint8Array)).toContain('/echo');
    });

    it('leaks no URL query secret, no URL userinfo credential, and no form-body password', () => {
      const probe = bundles.find((b) => b.request.summary === 'e2e privacy probe') as ParsedBundle;
      assertNoSecrets(probe, [
        'QUERYAPIKEYSECRET', // ?api_key=   — leaked to disk before the fix
        'URLUSERINFOSECRET', // user:pass@  — leaked to disk before the fix (node-only)
        'FORMPASSWORDSECRET', // urlencoded body — leaked before the fix
        'AKIAIOSFODNN7EXAMPLE', // shape-matched: no key name to match, only the pattern pass catches it
        'HEADERAUTHSECRET', // control: already redacted
        'JSONBODYSECRET', // control: already redacted
      ]);
    });

    it('redacts rather than DROPS — the non-secret query value still rides', () => {
      // A sanitizer that deleted the URL, or the whole entry, would also pass the scan above while
      // destroying the diagnostic value the capture exists for.
      const probe = bundles.find((b) => b.request.summary === 'e2e privacy probe') as ParsedBundle;
      const network = strFromU8(probe.files['network.json'] as Uint8Array);
      expect(network).toContain('QUERYPLAINVALUE'); // the non-sensitive param survived
      expect(network).toContain('api_key=%3Credacted%3E'); // and the sensitive one was replaced in place
    });
  });

  describe('crash scenario: uncaughtException → crash bundle → exit 1', () => {
    let collector: MockCollector;
    let exitCode: number | null;
    let stderr: string;
    let crash: ReportEnvelope | undefined;

    beforeAll(async () => {
      collector = await startMockCollector();
      const result = await runScenarioProcess(target, collector.url, 'crash');
      exitCode = result.exitCode;
      stderr = result.stderr;
      const first = collector.uploads[0];
      crash = first
        ? parseJson<ReportEnvelope>(
            (unzipSync(first.body) as Record<string, Uint8Array>)['request.json'],
          )
        : undefined;
    }, 30_000);

    afterAll(async () => {
      await collector.close();
    });

    it('the app exits non-zero (the SDK flushes then process.exit(1))', () => {
      expect(exitCode, stderr).toBe(1);
    });

    it('delivered a crash bundle carrying the runtime identity', () => {
      expect(crash, 'no crash bundle was delivered').toBeDefined();
      const report = crash as ReportEnvelope;
      expect(report.type).toBe('crash');
      expect(report.source.mechanism).toBe('uncaught');
      expect(report.summary).toBe('e2e uncaught crash');
      expect(report.environment.runtime.type).toBe(target.name);
    });
  });
});
