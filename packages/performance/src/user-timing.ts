import { bounded } from '@bugsee/core';
import { MathMax, resolveTimeOrigin } from '@bugsee/util';
import type { Span } from './span';
import type { PerformanceEntryLike, WebVitalsEnv } from './web-vitals/env';
import { observe } from './web-vitals/observe';

// The application's own User Timing (`performance.mark()` / `performance.measure()`) → child spans of the
// pageload transaction, so teams that already instrument their code get it in the trace without
// re-instrumenting through the SDK API. A `measure` is a span over its [start, start+duration] window; a
// `mark` has no duration, so it is a zero-duration span (the span model has no instant-event shape).
//
// Rakes: (1) the SDK's OWN marks/measures are excluded by a reserved name prefix (no SDK code calls
// performance.mark today; any future one MUST use the prefix); (2) `detail` is arbitrary app data and is
// NOT uploaded unless the app opts in (`userTimingDetail`), and then only bounded; (3) the count is capped
// per transaction; (4) `buffered: true` (inside `observe`) delivers entries recorded before launch.

/** Reserved name prefix of the SDK's own User Timing entries: they are never captured as app spans. */
export const SDK_USER_TIMING_PREFIX = 'bugsee:';
export const MAX_USER_TIMING_SPANS = 100;
export const MAX_USER_TIMING_NAME_LENGTH = 256;

export interface UserTimingOptions {
  /** Upload each entry's `detail` (app-supplied, arbitrary data; redacted/bounded by the extension pipeline). Default false. */
  includeDetail?: boolean;
}

interface UserTimingEntryLike extends PerformanceEntryLike {
  readonly detail?: unknown;
}

/** Observe mark + measure entries (incl. buffered pre-launch ones) onto `transaction`. Returns a stop. */
export function collectUserTiming(
  env: WebVitalsEnv,
  transaction: Span,
  options: UserTimingOptions = {},
): () => void {
  const timeOrigin = resolveTimeOrigin(env.performance);
  let count = 0;
  const record = (type: 'mark' | 'measure', entries: readonly PerformanceEntryLike[]): void => {
    for (const e of entries as UserTimingEntryLike[]) {
      if (count >= MAX_USER_TIMING_SPANS) return;
      if (e.name.startsWith(SDK_USER_TIMING_PREFIX)) continue;
      count += 1;
      // Raw, NOT pre-stringified: the extension's normalize (bound, cycle-safe) → redact (key-based, on the
      // tree) → flatten pipeline owns it, so a `{ password }` detail is redacted like any nested attribute.
      const detail = options.includeDetail === true ? e.detail : undefined;
      transaction.recordChildSpan(`user_timing.${type}`, {
        startTimestampMs: timeOrigin + e.startTime,
        endTimestampMs: timeOrigin + e.startTime + (type === 'mark' ? 0 : MathMax(0, e.duration)),
        description: bounded(e.name, MAX_USER_TIMING_NAME_LENGTH),
        ...(detail !== undefined && detail !== null
          ? { attributes: { 'user_timing.detail': detail } }
          : {}),
      });
    }
  };
  const observers = (['mark', 'measure'] as const).map((type) =>
    observe(env, type, (entries) => record(type, entries)),
  );
  return () => {
    // Drain what the engine recorded but has not delivered yet before disconnecting (an entry made a moment
    // before the page was hidden). Entries made inside the app's own later `pagehide` handler are not kept.
    observers.forEach((o, i) => {
      if (o === undefined) return;
      record(i === 0 ? 'mark' : 'measure', o.takeRecords());
      o.disconnect();
    });
  };
}
