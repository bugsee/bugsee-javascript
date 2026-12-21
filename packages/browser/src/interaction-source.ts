import {
  type BlackoutGate,
  BUGSEE_BLOCK_SELECTOR,
  BUGSEE_MASK_SELECTOR,
  type Interceptor,
  InterceptorBase,
  RRWEB_MARKER_SELECTOR,
} from '@bugsee/core';
import { aggregateInteractionTiming } from '@bugsee/util';
import { componentNameFromElement } from './component-name';
import { describeTarget } from './input-source';

// The browser INTERACTION SOURCE — an extensible, listenable source of
// discrete user interactions derived from the Event Timing API. A `PerformanceObserver({type:'event'})`
// observes pointer/keyboard events; events of one interaction share an `interactionId` (the INP unit), so
// we emit ONE `interact` per interaction whose latency passes the threshold. @bugsee/performance turns
// each into a short `ui.interaction` transaction (its async tail captured by the idle/activity window).
// Self-skips when the Event Timing API is unsupported (older Firefox/Safari). Observe-only: the target
// read goes through `describeTarget` (its own try/catch) and the entry fields are plain values, so the
// async observer callback can never disrupt the application (the interaction already happened).

/** A discrete user interaction (the INP unit), emitted once per `interactionId`. */
export interface InteractionDetail {
  /** The Event Timing entry name — the interaction modality ('click' | 'keydown' | 'pointerup' | …). */
  interactionType: string;
  /** A PII-safe selector label for the target (`describeTarget` — e.g. 'button#submit'); omitted when
   *  the target is gone/not an element. A masked target collapses to its tag only. */
  target?: string;
  /** The nearest annotated component name for the target (`data-bugsee-component`); omitted when the
   *  app is not annotated (no build plugin) or the target has no annotated ancestor. */
  component?: string;
  /** The interaction latency (ms) — the Event Timing entry duration (the INP contribution). */
  duration: number;
  /** The Event Timing `interactionId` (groups one interaction's events; used to dedupe). */
  interactionId: number;
  /** The interaction's aggregate Event Timing window (ms) — inputs of the INP sub-part split computed in
   *  @bugsee/performance: earliest `startTime`, latest `startTime + duration` (`endTime`), earliest
   *  `processingStart`, latest `processingEnd`. Omitted when no entry carries usable timestamps. Describes the
   *  interaction's LONGEST same-frame entries, whereas `interactionType`/`duration` are the first entry's
   *  (pre-existing fields), so the parts need not sum to `duration`. */
  startTime?: number;
  endTime?: number;
  processingStart?: number;
  processingEnd?: number;
}

/** The interaction source: a listenable `interact` emitter (a framework adapter can subscribe to refine). */
export type InteractionSource = Interceptor<{ interact: InteractionDetail }>;

interface EventTimingEntryLike {
  readonly name: string;
  readonly duration: number;
  readonly startTime?: number;
  readonly processingStart?: number;
  readonly processingEnd?: number;
  readonly interactionId?: number;
  readonly target?: unknown;
}
interface PerformanceObserverEntryListLike {
  getEntries(): EventTimingEntryLike[];
}
interface PerformanceObserverLike {
  observe(options: { type: string; buffered?: boolean; durationThreshold?: number }): void;
  disconnect(): void;
}
interface PerformanceObserverCtorLike {
  new (callback: (list: PerformanceObserverEntryListLike) => void): PerformanceObserverLike;
  readonly supportedEntryTypes?: readonly string[];
}

/** Injected configuration (defaults read the real global PerformanceObserver / mask attribute). */
export interface InteractionEnv {
  /** The PerformanceObserver constructor; default the global (absent/unsupported → self-skip). */
  PerformanceObserver?: PerformanceObserverCtorLike;
  /** Minimum interaction latency (ms) to emit. Default 40 (INP-aligned — only meaningful interactions). */
  durationThreshold?: number;
  /** Mask selector forwarded to `describeTarget`. Default `[data-bugsee-hidden]`. */
  maskSelector?: string;
  /**
   * Blackout gate: interactions are interaction capture, so none is emitted while it is active AND none
   * whose event time falls inside a past blackout span (Event Timing entries are delivered LATE — often
   * after the blackout ended — so delivery time alone would let a blacked-out click through).
   */
  blackout?: BlackoutGate;
  /** The clock Event Timing `startTime`s are measured on (`performance.now()`); default the global one. */
  now?: () => number;
}

/** A blackout span on the Event Timing clock; `end` is `Infinity` while it is still open. */
interface BlackoutSpan {
  start: number;
  end: number;
}
// Event Timing entries are delivered within seconds; a span older than this can no longer matter.
const SPAN_RETENTION_MS = 5 * 60_000;
const MAX_SPANS = 64;

const DEFAULT_DURATION_THRESHOLD = 40;
export const DEFAULT_MASK = '[data-bugsee-hidden]';

/** A PII-safe label for the interaction target: the one-level selector, else the (masked) tag, else none.
 *  Observe-only: `describeTarget` reaches `Element.closest(maskSelector)`, which THROWS on an
 *  app-supplied invalid CSS selector — swallow it so the observer callback never surfaces an error. */
export const targetLabel = (node: unknown, mask: string = DEFAULT_MASK): string | undefined => {
  try {
    const desc = describeTarget(node, mask);
    return desc.selector ?? desc.tag; // masked → tag only (no selector); non-element → both undefined
  } catch {
    return undefined; // a hostile getter / invalid maskSelector must never disrupt observation
  }
};

const REPLAY_MASK_MARKERS = `${BUGSEE_BLOCK_SELECTOR},${BUGSEE_MASK_SELECTOR},${RRWEB_MARKER_SELECTOR}`;

/** Whether the node is masked: a sensitive field (the shared definition), a `[data-bugsee-hidden]` subtree, or
 *  under replay's `.bugsee-block` / `.bugsee-mask` markers or rrweb's `.rr-block` / `.rr-mask` classes.
 *  FAILS CLOSED: a describer that throws (invalid mask selector, hostile getter) reads as masked. */
export const isMaskedTarget = (node: unknown, mask: string = DEFAULT_MASK): boolean => {
  try {
    const desc = describeTarget(node, mask);
    // Not an element at all (no tag) cannot be shown to be unmasked → fail closed too.
    if (desc.masked === true || desc.tag === undefined) return true;
    // Replay's namespaced opt-in markers: an element the app marked to be blocked / masked in the recording
    // must not have its identifying data (an image URL) uploaded either.
    const el = node as { closest?: (selector: string) => unknown } | null | undefined;
    return typeof el?.closest === 'function' && el.closest(REPLAY_MASK_MARKERS) != null;
  } catch {
    return true;
  }
};

/** A PII-safe label for ANY node-describing consumer (web-vitals attribution): the selector hint for an
 *  unmasked element, the BARE TAG for a masked one (so an id / class of a hidden element never uploads). */
export const describeNodeLabel = (
  node: unknown,
  mask: string = DEFAULT_MASK,
): string | undefined => {
  if (!isMaskedTarget(node, mask)) return targetLabel(node, mask);
  try {
    return describeTarget(node, mask).tag;
  } catch {
    return undefined;
  }
};

class BrowserInteractionSource extends InterceptorBase<{ interact: InteractionDetail }> {
  readonly name = 'browser-interaction';
  readonly #Ctor: PerformanceObserverCtorLike | undefined;
  readonly #threshold: number;
  readonly #mask: string;
  readonly #blackout: BlackoutGate | undefined;
  readonly #now: () => number;
  readonly #spans: BlackoutSpan[] = [];
  #observer: PerformanceObserverLike | undefined;
  // Dedupe by the monotonic interactionId high-water mark: Event Timing entries arrive in startTime order
  // and interactionId increases per interaction, so emitting only for ids ABOVE the mark yields exactly
  // one `interact` per interaction. A rare out-of-order batch would SKIP (never duplicate) an interaction
  // — acceptable for a best-effort UX signal (the INP web-vital still records it). id 0 (non-interaction
  // events) is always ≤ the mark, so it is naturally ignored.
  #maxSeenId = 0;

  constructor(env: InteractionEnv) {
    super();
    this.#Ctor = env.PerformanceObserver;
    this.#threshold = env.durationThreshold ?? DEFAULT_DURATION_THRESHOLD;
    this.#mask = env.maskSelector ?? DEFAULT_MASK;
    this.#blackout = env.blackout;
    this.#now = env.now ?? (() => g.performance?.now() ?? 0);
    if (env.blackout !== undefined) {
      // Track the spans from construction (the client's lifetime), not from first subscription: a blackout
      // that began and ended before anyone subscribed must still hide its buffered entries. A blackout
      // already in force opens a span reaching back to the start of the timeline, 0 (fail closed).
      if (env.blackout.isActive()) {
        this.#spans.push({ start: 0, end: Number.POSITIVE_INFINITY });
      }
      env.blackout.onChange((active) => this.#onBlackout(active));
    }
  }

  #onBlackout(active: boolean): void {
    const now = this.#now();
    if (active) {
      this.#spans.push({ start: now, end: Number.POSITIVE_INFINITY });
    } else {
      const open = this.#spans.at(-1);
      if (open !== undefined) {
        open.end = now;
      }
    }
    // Bound the memory: drop spans too old to matter, then the oldest beyond the cap.
    while (
      this.#spans.length > 0 &&
      ((this.#spans[0] as BlackoutSpan).end < now - SPAN_RETENTION_MS ||
        this.#spans.length > MAX_SPANS)
    ) {
      this.#spans.shift();
    }
  }

  /** Whether the interaction [startTime, startTime + duration] overlaps any blackout span. */
  #inBlackoutSpan(entry: EventTimingEntryLike): boolean {
    const start = entry.startTime;
    if (typeof start !== 'number') {
      return false; // no event time to judge (the delivery-time gate still applies)
    }
    const end = start + entry.duration;
    return this.#spans.some((span) => start <= span.end && end >= span.start);
  }

  #onEntries(entries: EventTimingEntryLike[]): void {
    for (const entry of entries) {
      const id = entry.interactionId ?? 0;
      if (id <= this.#maxSeenId) continue; // a non-interaction (id 0) or an already-seen interaction
      this.#maxSeenId = id;
      // Blackout: the id is still consumed above, so a buffered entry cannot be replayed after it ends.
      if (this.#blackout?.isActive() === true || this.#inBlackoutSpan(entry)) continue;
      const target = targetLabel(entry.target, this.#mask);
      const component = componentNameFromElement(entry.target); // nearest data-bugsee-component
      // The sub-part window merges the interaction's same-frame entries in THIS batch (pointerdown/up/click
      // usually share a paint and a delivery): one entry alone would book later handlers as presentation.
      // Best effort — an entry delivered in a later batch cannot revise the already-emitted interaction.
      const timing = aggregateInteractionTiming(
        entries.filter((e) => (e.interactionId ?? 0) === id && !this.#inBlackoutSpan(e)),
      );
      this.emit('interact', {
        interactionType: entry.name,
        ...(target !== undefined ? { target } : {}),
        ...(component !== undefined ? { component } : {}),
        duration: entry.duration,
        interactionId: id,
        ...timing,
      });
    }
  }

  protected onActivate(): void {
    const Ctor = this.#Ctor;
    if (Ctor?.supportedEntryTypes === undefined || !Ctor.supportedEntryTypes.includes('event')) {
      return; // Event Timing API unsupported → self-skip
    }
    try {
      this.#observer = new Ctor((list) => this.#onEntries(list.getEntries()));
      this.#observer.observe({ type: 'event', buffered: true, durationThreshold: this.#threshold });
    } catch {
      this.#observer = undefined; // a disallowed observe → no-op (the source stays inert)
    }
  }

  protected override onDeactivate(): void {
    this.#observer?.disconnect();
    this.#observer = undefined;
  }
}

const g = globalThis as unknown as {
  PerformanceObserver?: PerformanceObserverCtorLike;
  performance?: { now(): number };
};

/** Build the interaction source over the real Event Timing API (overridable / absent → self-skip). */
export function createBrowserInteractionSource(env: InteractionEnv = {}): InteractionSource {
  return new BrowserInteractionSource({
    PerformanceObserver: env.PerformanceObserver ?? g.PerformanceObserver,
    ...(env.durationThreshold !== undefined ? { durationThreshold: env.durationThreshold } : {}),
    ...(env.maskSelector !== undefined ? { maskSelector: env.maskSelector } : {}),
    ...(env.blackout !== undefined ? { blackout: env.blackout } : {}),
    ...(env.now !== undefined ? { now: env.now } : {}),
  });
}
