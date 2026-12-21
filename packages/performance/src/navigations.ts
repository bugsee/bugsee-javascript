import type { EventSubscribable } from '@bugsee/core';
import { sanitizeLocationName } from '@bugsee/protocol';
import { NAME_SOURCE_ATTRIBUTE, type PerformanceApi } from './controller';
import type { NetworkSource } from './http-spans';
import {
  createIdleTransaction,
  type IdleTimer,
  type IdleTransactionHandle,
} from './idle-transaction';
import { createSoftNavigationTracker, SOFT_NAV_MISSED_ATTRIBUTE } from './soft-navigation';
import { realWebVitalsEnv, type WebVitalsEnv } from './web-vitals/env';
import { onHidden } from './web-vitals/observe';

// Wire an (injected) navigation SOURCE to navigation transactions. Each detected
// navigation supersedes the previous one (finish it) and opens a new `navigation` transaction wrapped in
// the idle lifecycle (auto-finish on inactivity). In-flight network activity keeps the transaction alive
// (the idle timer resets), and the tab going hidden cancels it. The source is a structural abstraction
// (the @bugsee/browser navigation source, injected by the umbrella — same shape as `networkSource`), so
// @bugsee/performance owns the transaction machinery without depending on the browser tier.

/** The minimal navigation detail the wiring reads — structurally matches the browser `NavigationDetail`. */
export interface NavigationDetailLike {
  /** The destination path / adapter name → the transaction name. */
  to: string;
  navigationType: string;
  /** The absolute, unsanitized address of a built-in (`url`) navigation, when the source could read it. The name is
   *  derived from it (so a `file:` page never names itself by its directory), falling back to `to`. */
  href?: string;
  /** Provenance: `url` (built-in, raw) vs `route`/`custom` (adapter-supplied). */
  source: string;
}

/** A listenable source of navigations (the browser `NavigationSource` satisfies this). */
export type NavigationSource = EventSubscribable<{ navigate: NavigationDetailLike }>;

export interface CollectNavigationsDeps {
  source: NavigationSource;
  api: PerformanceApi;
  /** Optional network source — its activity keeps the active navigation transaction alive (the proper idle
   *  model: the idle timer resets on each request start/end, so the txn spans the navigation's actual work). */
  networkSource?: NetworkSource;
  /** Env for the hidden lifecycle (background-cancel). Default the real globals. */
  env?: WebVitalsEnv;
  /** One-shot timer forwarded to the idle transaction (tests). Default the global setTimeout/clearTimeout. */
  timer?: IdleTimer;
  /** Finish OK after this idle gap (ms). Default the idle-transaction default (1000). */
  idleTimeoutMs?: number;
  /** Hard cap (ms). Default the idle-transaction default (30000). */
  finalTimeoutMs?: number;
}

const NETWORK_STAGES = ['before', 'complete', 'error', 'abort'] as const;

export function collectNavigations(deps: CollectNavigationsDeps): () => void {
  // The single active navigation transaction (correlation-by-tagging — one current activity on the browser).
  // `undefined` after teardown, so the (un-removable) onHidden callback below safely no-ops then.
  let current: IdleTransactionHandle | undefined;
  const offs: Array<() => void> = [];
  const env = deps.env ?? realWebVitalsEnv();

  // Additive cross-check against Chrome's own soft-navigation entries (Chrome 151+; absent elsewhere -> undefined).
  // It only ADDS attributes to a transaction the detector below opened; it never opens, names or finishes one.
  const softNav = createSoftNavigationTracker(env, {
    ...(deps.timer !== undefined ? { timer: deps.timer } : {}),
    // A soft navigation the browser saw and our detector did not: stamp the running total on the open transaction
    // (when there still is one), and on every later navigation.
    onMissed: (total) => {
      // Only a still-open transaction can take it (a finished one is already serialized); the next one carries it.
      if (current?.transaction.isFinished() === false) {
        current.transaction.setAttribute(SOFT_NAV_MISSED_ATTRIBUTE, total);
      }
    },
  });
  if (softNav !== undefined) offs.push(() => softNav.dispose());

  offs.push(
    deps.source.on('navigate', (detail) => {
      current?.finishNow(); // the previous navigation/view is superseded → finish it
      // A URL-detected name is the raw location, so it runs through the shared location sanitizer (path redaction, and
      // the query a path-only fallback may still carry). An adapter-supplied `route`/`custom` name is a pattern the
      // application chose and is kept verbatim.
      const name =
        detail.source === 'url' ? sanitizeLocationName(detail.href, detail.to) : detail.to;
      const transaction = deps.api.startTransaction({ name, operation: 'navigation' });
      // Two distinct axes: `nav.source`/`nav.type` are the immutable DETECTION metadata (how the navigation
      // was detected); `bugsee.name_source` is the NAMING provenance that the naming seam
      // later mutates to 'route' on resolve — so the two-phase url→route story lives on one key.
      transaction.setAttribute('nav.source', detail.source); // detection (url / route / custom — Sentry parity)
      transaction.setAttribute('nav.type', detail.navigationType);
      transaction.setAttribute(NAME_SOURCE_ATTRIBUTE, detail.source); // naming provenance
      if (softNav !== undefined) {
        // Only a built-in (`url`) navigation has an address the browser's entry can be matched on.
        if (detail.source === 'url') softNav.noteNavigation(transaction, detail.href);
        if (softNav.missedTotal() > 0) {
          transaction.setAttribute(SOFT_NAV_MISSED_ATTRIBUTE, softNav.missedTotal());
        }
      }
      current = createIdleTransaction({
        transaction,
        ...(deps.timer !== undefined ? { timer: deps.timer } : {}),
        ...(deps.idleTimeoutMs !== undefined ? { idleTimeoutMs: deps.idleTimeoutMs } : {}),
        ...(deps.finalTimeoutMs !== undefined ? { finalTimeoutMs: deps.finalTimeoutMs } : {}),
      });
    }),
  );

  // In-flight network activity keeps the active navigation transaction alive (reset its idle timer).
  if (deps.networkSource !== undefined) {
    const keepAlive = (): void => current?.keepAlive();
    for (const stage of NETWORK_STAGES) offs.push(deps.networkSource.on(stage, keepAlive));
  }

  // The tab going hidden cancels the in-flight navigation transaction (it didn't complete in the
  // foreground). Its cleanup joins `offs`, so teardown removes the visibility listener (no leak across
  // launch/stop).
  offs.push(onHidden(env, () => current?.cancel()));

  return () => {
    for (const off of offs) off(); // unsubscribe source + network + the hidden listener
    current?.cancel(); // cancel any in-flight navigation on teardown
    current = undefined;
  };
}
