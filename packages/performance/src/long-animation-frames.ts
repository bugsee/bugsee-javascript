import { sanitizeLocationUrl } from '@bugsee/protocol';
import {
  ArrayIsArray,
  MathRound,
  NumberIsFinite,
  ObjectAssign,
  resolveTimeOrigin,
} from '@bugsee/util';
import type { Span } from './span';
import type { PerformanceEntryLike, WebVitalsEnv } from './web-vitals/env';
import { observe } from './web-vitals/observe';

// Long Animation Frames (Chromium / Edge 123+) → one `ui.long-animation-frame` child span per frame, carrying
// the per-script attribution (`PerformanceScriptTiming`) that a `longtask` cannot give: WHICH script blocked.
// Self-skips where the entry type is unsupported (`observe` feature-detects via supportedEntryTypes). The
// `ui.long-task` spans stay (other engines need them). Everything is bounded: frames, scripts per frame and
// string lengths; script URLs lose their query/fragment and go through the shared location sanitizer;
// an absent field is omitted rather than written as a placeholder.

export const MAX_LOAF_SPANS = 50;
export const MAX_LOAF_SCRIPTS = 5;
export const MAX_LOAF_STRING_LENGTH = 200;

interface ScriptTimingLike {
  readonly invoker?: unknown;
  readonly invokerType?: unknown;
  readonly sourceURL?: unknown;
  readonly sourceFunctionName?: unknown;
  readonly sourceCharPosition?: unknown;
  readonly duration?: unknown;
  readonly forcedStyleAndLayoutDuration?: unknown;
  readonly pauseDuration?: unknown;
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v.slice(0, MAX_LOAF_STRING_LENGTH) : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && NumberIsFinite(v) && v >= 0 ? MathRound(v) : undefined;
// Strip query/fragment, then the shared location sanitizer (credentials, file paths, blob/data payloads).
const cleanUrl = (u: string): string => sanitizeLocationUrl(u.replace(/[?#].*$/s, ''));
const url = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? str(cleanUrl(v)) : undefined;
// `invoker` is FAIL-CLOSED, as a LoAF entry carries no node reference (so a Bugsee mask cannot be checked, the rule the
// LCP / interaction labels follow): the element form `TAG#<id>.on<event>` / `TAG[src="<raw attribute>"].on<event>`
// is reduced to `TAG.on<event>` (an id or a src of a masked element must never upload; the tag is whatever precedes the first `#`/`[` (no `/`, which a URL has and a tag name cannot: custom elements may hold `-`/`.`/non-ASCII, SVG/MathML a `:`), the id/src is raw text that may hold `.`, `]` or a newline, hence the event is taken from the LAST `.on`). A bare script URL (any scheme) takes the same strip + sanitize route as `sourceURL`. Everything else
// (`window.onload`, `#document.onkeydown`, `Promise.then`, `TimerHandler:setTimeout`) is a plain name.
const ELEMENT_INVOKER = /^([^#[/]+)[#[]/;
const BARE_URL = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const invoker = (v: unknown): string | undefined => {
  if (typeof v !== 'string' || v === '') return undefined;
  const el = ELEMENT_INVOKER.exec(v);
  if (el !== null) {
    // Keep only the TAG and, from the LAST `.on`, the event: an event type may itself hold `.` / `]` (`ready.v1`), so the
    // event is not pattern-matched; with no `.on` at all, only the tag survives. Never the raw string.
    const at = v.lastIndexOf('.on');
    return str(`${el[1]}${at >= 0 ? v.slice(at) : ''}`);
  }
  return str(BARE_URL.test(v) ? cleanUrl(v) : v);
};

const scriptAttributes = (s: ScriptTimingLike): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  const set = (key: string, value: string | number | undefined): void => {
    if (value !== undefined) out[key] = value;
  };
  set('invoker', invoker(s.invoker));
  set('invoker_type', str(s.invokerType));
  set('source_url', url(s.sourceURL));
  set('source_function_name', str(s.sourceFunctionName));
  set('source_char_position', num(s.sourceCharPosition));
  set('duration', num(s.duration));
  set('forced_style_and_layout_duration', num(s.forcedStyleAndLayoutDuration));
  set('pause_duration', num(s.pauseDuration) || undefined); // 0 = no pause → omit
  return out;
};

/** A frame's window (timeline-relative ms, like `PerformanceEventTiming`) + its sanitized, capped top scripts. */
export interface LoafSummary {
  readonly startTime: number;
  readonly endTime: number;
  readonly scripts: readonly Record<string, unknown>[];
}

/** Draining the queued frames (`()`), plus `dispose()` to disconnect the observer on client.stop() (#535). */
export type LoafCollector = (() => void) & { dispose(): void };

export function collectLongAnimationFrames(
  env: WebVitalsEnv,
  /** The parent for the per-frame spans; `undefined` = summaries only (a consumer that just wants `onFrame`). */
  transaction: Span | undefined,
  /** Called for EVERY frame (even past the span cap) with the same sanitized script fields the span carries.
   *  Returning `false` means "no more frames wanted": the collector then stops doing any per-frame work. */
  onFrame?: (frame: LoafSummary) => boolean,
): LoafCollector {
  // Same `resolveTimeOrigin` reasoning as `collectLongTasks` (children nest under an epoch-stamped transaction).
  const timeOrigin = resolveTimeOrigin(env.performance);
  let count = 0;
  let done = false;
  const handle = (entries: readonly PerformanceEntryLike[]): void => {
    for (const e of entries) {
      if (done) return;
      const f = e as typeof e & {
        blockingDuration?: unknown;
        renderStart?: unknown;
        styleAndLayoutStart?: unknown;
        scripts?: unknown;
      };
      const attributes: Record<string, unknown> = {};
      const set = (key: string, value: number | undefined): void => {
        if (value !== undefined) attributes[key] = value;
      };
      set('loaf.blocking_duration', num(f.blockingDuration));
      // Offsets from the frame start (the raw values are timeline-absolute); 0 = the frame never rendered → omitted.
      const offset = (v: unknown): number | undefined =>
        typeof v === 'number' && v > 0 ? num(v - e.startTime) : undefined;
      set('loaf.render_start_ms', offset(f.renderStart));
      set('loaf.style_and_layout_start_ms', offset(f.styleAndLayoutStart));
      let topScripts: Record<string, unknown>[] = [];
      if (ArrayIsArray(f.scripts) && f.scripts.length > 0) {
        const scripts = f.scripts as ScriptTimingLike[];
        attributes['loaf.script_count'] = scripts.length;
        // The TOP scripts: longest first (stable for ties), so the culprit survives the cap.
        const dur = (s: ScriptTimingLike): number => num(s?.duration) ?? 0;
        const top = [...scripts].sort((a, b) => dur(b) - dur(a)).slice(0, MAX_LOAF_SCRIPTS);
        topScripts = top.map((s) => scriptAttributes((s ?? {}) as ScriptTimingLike));
        attributes['loaf.scripts'] = topScripts;
      }
      if (
        onFrame?.({
          startTime: e.startTime,
          endTime: e.startTime + e.duration,
          scripts: topScripts,
        }) === false
      ) {
        done = true;
        return;
      }
      if (transaction === undefined || count >= MAX_LOAF_SPANS) continue;
      count += 1;
      transaction.recordChildSpan('ui.long-animation-frame', {
        startTimestampMs: timeOrigin + e.startTime,
        endTimestampMs: timeOrigin + e.startTime + e.duration,
        attributes,
      });
    }
  };
  const observer = observe(env, 'long-animation-frame', (entries) => handle(entries));
  // Drain frames still queued (behind the observer's microtask defer) so a last-moment INP change still links.
  const flush = (): void => handle(observer?.takeRecords() ?? []);
  return ObjectAssign(flush, {
    dispose: (): void => {
      done = true;
      observer?.disconnect();
    },
  });
}
