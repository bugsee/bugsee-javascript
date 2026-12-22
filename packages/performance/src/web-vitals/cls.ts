import { ArrayIsArray, MathMax, ObjectAssign } from '@bugsee/util';
import type { PerformanceEntryLike, WebVitalsEnv } from './env';
import { bindReporter, initMetric, type Metric, THRESHOLDS } from './metric';
import { getNavigationType } from './navigation';
import { observe, onHidden } from './observe';
import type { VitalReportOptions } from './vitals';

// CLS (reimplemented from web-vitals onCLS — design reference). Sum layout-shift scores within a SESSION
// WINDOW (a new window starts when the gap since the last shift is >=1s or the window is already >=5s),
// and CLS is the value of the LARGEST window ever seen — NOT the total of all shifts. Shifts that follow
// recent user input (hadRecentInput) are dropped entirely. Finalize on hidden.

const SESSION_GAP_MS = 1000;
const SESSION_MAX_MS = 5000;

/** Most shifted nodes reported for the largest shift. */
export const MAX_CLS_SOURCES = 5;
const MAX_LABEL_LENGTH = 512;

interface RectLike {
  readonly width?: number;
  readonly height?: number;
}

interface LayoutShiftSourceLike {
  readonly node?: unknown;
  readonly previousRect?: RectLike;
  readonly currentRect?: RectLike;
}

interface LayoutShiftLike extends PerformanceEntryLike {
  readonly value: number;
  readonly hadRecentInput: boolean;
  /** Chromium only (`LayoutShiftAttribution`); absent elsewhere → no attribution. */
  readonly sources?: readonly LayoutShiftSourceLike[];
}

/** The largest single shift of the worst session window, and which nodes moved (Chromium only). */
export interface ClsAttribution {
  /** That shift's score. */
  largestShiftValue: number;
  /** That shift's `startTime`. */
  largestShiftTime: number;
  /** Masked labels of the nodes that moved in it, largest area first (at most {@link MAX_CLS_SOURCES}). */
  largestShiftSources: string[];
}

const area = (rect: RectLike | undefined): number =>
  typeof rect?.width === 'number' && typeof rect.height === 'number' ? rect.width * rect.height : 0;

// Read at OBSERVATION time and returned as plain strings: no DOM node is retained (a shifted node that
// later detaches would otherwise stay reachable). Sources whose node is gone (null) are skipped.
function describeSources(env: WebVitalsEnv, shift: LayoutShiftLike): string[] {
  const sources = shift.sources;
  if (env.describeNode === undefined || !ArrayIsArray(sources)) return [];
  const ranked = sources
    .filter((s) => s?.node != null)
    .map((s) => ({ node: s.node, size: MathMax(area(s.previousRect), area(s.currentRect)) }))
    .sort((a, b) => b.size - a.size);
  const labels: string[] = [];
  // Label in rank order and stop at the cap: a source that cannot be labelled (a Text node, a masked-away
  // empty label) must not use up one of the slots.
  for (const { node } of ranked) {
    if (labels.length >= MAX_CLS_SOURCES) break;
    try {
      const label = env.describeNode(node);
      if (typeof label === 'string' && label !== '') labels.push(label.slice(0, MAX_LABEL_LENGTH));
    } catch {
      // a hostile getter / invalid mask selector never disrupts observation
    }
  }
  return labels;
}

/** A node-free copy of the entry (the live entry's `sources` pin DOM nodes). */
const snapshot = (shift: LayoutShiftLike): PerformanceEntryLike =>
  ({
    name: shift.name,
    entryType: shift.entryType,
    startTime: shift.startTime,
    duration: shift.duration,
    value: shift.value,
    hadRecentInput: shift.hadRecentInput,
  }) as PerformanceEntryLike;

export function onCLS(
  env: WebVitalsEnv,
  callback: (metric: Metric, attribution?: ClsAttribution) => void,
  opts: VitalReportOptions = {},
): (() => void) & { finalize?: () => void } {
  // CLS starts at 0 (a shift-free page reports a good CLS of 0).
  const metric = initMetric('CLS', getNavigationType(env), 0);
  let attribution: ClsAttribution | undefined;
  const report = bindReporter(
    (m) => callback(m, attribution),
    metric,
    THRESHOLDS.CLS,
    opts.reportAllChanges,
  );
  let sessionValue = 0;
  let sessionEntries: PerformanceEntryLike[] = [];
  // The largest shift of the CURRENT window (described once, when it becomes the largest).
  let sessionLargest: { value: number; attribution: ClsAttribution } | undefined;

  const handleEntries = (entries: PerformanceEntryLike[]): void => {
    for (const entry of entries) {
      const shift = entry as LayoutShiftLike;
      if (shift.hadRecentInput) continue; // ignore shifts right after user input
      const first = sessionEntries[0];
      const last = sessionEntries[sessionEntries.length - 1];
      if (
        sessionValue &&
        first !== undefined &&
        last !== undefined &&
        entry.startTime - last.startTime < SESSION_GAP_MS &&
        entry.startTime - first.startTime < SESSION_MAX_MS
      ) {
        sessionValue += shift.value; // continue the current window
        sessionEntries.push(snapshot(shift));
      } else {
        sessionValue = shift.value; // start a new window
        sessionEntries = [snapshot(shift)];
        sessionLargest = undefined;
      }
      if (sessionLargest === undefined || shift.value > sessionLargest.value) {
        sessionLargest = {
          value: shift.value,
          attribution: {
            largestShiftValue: shift.value,
            largestShiftTime: shift.startTime,
            largestShiftSources: describeSources(env, shift),
          },
        };
      }
      // CLS = the largest window, not the running total.
      if (sessionValue > metric.value) {
        metric.value = sessionValue;
        metric.entries = sessionEntries;
        attribution = sessionLargest.attribution;
        report();
      }
    }
  };

  const observer = observe(env, 'layout-shift', handleEntries);
  if (observer === undefined) return () => {};
  const finalize = (): void => {
    handleEntries(observer.takeRecords());
    report(true);
  };
  const offHidden = onHidden(env, finalize);
  return ObjectAssign(
    () => {
      offHidden();
      observer.disconnect();
    },
    // The value so far, reported as final: what a hide does, for a `client.stop()` before the page hides.
    { finalize },
  );
}
