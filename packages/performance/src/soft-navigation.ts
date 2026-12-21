import { MathMax, MathRound, NumberIsFinite } from '@bugsee/util';
import type { PerformanceEntryLike, WebVitalsEnv } from './web-vitals/env';
import { observe } from './web-vitals/observe';

// Chrome's own view of an SPA navigation (`PerformanceSoftNavigation`, Chrome 151+, still experimental), used to
// CROSS-CHECK the navigation detector (`@bugsee/browser` navigation-source, which stays the primary detector on
// every engine) and to enrich the navigation transaction it opened. It never opens, names or finishes a
// transaction. Verified against Chromium 159 (headless, Playwright): an entry carries `name` (the new URL),
// `startTime` (the triggering interaction's start), `duration` (interaction -> the first paint of the new route),
// `navigationType` (`push`/`replace`/`traverse`), `interactionId`, `navigationId`, `paintTime` and `presentationTime`.
// NOTE the paint fields are the soft navigation's FIRST contentful paint after the interaction; its LCP is a
// separate, later-final `interaction-contentful-paint` entry that this module does not read.
//
// Matching is on (normalized URL, time window); anything but exactly ONE unclaimed candidate attaches NOTHING
// (the discipline of resource-server-timing.ts: a wrong attribute is worse than a missing one):
//   * the detector fires at the history change, i.e. AFTER the interaction started and BEFORE the entry is delivered
//     (after the new route's paint; the observer callback is deferred a microtask). So a candidate navigation was
//     noted no earlier than the entry's `startTime` (minus a 50 ms clock slack) and, on the one monotonic
//     `performance.now()` clock, necessarily before the delivery: there is no upper bound to apply.
//   * entries that started before this observer did (the buffered backlog, one in flight at launch) are not ours to
//     judge.
//   * an entry with no matching navigation is a disagreement: a soft navigation our detector did not see (MISSED).
//   * only `url`-source navigations are registered: an adapter's `route`/`custom` navigation never switched the
//     browser address, so it has no address to match on.
//   * a FINISHED transaction was already serialized (a later write is lost): it vouches that the detector saw the
//     navigation, but is never written to, and as a same-address rival it makes the entry ambiguous.
//   * KNOWN LIMIT: two navigations to the same URL inside one entry's window cannot be told apart: ambiguous, so
//     nothing is attached to either.

/** The slice of a `soft-navigation` entry this module reads (every field but the base ones is optional). */
export interface SoftNavigationEntryLike extends PerformanceEntryLike {
  readonly navigationType?: unknown;
  readonly presentationTime?: unknown;
  readonly paintTime?: unknown;
}

/** Cumulative count of soft navigations the browser reported that no navigation transaction of ours matched. */
export const SOFT_NAV_MISSED_ATTRIBUTE = 'nav.soft_missed_total';

export interface SoftNavigationTracker {
  /** Register a navigation transaction the moment it opens (`href`: its absolute address, else the page's). */
  noteNavigation(
    transaction: { setAttribute(key: string, value: unknown): unknown; isFinished?(): boolean },
    href: string | undefined,
  ): void;
  /** Soft navigations reported by the browser that our detector missed, so far. */
  missedTotal(): number;
  dispose(): void;
}

export interface SoftNavigationOptions {
  /** Called with the new cumulative total each time one is counted as missed. */
  onMissed?: (total: number) => void;
}

const SLACK_MS = 50;
const MAX_NAVIGATIONS = 32;
const NAVIGATION_TYPE = /^[a-z_-]{1,16}$/;

/** Absolute, fragment-free address, or undefined when it cannot be parsed. */
function normalizeUrl(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  try {
    const URLCtor = (
      globalThis as unknown as { URL: new (u: string) => { hash: string; href: string } }
    ).URL;
    const parsed = new URLCtor(url);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return undefined;
  }
}

function pageHref(): string | undefined {
  try {
    return (globalThis as unknown as { location?: { href?: string } }).location?.href;
  } catch {
    return undefined;
  }
}

interface Nav {
  transaction: { setAttribute(key: string, value: unknown): unknown; isFinished?(): boolean };
  url: string;
  /** `performance.now()` when the detector reported it. */
  at: number;
  claimed: boolean;
}

/** `performance.now()`, or NaN when it is missing or throws: observing must never break the navigation wiring. */
function readClock(env: WebVitalsEnv): number {
  try {
    return (env.performance as { now(): number }).now();
  } catch {
    return Number.NaN;
  }
}

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && NumberIsFinite(value);

export function createSoftNavigationTracker(
  env: WebVitalsEnv,
  options: SoftNavigationOptions = {},
): SoftNavigationTracker | undefined {
  const startedAt = readClock(env);
  if (!NumberIsFinite(startedAt)) return undefined;

  // `startedAt` proved the clock exists; later reads can only fail if the host swapped it out, which `NaN` surfaces as no match.
  const clock = (): number => readClock(env);
  const navs: Nav[] = [];
  let missed = 0;
  let disposed = false;

  const enrich = (nav: Nav, entry: SoftNavigationEntryLike): void => {
    nav.claimed = true;
    const lead = nav.at - entry.startTime;
    nav.transaction.setAttribute('nav.soft_start_ms', MathRound(entry.startTime));
    nav.transaction.setAttribute('nav.soft_lead_ms', MathRound(MathMax(0, lead)));
    const paint = isNumber(entry.presentationTime) ? entry.presentationTime : entry.paintTime;
    if (isNumber(paint) && paint >= entry.startTime) {
      nav.transaction.setAttribute('nav.soft_paint_ms', MathRound(paint - entry.startTime));
    }
    const type = entry.navigationType;
    if (typeof type === 'string' && NAVIGATION_TYPE.test(type)) {
      nav.transaction.setAttribute('nav.soft_type', type);
    }
  };

  /** Settle one entry: matched (enriched), ambiguous (nothing attached) or missed (no navigation of ours). */
  const settle = (entry: SoftNavigationEntryLike, url: string): void => {
    const from = entry.startTime - SLACK_MS;
    const candidates = navs.filter((n) => !n.claimed && n.url === url && n.at >= from);
    if (candidates.length === 0) {
      missed += 1;
      options.onMissed?.(missed);
      return;
    }
    // A FINISHED transaction was already serialized (a write is lost) so it is never enriched nor a rival, but it
    // proves the detector SAW this navigation: the entry is resolved (not counted missed) without any write.
    const live = candidates.filter((n) => n.transaction.isFinished?.() !== true);
    if (live.length === 0) {
      for (const n of candidates) n.claimed = true;
      return;
    }
    // Exactly one candidate in all, and live: matched. A finished rival (an earlier navigation to the same address
    // inside the window) or several live ones make the owner unknowable: nothing is attached.
    if (candidates.length === 1) enrich(live[0] as Nav, entry);
  };

  const observer = observe(env, 'soft-navigation', (entries) => {
    if (disposed) return;
    for (const raw of entries as SoftNavigationEntryLike[]) {
      if (!isNumber(raw.startTime)) continue;
      // Started before we were watching (its navigation predates the detector): not ours to judge.
      if (raw.startTime < (startedAt as number)) continue;
      const url = normalizeUrl(raw.name);
      if (url !== undefined) settle(raw, url);
    }
  });
  if (observer === undefined) return undefined;

  return {
    noteNavigation(transaction, href) {
      const at = clock();
      const url = normalizeUrl(href ?? pageHref());
      if (url === undefined) return; // (a non-finite clock reading never falls inside a window)
      navs.push({ transaction, url, at, claimed: false });
      if (navs.length > MAX_NAVIGATIONS) navs.shift();
    },
    missedTotal: () => missed,
    dispose() {
      disposed = true;
      observer.disconnect();
      navs.length = 0;
    },
  };
}
