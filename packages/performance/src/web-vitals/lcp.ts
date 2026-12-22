import { sanitizeUrl } from '@bugsee/protocol';
import { MathMax, MathMin, ObjectAssign } from '@bugsee/util';
import type { DomEventLike, PerformanceEntryLike, WebVitalsEnv } from './env';
import { bindReporter, initMetric, type Metric, THRESHOLDS } from './metric';
import { getActivationStart, getNavigationEntry, getNavigationType } from './navigation';
import { observe, onHidden } from './observe';
import { createVisibilityWatcher } from './visibility';
import type { VitalReportOptions } from './vitals';

// LCP (reimplemented from web-vitals onLCP — design reference). Observe `largest-contentful-paint`; the
// candidate is the LAST entry (it can change many times — only the final one matters). Finalize on the
// FIRST of: a trusted keydown, a trusted click, or the page becoming hidden — draining takeRecords()
// first so an entry delivered in the same task isn't lost. Scroll is deliberately NOT a stop signal (it
// can be generated programmatically). Gated by the visibility watcher (drop a candidate after first hide).

const STOP_EVENTS = ['keydown', 'click'] as const;

/** Longest URL / element label kept (UTF-16 units) so a hostile page cannot bloat the attribute. */
const MAX_LABEL_LENGTH = 512;

/** What produced the LCP: the element, its image URL and size, and the four LCP sub-parts (ms). */
export interface LcpAttribution {
  /** Masked, selector-like label of the LCP element (`describeNode`); absent when none / not describable. */
  element?: string;
  /** The LCP resource URL, sanitized (secrets in query/userinfo redacted). Absent for a text LCP. */
  url?: string;
  /** The element's rendered area in px². */
  size?: number;
  /** Time to first byte (navigation responseStart, minus activationStart). */
  timeToFirstByte?: number;
  /** TTFB until the LCP resource started loading (0 for a text LCP). */
  resourceLoadDelay?: number;
  /** Duration of the LCP resource load (0 for a text LCP). */
  resourceLoadDuration?: number;
  /** End of the LCP resource load (or TTFB) until the element rendered. */
  elementRenderDelay?: number;
}

interface LcpEntryLike extends PerformanceEntryLike {
  readonly element?: unknown;
  readonly url?: unknown;
  readonly size?: unknown;
}

interface ResourceEntryLike extends PerformanceEntryLike {
  readonly requestStart?: number;
  readonly responseEnd?: number;
}

const cap = (text: string): string =>
  text.length > MAX_LABEL_LENGTH ? text.slice(0, MAX_LABEL_LENGTH) : text;

function isUnmasked(env: WebVitalsEnv, element: unknown): boolean {
  try {
    return env.isNodeMasked !== undefined && env.isNodeMasked(element) === false;
  } catch {
    return false;
  }
}

// Read at OBSERVATION time and returned as plain values: the DOM node itself is never retained (a detached
// LCP element would otherwise stay reachable for the page's lifetime).
function attribute(
  env: WebVitalsEnv,
  entry: LcpEntryLike,
  activationStart: number,
): LcpAttribution {
  const out: LcpAttribution = {};
  const element = entry.element;
  if (element != null && env.describeNode !== undefined) {
    let label: string | undefined;
    try {
      label = env.describeNode(element);
    } catch {
      label = undefined; // a hostile getter / invalid mask selector never disrupts observation
    }
    if (typeof label === 'string' && label !== '') out.element = cap(label);
  }
  const url = typeof entry.url === 'string' && entry.url !== '' ? entry.url : undefined;
  // The URL is withheld unless the element is KNOWN to be unmasked (fail closed): `sanitizeUrl` only redacts
  // secret-looking pairs, not a path / value that identifies what a masked element shows.
  if (url !== undefined && element != null && isUnmasked(env, element)) {
    out.url = cap(sanitizeUrl(url));
  }
  if (typeof entry.size === 'number' && entry.size >= 0) out.size = entry.size;

  const navResponseStart = getNavigationEntry(env)?.responseStart;
  // Same validity rule as onTTFB (responseStart 0 / not-yet-elapsed is not a measurement): else no sub-parts.
  const now = env.performance?.now() ?? 0;
  if (typeof navResponseStart !== 'number' || navResponseStart <= 0 || navResponseStart >= now)
    return out;
  // A variant of the web-vitals attribution algorithm (it takes the LAST matching request that began before
  // the render, and also caps ttfb / load start): every boundary is clamped to be >= the previous one and <= the LCP
  // value (a resource can keep downloading after the element rendered), so the four parts add up to it.
  const value = MathMax(entry.startTime - activationStart, 0);
  const ttfb = MathMin(MathMax(navResponseStart - activationStart, 0), value);
  let resource: ResourceEntryLike | undefined;
  if (url !== undefined) {
    // The LAST request for this url that began no later than the render (a preload + refetch, or a reload of
    // the same url after LCP, must not be picked).
    const all = env.performance?.getEntriesByType('resource') as ResourceEntryLike[] | undefined;
    for (const r of all ?? []) {
      if (r.name === url && r.startTime <= entry.startTime) resource = r;
    }
  }
  const loadStart = MathMin(
    value,
    MathMax(
      ttfb,
      resource !== undefined
        ? MathMax((resource.requestStart || resource.startTime) - activationStart, 0)
        : 0,
    ),
  );
  const responseEnd = MathMin(
    value,
    MathMax(
      loadStart,
      resource !== undefined && typeof resource.responseEnd === 'number'
        ? resource.responseEnd - activationStart
        : 0,
    ),
  );
  out.timeToFirstByte = ttfb;
  out.resourceLoadDelay = loadStart - ttfb;
  out.resourceLoadDuration = responseEnd - loadStart;
  out.elementRenderDelay = value - responseEnd;
  return out;
}

/** A node-free copy of the entry for `metric.entries` (the live entry pins its `element`). */
const snapshot = (entry: LcpEntryLike): PerformanceEntryLike => ({
  name: entry.name,
  entryType: entry.entryType,
  startTime: entry.startTime,
  duration: entry.duration,
});

const runOnce = (fn: () => void): (() => void) => {
  let called = false;
  return () => {
    if (!called) {
      called = true;
      fn();
    }
  };
};

export function onLCP(
  env: WebVitalsEnv,
  callback: (metric: Metric, attribution?: LcpAttribution) => void,
  opts: VitalReportOptions = {},
): (() => void) & { finalize?: () => void } {
  const watcher = createVisibilityWatcher(env);
  const metric = initMetric('LCP', getNavigationType(env));
  let attribution: LcpAttribution | undefined;
  const report = bindReporter(
    (m) => callback(m, attribution),
    metric,
    THRESHOLDS.LCP,
    opts.reportAllChanges,
  );
  const activationStart = getActivationStart(env);

  const handleEntries = (entries: PerformanceEntryLike[]): void => {
    // Last-entry-wins (process all only when streaming every change).
    const candidates = opts.reportAllChanges ? entries : entries.slice(-1);
    for (const entry of candidates) {
      if (entry.startTime < watcher.firstHiddenTime) {
        metric.value = MathMax(entry.startTime - activationStart, 0);
        metric.entries = [snapshot(entry)];
        attribution = attribute(env, entry, activationStart);
        report();
      }
    }
  };

  const observer = observe(env, 'largest-contentful-paint', handleEntries);
  if (observer === undefined) return () => watcher.dispose();

  const finalize = runOnce(() => {
    handleEntries(observer.takeRecords()); // drain any pending entry before reporting
    observer.disconnect();
    report(true);
  });

  const offs: Array<() => void> = [];
  for (const type of STOP_EVENTS) {
    const onStop = (event: DomEventLike): void => {
      if (event.isTrusted === true) finalize();
    };
    env.window?.addEventListener(type, onStop, { capture: true, once: true });
    offs.push(() => env.window?.removeEventListener?.(type, onStop, { capture: true }));
  }
  offs.push(onHidden(env, finalize));
  return ObjectAssign(
    () => {
      for (const off of offs) off();
      watcher.dispose();
      observer.disconnect();
    },
    // The value so far, reported as final (what a stop event or a hide does) for a `client.stop()` before either.
    { finalize },
  );
}
