import {
  createTraceparentDecorator,
  type NetworkCapture,
  type PropagationTarget,
} from '@bugsee/capture';
import {
  type BugseeApi,
  type BugseeClient,
  ClockToken,
  getCarrier,
  type HttpTransport,
  reportGuarded,
  resolveLaunchOptions,
  SchedulerToken,
} from '@bugsee/core';
import {
  type BugseeSpanProcessor,
  createBugseeSpanProcessor,
  createOtlpTraceExporter,
} from '@bugsee/opentelemetry';
import {
  type ActiveSpanStore,
  cancelPendingStopFinalizations,
  createPerformanceSend,
  defaultSpanId,
  defaultTraceId,
  hasDeviceIdAttribute,
  PERFORMANCE_OPTION_DEFINITIONS,
  type PerformanceFacade,
  PerformanceOption,
  type PerformanceUploadMode,
  type TransactionWire,
  wirePerformance,
} from '@bugsee/performance';
import { type EnvironmentEnvelope, sanitizeLocationName } from '@bugsee/protocol';
import { normalizeTimeout } from '@bugsee/util';
import { withPerformanceFacade } from './performance-facade';

/**
 * Per-runtime root-transaction policy. The browser collects a pageload transaction (+ web-vitals); Node
 * has no pageload lifecycle, so it skips that and records a startup transaction spanning process-start →
 * launch (`startupAtMs` is the process start time).
 */
export interface UmbrellaPlatform {
  /** Collect the browser pageload transaction + web-vitals. */
  pageload: boolean;
  /** Process start time (ms) — when set, record an `app.start` startup transaction up to launch. */
  startupAtMs?: number;
}

/**
 * The internal wiring `launchCore` hands back (the browser and node launchCore produce a structurally
 * compatible value — same shared fields; each side may add its own, e.g. `activeSpanStore` below, which
 * every platform must declare but only the server fills in). Typed against runtime-neutral
 * packages only, so this shared module never imports a platform package — that is what keeps
 * `@bugsee/browser` out of the node umbrella entry's type graph.
 */
interface UmbrellaInternals {
  baseUrl: string;
  api: BugseeApi;
  transport: HttpTransport;
  getEnvironment: () => EnvironmentEnvelope;
  network: NetworkCapture;
  appVersion: string | undefined;
  appBuild: string | undefined;
  /** Persisted browser device id (undefined on Node unless the caller supplied one). */
  deviceId: string | undefined;
  onError: ((error: unknown) => void) | undefined;
  /**
   * Where the performance controller's active transaction lives. The server `launchCore` supplies a
   * per-request-context store; the browser passes `undefined` and keeps the single-slot
   * default. REQUIRED-but-nullable rather than optional: `UmbrellaInternals` is a
   * hand-maintained structural mirror of two independently declared `LaunchInternals`, and an
   * optional field let a platform omit the store with no type error — it would silently fall back to
   * the single slot, which is the defect. A required key forces every platform to state its choice.
   */
  activeSpanStore: ActiveSpanStore | undefined;
}

// The browser-only capture-source FACTORIES the browser umbrella entry injects (so this shared module
// never imports @bugsee/browser). Factories, not instances, so wire calls them ONLY when the option gate
// passes — behaviour-identical to creating them inline. Types derived from what wirePerformance accepts.
type WirePerformanceOptions = Parameters<typeof wirePerformance>[0];
export interface UmbrellaBrowserSources {
  createNavigationSource?: () => WirePerformanceOptions['navigationSource'];
  createInteractionSource?: () => NonNullable<WirePerformanceOptions['interactionSource']>;
  readMetaTraceContinuation?: () => WirePerformanceOptions['pageloadContinuation'];
  /** The location of the window the SDK is bound to (the pageload name). Absent: the host global. */
  readLocation?: () => { pathname?: string; href?: string } | undefined;
  /** The browser's masked node describer (shared sensitive-field definition) → LCP-element / CLS-node attribution. */
  describeNode?: (node: unknown) => string | undefined;
  /** The browser's mask check (same definition) — the LCP image URL is withheld for a masked element. */
  isNodeMasked?: (node: unknown) => boolean;
}

// The runtime-agnostic umbrella wiring: given a launched client + its LaunchInternals (from EITHER the
// browser or node launchCore — structurally compatible; see UmbrellaInternals), turn on the on-by-default extensions
// the bare platform packages deliberately leave out so they tree-shake: @bugsee/performance (web-vitals +
// transactions + http spans) and @bugsee/opentelemetry (produce/consume/propagation). Lives HERE, not in
// the platform packages, so a platform-only build never pulls the extensions in. The browser/node umbrella
// entries are thin callers of this.

/** The extension options the umbrella adds on top of each platform's launch options. */
export interface UmbrellaExtensionOptions {
  /** Master gate for performance capture (web-vitals + transactions). Default true. */
  performanceMonitoring?: boolean;
  /** Head sampling rate for performance transactions, 0..1. Default 1 (keep all). */
  performanceSampleRate?: number;
  /** Upload cadence: `batched` (every flush interval, the default) or `realtime` (per transaction). */
  performanceUploadMode?: PerformanceUploadMode;
  /** Batched-upload flush interval in milliseconds. Default 30000. */
  performanceFlushIntervalMs?: number;
  /** The pageload transaction name. Default the current path (`location.pathname`) or `pageload`. */
  pageName?: string;
  /** Open a `navigation` transaction per SPA route change (History/Navigation-API detection). Browser only;
   *  default `true`. Requires performance on. */
  traceNavigations?: boolean;
  /** Open a `ui.interaction` transaction per qualifying user interaction (Event Timing — the INP unit).
   *  Browser only; default `true`. Requires performance on. Only interactions slower than the threshold
   *  (40ms) qualify, and one already owned by a navigation is skipped (no double-count). */
  traceInteractions?: boolean;
  /** Capture the app's own `performance.mark()`/`measure()` entries as spans of the pageload transaction
   *  (browser only; default `true`; names starting `bugsee:` are the SDK's and never captured). */
  traceUserTiming?: boolean;
  /** Also upload each User Timing entry's `detail` (arbitrary app data). Default `false`. */
  userTimingDetail?: boolean;

  /**
   * Enable W3C `traceparent` + the `bugsee=` session tracestate propagation on outgoing requests (the
   * cross-project / Next.js / SSR story), linking the Bugsee frontend trace to the backend. The SAME
   * native option vocabulary as the `@bugsee/node` launch (one propagation path, not two). On the BROWSER
   * this is OPT-IN (off by default — same-origin propagates, cross-origin requires `tracePropagationTargets`);
   * on Node it is the `@bugsee/node` launch's own option (default on, allowlist-gated). Requires performance on.
   */
  propagateTrace?: boolean;
  /** URLs allowed to receive the trace headers — your own downstream services (string substring, RegExp, URLPattern, or a URLPattern init object; init objects need a platform `URLPattern` and are ignored (and reported) where it is missing).
   *  On the browser, cross-origin requires this (same-origin always propagates); on Node nothing propagates
   *  without it (a backend has no same-origin and must not leak its trace topology). */
  tracePropagationTargets?: ReadonlyArray<PropagationTarget>;
  /** (Browser) app origin override for same-origin detection. Default `location.origin`. */
  tracePropagationOrigin?: string;

  /**
   * OTLP/HTTP-JSON traces endpoint (e.g. `https://api.honeycomb.io/v1/traces`). When set, finished
   * performance transactions are ALSO exported here (a TEE — Bugsee still receives them), so your data
   * lands in your own OTel backend. A string (trimmed) or a `URL`; empty or whitespace means no exporter, any other
   * type is reported through `onError` and means no exporter. Requires performance on.
   */
  otelExportUrl?: string | URL;
  /** Headers for the OTLP export (e.g. `authorization`, `x-honeycomb-team`). Use lowercase keys. */
  otelExportHeaders?: Record<string, string>;
  /** OTLP resource attributes for the export (e.g. `{ 'service.name': 'web' }`). */
  otelExportResource?: Record<string, unknown>;
  /**
   * Consume the user's OpenTelemetry spans into Bugsee. With `onOtelSpanProcessor`, the umbrella hands you
   * a `SpanProcessor` to register on YOUR `TracerProvider`; consumed traces become native Bugsee
   * transactions that ride the same upload (and OTLP tee). Requires performance on.
   */
  otelConsume?: boolean;
  /** Receives the wired `SpanProcessor` (register it on your OTel `TracerProvider`). */
  onOtelSpanProcessor?: (spanProcessor: BugseeSpanProcessor) => void;
}

/** Fan a drained batch to several `send`s (Bugsee upload + OTLP export); surface any failure to onError. */
function teeSend(
  ...sends: Array<(transactions: TransactionWire[]) => Promise<void>>
): (transactions: TransactionWire[]) => Promise<void> {
  return async (transactions) => {
    const results = await Promise.allSettled(sends.map((send) => send(transactions)));
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed !== undefined) throw failed.reason; // best-effort: the batch already drained, onError logs it
  };
}

/**
 * The OTLP endpoint of `otelExportUrl`: a string (trimmed) or a `URL` object (its href). Absent, `null`, an
 * empty or whitespace-only string mean "no exporter" silently; anything else (a number, an object, ...) is reported
 * and means no exporter either, so nothing is ever posted to an address the host did not give.
 */
function resolveOtlpUrl(
  value: unknown,
  onError: ((error: unknown) => void) | undefined,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const text =
    typeof value === 'string'
      ? value
      : Object.prototype.toString.call(value) === '[object URL]'
        ? (value as { href: string }).href
        : undefined;
  if (text === undefined) {
    // a throwing or rejecting onError must not break launch
    reportGuarded(
      onError,
      new Error(
        `otelExportUrl must be a string or a URL (got ${typeof value}); no OTLP exporter is configured`,
      ),
    );
    return undefined;
  }
  const trimmed = text.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Merge `device_id` into an OTLP resource when the caller did not already set a recognized key. */
function otlpResourceWithDeviceId(
  resource: Record<string, unknown> | undefined,
  deviceId: string | undefined,
): Record<string, unknown> | undefined {
  if (deviceId === undefined || hasDeviceIdAttribute(resource)) return resource;
  return { ...resource, device_id: deviceId };
}

/**
 * The pageload transaction name: the current path where a runtime exposes one, else a stable default. The path is the
 * SANITIZED one (matrix session ids, token-shaped segments; a `file:` page is `/…/index.html`, never its directory):
 * a landing URL such as `/verify/<jwt>;jsessionid=…` must not become the transaction name verbatim.
 */
function defaultPageName(
  readLocation: (() => { pathname?: string; href?: string } | undefined) | undefined,
): string {
  let href: string | undefined;
  let pathname: string | undefined;
  try {
    const location =
      readLocation !== undefined
        ? readLocation()
        : (globalThis as { location?: { pathname?: string; href?: string } }).location;
    // Every property read is guarded too: a cross-origin or torn-down Location can throw from a getter.
    href = typeof location?.href === 'string' ? location.href : undefined;
    pathname = location?.pathname;
  } catch {
    return 'pageload'; // a torn-down window: the stable default
  }
  if (href === undefined && pathname === undefined) return 'pageload';
  return sanitizeLocationName(href, pathname ?? '/');
}

/** The carrier the launch used (read off the options: the umbrella options type does not carry it). */
const carrierOf = (options: object): object | undefined =>
  (options as { carrier?: object }).carrier;

/** Wire the on-by-default extensions onto a launched client. Returns the same client (stop() now also
 *  tears the extensions down). `internals` must be present (the caller skips this on a repeat launch). */
export function wireUmbrella<C extends BugseeClient>(
  client: C,
  internals: UmbrellaInternals,
  options: UmbrellaExtensionOptions,
  platform: UmbrellaPlatform,
  browserSources: UmbrellaBrowserSources = {},
): C & PerformanceFacade {
  // `startTransaction` / `startSpan` / `getActiveSpan` straight on the client (mobile parity). Installed
  // first so they exist even when performance is switched off, where they are no-ops.
  const facade = withPerformanceFacade(client);
  // Resolve the performance.* options the extension owns (friendly → canonical, defaults applied).
  const perf = resolveLaunchOptions(
    options as unknown as Record<string, unknown>,
    // `propagateTrace` is the BROWSER's perf-sourced propagation switch; on Node the `@bugsee/node` launch owns that
    // option (default ON, invalid => OFF) and reports it, so the umbrella must not judge it a second time with a
    // contradictory definition ("using false" while node kept propagating).
    platform.pageload
      ? PERFORMANCE_OPTION_DEFINITIONS
      : PERFORMANCE_OPTION_DEFINITIONS.filter((d) => d.friendly !== 'propagateTrace'),
    internals.onError,
  );

  const bugseeSend = createPerformanceSend({
    api: internals.api,
    transport: internals.transport,
    baseUrl: internals.baseUrl,
    getEnvironment: internals.getEnvironment,
  });
  // The OTLP instrumentation scope name is `com.bugsee.<sdk>/<providerId>`. The SDK token
  // follows telemetry.sdk.language: `webjs` on the browser, `nodejs` on the node-family runtimes
  // (node/bun both run the node umbrella entry, pageload:false). The provider here is `performance`.
  const scopeName = `com.bugsee.${platform.pageload ? 'webjs' : 'nodejs'}/performance`;
  // Produce: when an OTLP endpoint is configured, TEE the drained batch to it too (Bugsee still receives
  // it). The internal-tagged transport keeps the SDK's own export out of network capture (self-isolation).
  const otlpResource = otlpResourceWithDeviceId(options.otelExportResource, internals.deviceId);
  const otlpUrl = resolveOtlpUrl(options.otelExportUrl, internals.onError);
  const otlpSend =
    // Only a NON-EMPTY URL configures an exporter: `''` / `'   '` would post to the page's own URL.
    otlpUrl !== undefined
      ? createOtlpTraceExporter({
          transport: internals.transport,
          url: otlpUrl,
          scope: { name: scopeName },
          ...(options.otelExportHeaders !== undefined
            ? { headers: options.otelExportHeaders }
            : {}),
          ...(otlpResource !== undefined ? { resource: otlpResource } : {}),
        })
      : undefined;
  const send = otlpSend !== undefined ? teeSend(bugseeSend, otlpSend) : bugseeSend;

  // SPA navigation transactions — browser only (`platform.pageload`; Node has no History/SPA
  // navigation), opt-out via `traceNavigations: false`. The detector self-skips if the browser globals are
  // absent; wirePerformance subscribes to it (which activates it) and tears it down on stop.
  const navigationSource =
    platform.pageload && perf.options.get(PerformanceOption.TraceNavigations, true)
      ? browserSources.createNavigationSource?.()
      : undefined;

  // Interaction transactions — browser only (`platform.pageload`), opt-out via `traceInteractions:
  // false`. The Event Timing source self-skips where the API is unsupported; wirePerformance subscribes
  // (activating it) and tears it down on stop.
  const interactionSource =
    platform.pageload && perf.options.get(PerformanceOption.TraceInteractions, true)
      ? browserSources.createInteractionSource?.()
      : undefined;

  // Pageload trace continuation: on the browser, continue a server-injected `<meta name="traceparent">`
  // so the SSR request and the client pageload are one trace (a fresh root if absent/invalid).
  const pageloadContinuation = platform.pageload
    ? browserSources.readMetaTraceContinuation?.()
    : undefined;

  const wired = wirePerformance({
    client,
    pageName: options.pageName ?? defaultPageName(browserSources.readLocation),
    send,
    scheduler: client.getService(SchedulerToken),
    monitoring: perf.options.get(PerformanceOption.Monitoring, true),
    sampleRate: perf.options.get(PerformanceOption.SampleRate, 1),
    flushIntervalMs: perf.options.get(PerformanceOption.FlushIntervalMs, 30000),
    realtime:
      perf.options.get<PerformanceUploadMode>(PerformanceOption.UploadMode, 'batched') ===
      'realtime',
    pageload: platform.pageload,
    ...(carrierOf(options) !== undefined ? { carrier: carrierOf(options) as object } : {}),
    ...(browserSources.isNodeMasked !== undefined
      ? { isNodeMasked: browserSources.isNodeMasked }
      : {}),
    ...(browserSources.describeNode !== undefined
      ? { describeNode: browserSources.describeNode }
      : {}),
    networkSource: internals.network.interceptor,
    ...(platform.pageload && perf.options.get(PerformanceOption.TraceUserTiming, true)
      ? {
          userTiming: {
            includeDetail: perf.options.get(PerformanceOption.UserTimingDetail, false),
          },
        }
      : {}),
    ...(navigationSource !== undefined ? { navigationSource } : {}),
    ...(interactionSource !== undefined ? { interactionSource } : {}),
    ...(pageloadContinuation !== undefined ? { pageloadContinuation } : {}),
    ...(internals.appVersion !== undefined ? { appVersion: internals.appVersion } : {}),
    ...(internals.appBuild !== undefined ? { appBuild: internals.appBuild } : {}),
    ...(internals.deviceId !== undefined ? { deviceId: internals.deviceId } : {}),
    // Lazy: `api.sessionId` draws its random id on first read (memoized), so it is read when a transaction finishes, not when the extension is built.
    sessionId: () => internals.api.sessionId,
    ...(internals.onError !== undefined ? { onError: internals.onError } : {}),
    ...(internals.activeSpanStore !== undefined
      ? { activeSpanStore: internals.activeSpanStore }
      : {}),
  });

  // monitoring off → wirePerformance installed nothing; return the client as-is (no teardown to compose).
  if (wired === undefined) return facade;

  // Node startup transaction (the pageload analog): record an already-finished `app.start` transaction
  // spanning process-start → launch, so it uploads immediately (no pageload/hidden lifecycle on Node).
  if (platform.startupAtMs !== undefined) {
    const endTimestampMs = client.getService(ClockToken).wallNow();
    wired.recordTransaction({
      traceId: defaultTraceId(),
      spanId: defaultSpanId(), // a real root id — see TransactionWire.spanId
      name: 'app.start',
      operation: 'app.start',
      status: 'OK',
      sampled: true, // the startup transaction is always recorded + uploaded (sampled flag)
      startTimestampMs: platform.startupAtMs,
      endTimestampMs,
      durationNanos: Math.max(0, Math.round((endTimestampMs - platform.startupAtMs) * 1_000_000)),
      isSnapshot: false,
      spans: [],
    });
  }

  // Consume (opt-in): hand the user a SpanProcessor to register on their OTel TracerProvider. Consumed
  // spans are assembled into transactions (recordTransaction) and ride the same upload + OTLP tee.
  let spanProcessor: BugseeSpanProcessor | undefined;
  if (options.otelConsume === true && options.onOtelSpanProcessor !== undefined) {
    spanProcessor = createBugseeSpanProcessor({ onTransaction: wired.recordTransaction });
    options.onOtelSpanProcessor(spanProcessor);
  }

  // W3C trace-context propagation (opt-in) — register the NATIVE traceparent decorator (the shared
  // `@bugsee/capture` transformer, NOT an OTel-gated path) on the network umbrella's request-decorator
  // seam, propagating the active performance transaction's trace + the `bugsee=` session tracestate.
  // BROWSER ONLY (`platform.pageload`): on Node the `@bugsee/node` launch already wires its OWN
  // per-request-context-sourced decorator, so the umbrella must NOT double-wire. The perf-sourced one
  // stays browser-only on its own merits even though the controller's slot is now request-scoped
  // on Node: it reads whatever transaction is active rather than the request context the node decorator
  // is built on, and it is tied to the OPT-IN APM extension. Same-origin propagates by default; cross-origin only via the
  // allowlist (`tracePropagationTargets`).
  let offPropagation: (() => void) | undefined;
  if (platform.pageload && perf.options.get(PerformanceOption.PropagateTrace, false)) {
    offPropagation = internals.network.interceptor.addRequestDecorator(
      createTraceparentDecorator({
        getActiveSpan: () => client.ext('performance').getActiveSpan(),
        getBugseeState: () => ({ record: true, sessionId: internals.api.sessionId }),
        ...(options.tracePropagationTargets !== undefined
          ? { allowlist: options.tracePropagationTargets }
          : {}),
        ...(internals.onError !== undefined ? { onError: internals.onError } : {}),
        ...(options.tracePropagationOrigin !== undefined
          ? { origin: options.tracePropagationOrigin }
          : {}),
      }),
    );
  }

  // Compose teardown IN PLACE (not via a new wrapper object): `client` is the SAME object launchCore
  // already registered as the process singleton, so mutating its stop() here means the carrier singleton,
  // a repeat launch, and this return value are all one consistent client whose stop() tears the extensions
  // (performance, OTel propagation, consume) down before the core teardown.
  //
  // `flush()` is composed the same way and for the same reason: the performance uploader delivers on an
  // interval, so without this everything buffered since the last tick is lost whenever the process ends
  // first — the normal case for a serverless invocation, a CLI run, or a closing tab. The extension's
  // drain runs BEFORE the core drain so a transaction batch and the reports leave in one flush.
  const stopClient = client.stop;
  const flushClient = client.flush;
  // No guard around it: `uploader.flush()` already catches a failed batch into `onError` and drops it, so
  // a broken APM upload cannot turn a caller's flush()/stop() into a rejection and cost them the crash
  // report they were flushing. Wrapping it again here would be untestable through this seam.
  const flushExtensions = (): Promise<void> => wired.flush();
  client.flush = async (timeout?: number): Promise<boolean> => {
    await flushExtensions();
    return flushClient(timeout);
  };
  const stopWithExtensions = (timeout?: number): Promise<boolean> => {
    // Read FIRST: a carrier gone hostile throws here, before the core stop is issued or a grace wait armed (nothing is left dangling).
    const relaunching = getCarrier(carrierOf(options)).relaunching === true;
    void spanProcessor?.shutdown();
    offPropagation?.();
    // An in-flight pageload transaction (the page was not hidden yet) is finalized with the values so far
    // after a short grace period, flushed, and only then is the extension torn down. The CORE stop is
    // issued at once instead (it frees the client slot synchronously, so a launch() right after stop() builds
    // a new client — which also cancels the grace wait, see launch.ts).
    const finalizing = wired.stopWithGrace();
    if (finalizing !== undefined) {
      const coreStopped = stopClient(timeout);
      // The stop relaunch() issues: its launch comes after this stop settles, so it could never cancel the wait. Finalize now instead.
      if (relaunching) cancelPendingStopFinalizations(carrierOf(options));
      // A bounded stop(timeout) answers false at its deadline, grace period and finalize flush included. A repeat stop() gets the same
      // finalization (wired.stopWithGrace() returns its one promise) and the core's own repeat-stop answer, each within ITS timeout.
      const scheduler = client.getService(SchedulerToken);
      const deadlineMs = normalizeTimeout(timeout); // core's own reading: unbounded, or a delay a timer can hold
      const bounded =
        deadlineMs === undefined
          ? finalizing.then(() => true)
          : new Promise<boolean>((resolve) => {
              let timer: unknown;
              // A scheduler that throws on clearInterval must neither leave the answer unresolved nor surface as a rejection.
              const clearDeadline = (): void => {
                try {
                  scheduler.clearInterval(timer);
                } catch (error) {
                  internals.onError?.(error);
                }
              };
              try {
                timer = scheduler.setInterval(() => {
                  clearDeadline();
                  resolve(false);
                }, deadlineMs);
              } catch (error) {
                // A scheduler that cannot arm the deadline: no deadline (the finalize itself is bounded by the grace period).
                internals.onError?.(error);
              }
              void finalizing.then(() => {
                if (timer !== undefined) clearDeadline();
                resolve(true);
              });
            });
      return Promise.all([bounded, coreStopped]).then(
        ([finalized, drained]) => finalized && drained,
      );
    }
    return (async (): Promise<boolean> => {
      await flushExtensions();
      wired.stop();
      return stopClient(timeout);
    })();
  };
  // Every throw on the way (a carrier that went hostile after launch, a failing collector) is the returned promise's rejection, as it was
  // when stop() was `async`: never a synchronous throw out of stop().
  client.stop = (timeout?: number): Promise<boolean> => {
    try {
      return stopWithExtensions(timeout);
    } catch (error) {
      return Promise.reject(error);
    }
  };
  return facade;
}
