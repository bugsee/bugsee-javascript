import { asInternalClient, type BugseeClient, type Scheduler } from '@bugsee/core';
import type { ActiveSpanStore } from './active-span-store';
import { createPerformanceExtension } from './extension';
import { collectHttpSpans, type NetworkSource } from './http-spans';
import { collectInteractions, type InteractionSource } from './interactions';
import { collectNavigations, type NavigationSource } from './navigations';
import { collectPageLoadVitals, type PageLoadHandle } from './page-load';
import { createPerformanceUploader } from './performance-uploader';
import { createResourceServerTiming } from './resource-server-timing';
import { createRateSampler } from './sampling';
import type { TransactionWire } from './span';
import { realWebVitalsEnv, type WebVitalsEnv } from './web-vitals/env';

// The performance assembly — what the umbrella runs after launch() to make the extension LIVE. Gated by
// `monitoring` (performanceMonitoring): when off it does nothing (the extension tree-shakes / no observers
// installed). When on it: registers ext('performance') with a head sampler built from `sampleRate`,
// collects the page-load vitals + nav/resource/long-task spans into a pageload transaction, wires
// fetch/xhr http spans onto the active transaction (when a network source is available), and starts the
// continuous uploader (drain → `send` every flushIntervalMs). Returns a teardown, or undefined when off.

export interface WirePerformanceOptions {
  client: BugseeClient;
  /** The page name (URL/route) for the pageload transaction. */
  pageName: string;
  /** Delivers a batch (createPerformanceSend) — built by the umbrella from the client's api/transport. */
  send: (transactions: TransactionWire[]) => Promise<void>;
  scheduler: Scheduler;
  monitoring: boolean;
  sampleRate: number;
  flushIntervalMs: number;
  /** Send each transaction when it finishes (`performanceUploadMode: 'realtime'`) instead of on the tick. */
  realtime?: boolean;
  /** Collect the browser pageload transaction + web-vitals. Default true; Node sets false (no pageload
   *  lifecycle — it records its own startup transaction instead). */
  pageload?: boolean;
  /** Continue a server-injected trace on the pageload (the `<meta name="traceparent">` continuation). */
  pageloadContinuation?: { traceId: string; parentSpanId?: string; sampled?: boolean };
  /** Capture the app's User Timing marks/measures as pageload spans. Default off here (the umbrella opts in). */
  userTiming?: { includeDetail?: boolean };
  appVersion?: string;
  appBuild?: string;
  /** Stamped as `device_id` on every transaction and span unless the caller already set one. */
  deviceId?: string;
  /** Stamped as `session.id` on every transaction and span (read lazily, at finish time). */
  sessionId?: () => string;
  /** The network interceptor source for http spans (omitted → no http spans). */
  networkSource?: NetworkSource;
  /** The browser navigation source — drives `navigation` transactions per SPA route change. Omitted →
   *  none (e.g. Node, or navigation tracing off). Its activity-keepalive also reuses `networkSource`. */
  navigationSource?: NavigationSource;
  /** The browser interaction source — drives `ui.interaction` transactions per qualifying interaction
   *  (Event Timing). Omitted → none (e.g. Node, or interaction tracing off). Reuses `networkSource` for the
   *  async-tail keepalive; skips when a navigation already owns the active slot (no double-count). */
  interactionSource?: InteractionSource;
  /** Web-vitals env override (tests). Default the real globals. */
  env?: WebVitalsEnv;
  /** Masked, selector-like label for a DOM node (the browser's shared sensitive-field describer). Enables
   *  LCP-element / CLS-shifted-node attribution; omitted → those vitals carry no element names. */
  describeNode?: (node: unknown) => string | undefined;
  /** Whether a node is masked (same definition); the LCP image URL is reported only for an unmasked element. */
  isNodeMasked?: (node: unknown) => boolean;
  onError?: (error: unknown) => void;
  /**
   * Where the controller's active transaction lives. Default the process-wide single slot. A server
   * launch passes its per-request-context store (via `LaunchInternals`) so concurrent requests stay
   * isolated; the browser omits it.
   */
  activeSpanStore?: ActiveSpanStore;
  /** Grace period {@link WiredPerformance.stopWithGrace} waits before finalizing (late vitals can still land). Default {@link STOP_GRACE_MS}. */
  stopGraceMs?: number;
  /** The carrier a relaunch cancels pending stop-finalizations on ({@link cancelPendingStopFinalizations}). Default `globalThis`. */
  carrier?: object;
}

/** How long `client.stop()` lets an in-flight pageload transaction collect late vitals (LCP/CLS updates already queued) before finalizing it. */
export const STOP_GRACE_MS = 1000;

// Stop-finalizations waiting out their grace period, per carrier. A launch on the same carrier cancels them
// (finalizing at once): the stopped session's transaction is then neither lost nor finalized twice.
const pendingStopFinalizations = new WeakMap<object, Set<() => void>>();

/**
 * Cancel the grace-period wait of every pending stop-finalization on `carrier` (default `globalThis`): each
 * finalizes its transaction IMMEDIATELY (with the values so far) and flushes it through the session that
 * started it. Called by a launch, so a relaunch inside the window never lets the old session's
 * transaction linger, be lost, or be finalized a second time.
 */
export function cancelPendingStopFinalizations(carrier: object = globalThis): void {
  for (const cancel of [...(pendingStopFinalizations.get(carrier) ?? [])]) cancel();
}

export interface WiredPerformance {
  stop(): void;
  /**
   * `client.stop()`'s seam for the in-flight pageload transaction: after a grace period (cancellable by
   * {@link cancelPendingStopFinalizations}) finalize it with the values collected so far (marked
   * `terminated_early`), flush it, then tear everything down like {@link stop}. Resolves when that is
   * done. `undefined` when there is nothing to finalize (no pageload, or the page hide already did): call
   * `flush()` + `stop()` as before. Repeat calls return the same promise.
   */
  stopWithGrace(): Promise<void> | undefined;
  /**
   * Deliver everything buffered now, rather than at the next interval tick.
   *
   * The uploader's periodic drain was the ONLY delivery path, so a process that ended between ticks —
   * a serverless invocation, a CLI, a test, a closing tab — lost every transaction recorded since the
   * last one. The umbrella composes this into the client's `flush()` and `stop()`, which is where
   * callers already expect "get everything out" to mean exactly that.
   */
  flush(): Promise<void>;
  /** Buffer an already-finished transaction (e.g. the Node `app.start` startup transaction, or consumed
   *  OTel spans assembled into a transaction) into BOTH sinks — the continuous uploader AND the
   *  incident-bundle capture ring (performance.json). Externally sampled — it bypasses head sampling. */
  recordTransaction(transaction: TransactionWire): void;
}

export function wirePerformance(options: WirePerformanceOptions): WiredPerformance | undefined {
  if (!options.monitoring) return undefined;

  const extension = createPerformanceExtension({
    sampler: createRateSampler(options.sampleRate),
    ...(options.appVersion !== undefined ? { appVersion: options.appVersion } : {}),
    ...(options.appBuild !== undefined ? { appBuild: options.appBuild } : {}),
    ...(options.deviceId !== undefined ? { deviceId: options.deviceId } : {}),
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    ...(options.activeSpanStore !== undefined ? { activeSpanStore: options.activeSpanStore } : {}),
    // Same sink the uploader uses below: a store breaking its must-not-throw contract is an internal
    // error, and reporting it is the whole point of the guard (R-3).
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
  });
  extension.setup(options.client);
  const api = options.client.ext('performance');

  // The browser pageload transaction + web-vitals (default). Node opts out (`pageload: false`) — it has
  // no pageload/hidden lifecycle and records a startup transaction of its own instead.
  let offPageload: PageLoadHandle | undefined;
  if (options.pageload !== false) {
    const vitalsEnv = options.env ?? realWebVitalsEnv();
    offPageload = collectPageLoadVitals(
      {
        ...vitalsEnv,
        ...(options.describeNode !== undefined ? { describeNode: options.describeNode } : {}),
        ...(options.isNodeMasked !== undefined ? { isNodeMasked: options.isNodeMasked } : {}),
      },
      api,
      {
        name: options.pageName,
        ...(options.pageloadContinuation !== undefined
          ? { continuation: options.pageloadContinuation }
          : {}),
        ...(options.userTiming !== undefined ? { userTiming: options.userTiming } : {}),
      },
    );
  }

  let offHttp: (() => void) | undefined;
  if (options.networkSource !== undefined) {
    // Resource Timing matcher (cross-origin backend span id via serverTiming, plus the entry's diagnostic fields): browser only (the same `pageload`
    // switch that gates the other Performance-API collectors; Node has no cross-origin header redaction).
    const resourceServerTiming =
      options.pageload !== false
        ? createResourceServerTiming(options.env ?? realWebVitalsEnv(), {})
        : undefined;
    offHttp = collectHttpSpans({
      source: options.networkSource,
      getActiveSpan: () => api.getActiveSpan(),
      ...(resourceServerTiming !== undefined ? { resourceServerTiming } : {}),
    });
  }

  // SPA navigation transactions: each route change opens a `navigation` transaction (idle-finished).
  let offNav: (() => void) | undefined;
  if (options.navigationSource !== undefined) {
    offNav = collectNavigations({
      source: options.navigationSource,
      api,
      ...(options.networkSource !== undefined ? { networkSource: options.networkSource } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
  }

  // Interaction transactions: each qualifying interaction (Event Timing) opens a `ui.interaction`
  // transaction (idle-finished), skipped while a navigation owns the active slot (no double-count).
  let offInteractions: (() => void) | undefined;
  if (options.interactionSource !== undefined) {
    offInteractions = collectInteractions({
      source: options.interactionSource,
      api,
      ...(options.networkSource !== undefined ? { networkSource: options.networkSource } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
  }

  let finalizingStop = false;
  // A KILL_SDK verdict (a rejected token) landing while stop() waits out its grace period ends the right to send.
  let killed = false;
  asInternalClient(options.client).onKill?.(() => {
    killed = true;
  });
  const uploader = createPerformanceUploader({
    store: extension.store,
    send: options.send,
    scheduler: options.scheduler,
    flushIntervalMs: options.flushIntervalMs,
    ...(options.realtime === true ? { realtime: true } : {}),
    // `finalizingStop`: client.stop() freed the client first, yet the finalized pageload must still be sent.
    isActive: () => options.client.isLaunched() || (finalizingStop && !killed),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
  });
  uploader.start();

  // Each collector is torn down once, whichever of stop() / the grace finalize reaches it first.
  const stopSessionCollectors = (): void => {
    const offs = [offInteractions, offNav, offHttp];
    offInteractions = offNav = offHttp = undefined;
    for (const off of offs) {
      try {
        off?.();
      } catch (error) {
        options.onError?.(error); // a host that throws on listener removal must not break stop() or skip the rest
      }
    }
  };
  const teardown = (): void => {
    stopSessionCollectors();
    offPageload?.();
    uploader.stop();
    extension.stop();
  };
  const carrier = options.carrier ?? globalThis;
  let stopFinalization: Promise<void> | undefined;

  return {
    stop: teardown,
    stopWithGrace() {
      if (stopFinalization !== undefined) return stopFinalization;
      // Nothing to finalize; and a client that is no longer launched (killed by a rejected token) must not send again.
      if (
        offPageload === undefined ||
        !offPageload.isInFlight() ||
        !offPageload.isSampled() || // never sent: nothing worth a grace wait
        !options.client.isLaunched()
      )
        return undefined;
      const pageload = offPageload;
      // The SDK's own collectors (interactions, navigations, http spans) stop recording at once; only the pageload keeps collecting its
      // late vitals. A transaction the APPLICATION finishes on the stopped client inside the window is still sent (the window ends in
      // at most STOP_GRACE_MS, and it is the application's own data, not new SDK capture).
      stopSessionCollectors();
      // The core is already stopped, yet this pageload (and what is buffered) must still be sent.
      finalizingStop = true;
      stopFinalization = new Promise<void>((resolve) => {
        const pending = pendingStopFinalizations.get(carrier) ?? new Set<() => void>();
        pendingStopFinalizations.set(carrier, pending);
        let timer: unknown;
        let done = false;
        const finalize = (): void => {
          if (done) return; // the timer, a relaunch's cancel and a page hide can each arrive: the first wins
          done = true;
          pending.delete(finalize);
          try {
            // The scheduler has no one-shot timer: an interval that clears itself on its first tick.
            options.scheduler.clearInterval(timer);
          } catch (error) {
            options.onError?.(error);
          }
          try {
            pageload.finalizeForStop();
          } catch (error) {
            options.onError?.(error);
          }
          // flush() normally resolves (a failed batch goes to onError and is dropped); only a scheduler that throws
          // while the uploader stops itself can reject it, and stop() must settle and teardown either way.
          const settle = (): void => {
            finalizingStop = false;
            try {
              teardown();
            } catch (error) {
              options.onError?.(error); // a host API that throws on removal must not leave stop() hanging
            } finally {
              resolve();
            }
          };
          void uploader.flush().then(settle, (error: unknown) => {
            options.onError?.(error);
            settle();
          });
        };
        pending.add(finalize);
        // A page hide inside the window finalizes the transaction on its own, and the page may be leaving: send at once.
        pageload.onFinalized(finalize);
        try {
          timer = options.scheduler.setInterval(finalize, options.stopGraceMs ?? STOP_GRACE_MS);
        } catch (error) {
          // No timer, no grace period: finalize now rather than leave stop() waiting for a tick that will never come.
          options.onError?.(error);
          finalize();
        }
      });
      return stopFinalization;
    },
    flush() {
      return uploader.flush();
    },
    recordTransaction(transaction) {
      // Dual-write: the continuous uploader AND the incident-bundle capture ring (performance.json).
      extension.recordExternal(transaction);
    },
  };
}
