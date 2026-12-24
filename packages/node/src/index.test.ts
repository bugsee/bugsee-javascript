import { describe, expect, it } from 'vitest';
// HttpTransport (+ its request/response option shapes) was usable internally (`launch.ts`'s
// `transport?: HttpTransport` option) but never re-exported, forcing a consumer wiring a custom
// transport into an unsafe `as never` cast to satisfy the type checker (see samples/fastify-api and
// samples/express-api's `transport: createTeeTransport() as never`). Type-only: erased at runtime, so
// this is a `tsc --noEmit` check, not a vitest one — the cast below fails to compile if the type isn't
// re-exported.
import type { HttpRequestOptions, HttpResponse, HttpTransport } from './index';
import * as publicApi from './index';

/**
 * The public export surface of `@bugsee/node`.
 *
 * TWO reasons this exists, and the second one is why it was written:
 *
 * 1. Removing or renaming anything below is a BREAKING change for consumers, and nothing else in this
 *    package would notice — every other test imports the module it is testing directly, never the
 *    barrel. This pins the surface so a rename has to be a deliberate edit here too.
 *
 * 2. Because no test loaded `src/index.ts`, the coverage gate treated it as an untested file and
 *    counted its ~19 re-export statements as uncovered — but only on CI. Locally v8 reported the file
 *    as having no executable lines at all and it passed at 100%; on a cold CI transform the same file
 *    counted, and the package failed at 96.52%. A gate that depends on transform-cache warmth is not a
 *    gate. Loading the barrel makes the file genuinely covered, identically in both environments.
 *
 * 22 other packages have a barrel no test imports; only this one carries enough re-exports to push the
 * total past the threshold. If another starts failing this way, this is the fix.
 */

/** Every VALUE the package exports (types are erased and cannot be asserted at runtime). */
const EXPECTED_EXPORTS = [
  'LifecycleEvents',
  'addReportAttachment',
  'BugseeStatus',
  'NODE_TRACE_OPTION_DEFINITIONS',
  'NodeTraceOption',
  'PROFILING_OPTION_DEFINITIONS',
  'ProfilingOption',
  'RequestContextStoreToken',
  'buildNodeEnvironment',
  'createCpuProfiler',
  'createEventLoopWatchdog',
  'createHangDetectionProvider',
  'createHttpServerInterceptor',
  'createNodeHttpInterceptor',
  'createNodeRequestContextStore',
  'createNodeSystemEventsSource',
  'createNodeSystemTraceProducers',
  'createProfilingController',
  'createRequestScopedActiveSpanStore',
  'createUncaughtExceptionProvider',
  'createUnhandledRejectionProvider',
  'defaultShouldReport',
  'evaluateHang',
  'createDeferredErrors',
  'getActiveServerSpan',
  'guarded',
  'launch',
  'launchCore',
  'getDefaultNetworkSanitizer',
  'getStatus',
  'relaunch',
  'neverThrow',
  'openServerContext',
  'openServerRequest',
  'processTrackerFor',
  'resetProcessTracker',
  'resetStorageTracker',
  'realSystemProbe',
  'reportServerThrown',
  'runServerRequest',
  'sanitizeHardwareGpu',
  'startServerSpan',
  'storageTrackerFor',
  'V8_HEAP_PRODUCER_NAME',
  'wrapFetchHandler',
] as const;

describe('@bugsee/node public export surface', () => {
  it('exports exactly the documented set — no more, no fewer', () => {
    // Both directions matter: a MISSING export breaks a consumer, and an UNINTENDED one becomes public
    // API the moment it ships, which is far harder to take back than to never publish.
    expect(Object.keys(publicApi).sort()).toEqual([...EXPECTED_EXPORTS].sort());
  });

  it('every export is actually defined — a barrel can re-export a name that no longer exists', () => {
    for (const name of EXPECTED_EXPORTS) {
      expect(publicApi[name as keyof typeof publicApi], `${name} is undefined`).toBeDefined();
    }
  });

  it('re-exports the two @bugsee/core guards the backend adapters rely on', () => {
    // These are deliberately re-exported so an adapter can guard its own pre-request work without
    // taking a direct @bugsee/core dependency (see the note in index.ts). Dropping them would push a
    // core dependency onto seven adapter packages.
    expect(typeof publicApi.guarded).toBe('function');
    expect(typeof publicApi.neverThrow).toBe('function');
  });

  it('exposes launch and launchCore as the two entry points', () => {
    expect(typeof publicApi.launch).toBe('function');
    expect(typeof publicApi.launchCore).toBe('function');
  });

  it('re-exports HttpTransport (+ its option/response shapes) so a custom transport types without a cast', () => {
    // The `as` casts require the imported types to exist; removing any re-export breaks `tsc --noEmit`.
    const transport = (async () => ({
      status: 200,
      headers: {},
      body: new Uint8Array(),
    })) as HttpTransport;
    const options = {} as HttpRequestOptions;
    const response = {} as HttpResponse;
    expect([transport, options, response]).toHaveLength(3);
  });
});
