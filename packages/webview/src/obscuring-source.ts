import {
  coverSensitiveLatch,
  isInsideLatchedSensitiveInput,
  latchSensitiveInput,
  latchSensitiveReplacements,
  latchSensitiveTypeFlip,
  listLength,
  SENSITIVE_INPUT_MATCHERS,
  type SensitiveLatchCover,
} from '@bugsee/core';
import { JSONStringify, MathMax, ObjectFreeze } from '@bugsee/util';
import {
  body,
  documentElement,
  head,
  MapCtor,
  queryAll,
  readyState,
  rectOf,
  SetCtor,
  setHas,
} from './dom-reads';
import type { SecureArea } from './protocol';
import { createSecureWatch } from './secure-watch';
import {
  getShadowTracker,
  type QueryRoot,
  type RectElement,
  type ShadowTracker,
} from './shadow-roots';

// The obscuring source — the WebView-specific capability that lets the
// advanced SDK fully REPLACE the legacy inject-script. JS cannot redact native-rendered pixels, so it streams
// the viewport rects of sensitive elements + native masks them in its captured frames. Ported from the legacy
// `hidden-view` interceptor, but READ-ONLY: the legacy auto-added a `.bugsee-hide` class to password/cc inputs
// (a DOM mutation); we instead just MATCH those inputs, never mutating the embedded app's DOM ("interceptors
// must not alter app behavior"). Secured = secure INPUTS (`type=password` / `autocomplete*="cc-"` → `text`) +
// explicitly `.bugsee-hide`-marked elements (`hidden`). A secure input is LATCHED once seen (below), so a
// show-password toggle that flips its `type` does not unmask it. Change-tracked via MutationObserver + window
// scroll/resize/orientation + document focus/blur; `snapshot()` reads the current set on demand (native calls it
// synchronously at frame-capture time).

/**
 * Secure INPUT fields auto-masked by default. `:not(.bugsee-show)` honors the legacy opt-out — an app may
 * mark such a field `.bugsee-show` to keep it visible in the capture.
 *
 * This is the NATIVE-side masking floor: these rects are what native paints over in its captured video
 * frames, so anything missing here is legible in the recording. It used to be a hand-kept COPY of
 * `@bugsee/replay`'s list, and it had drifted badly behind it — carrying only `type=password` and
 * `autocomplete*="cc-"`, with no ` i` flag, so an `autocomplete="CC-NUMBER"` card field was visible in the
 * native frames while replay masked it. There is now ONE list, in `@bugsee/core`; this module only shapes
 * it, prefixing each attribute matcher with `input` (the obscuring source hit-tests form controls, not
 * arbitrary nodes).
 */
const SECURE_INPUT_MATCHERS = SENSITIVE_INPUT_MATCHERS.map((m) => `input${m}`);

export const SECURE_INPUT_SELECTOR = SECURE_INPUT_MATCHERS.map(
  (m) => `${m}:not(.bugsee-show)`,
).join(', ');
/** Inputs that are NOT opted out: the candidates for the latch (see below). */
const LATCH_CANDIDATE_SELECTOR = 'input:not(.bugsee-show)';
// The show-password LATCH itself lives in `@bugsee/core` (`latchSensitiveInput` / `isInsideLatchedSensitiveInput` /
// `latchSensitiveTypeFlip`), shared with the browser input/breadcrumb sources and replay. The selector above
// matches LIVE attributes only, so a "show password" toggle (`type=password` to `text`) made the field stop
// matching; an input that has matched once stays secure (area and `focused` flag) until `.bugsee-show` is set.
// Per realm: the full script and the sub-frame script each carry their own copy of the set, as they do of the source.
/** What takes input, for the head-batch shortcut: a form-associated control or a contenteditable host (#848). */
const CONTROL_SELECTOR = 'input, textarea, select, [contenteditable]';
/** Elements an app/integrator explicitly marks to mask. */
const HIDE_SELECTOR = '.bugsee-hide';
// The events that can move/add/remove a secure area. `load` (window) matters for COMPOSITION: when the frame
// tree finishes loading, a recompute re-bubbles a static sub-frame's rects up — so a deep static child that
// bubbled on its own start() before its parent's `message` listener was attached is not lost (legacy parity:
// the legacy `hidden-view` re-ran on `load`/`DOMContentLoaded` for exactly this).
const WINDOW_EVENTS = ['scroll', 'resize', 'orientationchange', 'load'] as const;
const DOCUMENT_EVENTS = ['focus', 'blur'] as const;
// Layout that changes with no DOM mutation: CSS transitions and animations move a secure field's rect for a
// while and fire only these. `*run` / `*start` open a sampling window, `*end` / `*cancel` close it.
const MOTION_STARTS = ['transitionrun', 'animationstart'] as const;
const MOTION_ENDS = [
  'transitionend',
  'transitioncancel',
  'animationend',
  'animationcancel',
] as const;
/** Cost bounds for the freshness triggers (ResizeObserver, fonts, motion, backstop): all coalesce into one recompute
 *  at most every `SAMPLE_MS`, and only a CHANGED set is posted. A motion window never samples longer than
 *  `MOTION_CAP_MS` past the last start event, so a lost end event cannot keep a timer alive. */
const SAMPLE_MS = 100;
const MOTION_CAP_MS = 5000;
/** How often a document that is still parsing is swept for new shadow roots: about the longest a field in a root the
 *  parser attaches stays bare. A sweep of 30,000 elements takes about 5 ms on a slow phone's worth of CPU. */
const PARSE_MS = 100;
/** Without ResizeObserver layout-only changes are caught by this poll (idle cost: one full-page shadow-root scan plus one query pair per period). */
const BACKSTOP_MS = 1000;
/** Form controls that raise a soft keyboard; a `.bugsee-hide` one is typed `text` (what the legacy script sent). */
const TEXT_CONTROLS = ['input', 'textarea', 'select'];

type RectEl = RectElement;
/** The minimal DOM document surface the source needs. */
export interface SecureDocument extends Pick<QueryRoot, 'querySelectorAll' | 'activeElement'> {
  addEventListener(type: string, listener: () => void, options?: unknown): void;
  removeEventListener(type: string, listener: () => void, options?: unknown): void;
  /** Resize-observed with `documentElement` (layout-only changes; a replaced body is picked up on the mutation); mutation observation is the document itself. */
  body?: unknown;
  documentElement?: unknown;
  /** `document.head`: a batch whose every record lies inside it is coalesced onto the sampler (#848); without one every batch scans at once. */
  head?: { contains?(node: unknown): boolean } | null;
  /** `document.fonts` (FontFaceSet): `ready` and `loadingdone` signal a layout-moving font swap. */
  fonts?: {
    ready?: PromiseLike<unknown>;
    addEventListener?(type: string, listener: () => void): void;
    removeEventListener?(type: string, listener: () => void): void;
  };
}
/** The minimal window surface (a change-event target for scroll/resize/orientation). */
export interface SecureWindow {
  addEventListener(type: string, listener: () => void, options?: unknown): void;
  removeEventListener(type: string, listener: () => void, options?: unknown): void;
}
interface MutationObserverLike {
  observe(target: unknown, options?: unknown): void;
  disconnect(): void;
}
export type MutationObserverCtor = new (
  callback: (
    records?: ArrayLike<{
      type?: string;
      addedNodes?: ArrayLike<unknown>;
      removedNodes?: ArrayLike<unknown>;
      target?: unknown;
      attributeName?: string | null;
      oldValue?: string | null;
    }>,
  ) => void,
) => MutationObserverLike;
interface ResizeObserverLike extends MutationObserverLike {
  /** Optional: a ResizeObserver has it, a minimal stand-in may not (then a let-go element simply stays observed until `disconnect`). */
  unobserve?(target: unknown): void;
}
export type ResizeObserverCtor = new (callback: () => void) => ResizeObserverLike;

/**
 * The answer when secure areas CANNOT be computed: obscure the whole frame.
 *
 * Fail-closed policy. On the advanced path this SDK is the only
 * in-WebView mask source — the legacy in-page script is not injected there — so a failure here has no second
 * line of defence and native
 * would render the frame with password / cc-* / `.bugsee-hide` content visible. Returning the LAST KNOWN rects
 * is deliberately NOT the policy: it reports success while a field added after the failure goes unmasked. If
 * we cannot see the page, the only honest answer is "mask all of it".
 *
 * Anchored at the origin and effectively unbounded, so it still covers the frame after the composer offsets it
 * into document-absolute coordinates by the current scroll position.
 */
export const FAIL_CLOSED_AREA: SecureArea = ObjectFreeze({
  type: 'hidden',
  top: 0,
  left: 0,
  bottom: 1e7,
  right: 1e7,
});

/**
 * {@link FAIL_CLOSED_AREA} as a focused `text` area: the same whole-frame rect, but it keeps the soft-keyboard
 * signal. Used wherever focus is unknown (the read itself failed) or known to be on a field of this frame: a
 * `hidden` rect tells native "no keyboard" while a password is being typed. Over-masks the keyboard, never under.
 */
export const FAIL_CLOSED_FOCUSED_AREA: SecureArea = ObjectFreeze({
  ...FAIL_CLOSED_AREA,
  type: 'text',
  focused: true,
});

/** Optional wiring shared by the collector and the source. */
export interface ObscuringErrorSink {
  onError?: (error: unknown) => void;
}

/** Read the current secure areas from the document, each a VIEWPORT-relative rect (`getBoundingClientRect`). The
 *  obscuring COMPOSER applies the offsets that turn these into document-absolute coordinates — the top-frame
 *  scroll, and (for rects bubbled up from a sub-frame) the iframe's position — so the source itself stays a pure
 *  per-frame collector.
 *
 *  Never throws: any failure is reported and answered with {@link FAIL_CLOSED_FOCUSED_AREA}. Both the query and the
 *  measurement are inside the guard — an element detached mid-measure, or a page that redefines
 *  `getBoundingClientRect`, fails the same way. */
export function collectSecureAreas(
  document: SecureDocument,
  sink: ObscuringErrorSink = {},
  shadow: Pick<ShadowTracker, 'roots'> = getShadowTracker(),
): SecureArea[] {
  return collectAreas(document, sink, shadow);
}

/** {@link collectSecureAreas}, also filling `found` with each collected element and the rect it was measured at.
 *  Apart from the public function, so that one keeps its parameters. */
function collectAreas(
  document: SecureDocument,
  sink: ObscuringErrorSink,
  shadow: Pick<ShadowTracker, 'roots'>,
  found?: Map<RectEl, ReturnType<RectEl['getBoundingClientRect']>>,
): SecureArea[] {
  try {
    const seen = new SetCtor<RectEl>();
    const areas: SecureArea[] = [];
    const add = (
      root: Pick<QueryRoot, 'activeElement'>,
      element: RectEl,
      type: SecureArea['type'],
    ): void => {
      if (setHas(seen, element)) {
        return; // an input matched by BOTH selectors is reported once (as `text`, collected first)
      }
      seen.add(element);
      const r = rectOf(element);
      found?.set(element, r as ReturnType<RectEl['getBoundingClientRect']>);
      // `focused` marks the one field a soft keyboard is up for; only a `text` area can have it, and it is
      // present only when true (the payload stays what it was for every unfocused page).
      const focused = type === 'text' && root.activeElement === element;
      areas[areas.length] = {
        type,
        top: r.top,
        left: r.left,
        bottom: r.bottom,
        right: r.right,
        ...(focused ? { focused: true as const } : {}),
      };
    };
    // The document first, then every shadow root (open or closed) the tracker knows: a query never crosses
    // a shadow boundary, so each tree is read on its own.
    const roots = shadow.roots();
    for (let r = -1; r < roots.length; r += 1) {
      const root = r < 0 ? (document as QueryRoot) : (roots[r] as QueryRoot);
      const inputs = queryAll<RectEl>(root, SECURE_INPUT_SELECTOR);
      for (let i = 0; i < inputs.length; i += 1) {
        latchSensitiveInput(inputs[i]);
        add(root, inputs[i] as RectEl, 'text');
      }
      const candidates = queryAll<RectEl>(root, LATCH_CANDIDATE_SELECTOR);
      for (let i = 0; i < candidates.length; i += 1) {
        if (isInsideLatchedSensitiveInput(candidates[i])) {
          add(root, candidates[i] as RectEl, 'text');
        }
      }
      const hidden = queryAll<RectEl>(root, HIDE_SELECTOR);
      for (let i = 0; i < hidden.length; i += 1) {
        const element = hidden[i] as RectEl;
        add(root, element, TEXT_CONTROLS.includes(element.localName ?? '') ? 'text' : 'hidden');
      }
    }
    return areas;
  } catch (error) {
    sink.onError?.(error);
    return [FAIL_CLOSED_FOCUSED_AREA]; // the read failed, so focus is unknown: prefer the keyboard signal
  }
}

export interface ObscuringSource {
  /** The current secure areas (native calls this synchronously at frame-capture time). */
  snapshot(): SecureArea[];
  /** Begin change-tracking; `onChange(areas)` fires on mutation/scroll/resize/orientation/focus/blur. */
  start(): void;
  /** Stop tracking + detach all observers/listeners. */
  stop(): void;
  /** Forget the freshness baseline: what was posted since is not the one to compare against (a sub-frame bubble posted). With
   *  `undelivered`, the last set never reached the other side, so the end of a scroll hold posts it again (#953). */
  invalidate(undelivered?: boolean): void;
  /** After a pull (#1061), which gave the host what the page shows now, `read` of it from this document. `moved`: that is another set than the
   *  host was last posted; undefined where the gate has moved on without a post, and is itself asked. Where the host may hold another set
   *  than the gate, no check may take the page as unchanged, and one is run (a few in a row at most: see {@link CHASE_MAX}). `aside`: the
   *  last post was not a check's, so the gate is asked too. Answers which. */
  pulled(read: readonly SecureArea[], moved: boolean | undefined, aside?: boolean): boolean;
  /** Post the set if it is not the one last posted. Arms no sample. */
  refresh(): void;
  /** For a second watch (the composer's, over frame elements): not started, or a sample is pending that will post anyway. */
  busy(): boolean;
  /** That watch saw a move: post now, then once more a sample later, as for a watched field. */
  moved(): void;
}

/** How many checks in a row pulls may run (#1061): a page that moves between each post and its pull would otherwise go round for ever. */
const CHASE_MAX = 5;

/** Build the obscuring source over a document (+ optional window) — read-only, never mutates the app's DOM. */
export function createObscuringSource(opts: {
  document: SecureDocument;
  window?: SecureWindow;
  onChange: (areas: SecureArea[]) => void;
  /** MutationObserver constructor; injectable for tests. Default `globalThis.MutationObserver`. */
  mutationObserver?: MutationObserverCtor;
  /** ResizeObserver constructor; injectable for tests. Default `globalThis.ResizeObserver`; when neither exists a poll stands in. */
  resizeObserver?: ResizeObserverCtor;
  /** IntersectionObserver for the secure-field watch (#913); injectable for tests. Default the one of the realm at load. */
  intersectionObserver?: Parameters<typeof createSecureWatch>[0]['intersectionObserver'];
  /** Extra state folded into the change gate: what the composer adds to this frame's own rects (sub-frame offsets). */
  signature?: () => string;
  /** Told first on every DOM mutation batch, with its records (and on every backstop poll, where no ResizeObserver exists, without): what the composer caches about frames is stale. */
  onDomChange?: (records?: ArrayLike<unknown>) => void;
  /** Shadow-root tracker; injectable for tests. Default the per-realm one over `Element.prototype`. */
  shadow?: ShadowTracker;
  /** Where a collection/attach failure is reported. Without it the downgrade is silent. */
  onError?: (error: unknown) => void;
  /** At every scroll event, before its collection: for a second watch to hold (#953). */
  onHold?: () => void;
}): ObscuringSource {
  const { document, window, onChange } = opts;
  const onError = opts.onError;
  const shadow = opts.shadow ?? getShadowTracker();
  const areas = (): SecureArea[] => collectSecureAreas(document, { onError }, shadow);
  /** A collection about to be posted: the watch follows its rects. A pull (`snapshot()`) tells the pushed side nothing, so it does not. */
  const collectToPost = (): SecureArea[] => {
    const found = new MapCtor<RectEl, ReturnType<RectEl['getBoundingClientRect']>>();
    const next = collectAreas(document, { onError }, shadow, found);
    if (started) {
      watch.sync(found);
    }
    return next;
  };
  // The signature of the last set posted by `refresh`, so a freshness trigger that finds nothing moved is silent.
  let lastSig: string | undefined;
  /** The areas of this document as last posted, whoever posted them: what the end of a scroll's hold compares with. */
  let sent: SecureArea[] | undefined;
  let unreadable = 0;
  let netted = false; // a whole-frame post stands, for a push path that threw
  /** Checks run for a pull in a row, since a pull last read what had been posted. */
  let chased = 0;
  /**
   * A push path that threw may leave native with the rects of a page that has since changed: post the whole frame, once
   * until a collection succeeds again (#907).
   */
  const fail = (error: unknown): void => {
    onError?.(error);
    sent = undefined; // native may hold the whole frame, or a stale set: the end of a scroll hold posts again (#953)
    if (started && !netted) {
      netted = true;
      lastSig = undefined; // the next good set is posted, whatever it is: that lifts this one
      try {
        onChange([FAIL_CLOSED_FOCUSED_AREA]);
      } catch {
        netted = false; // not posted (the failure is reported above): the next one tries again
      }
    }
  };
  // A recompute that throws used to be swallowed by the event-dispatch machinery, leaving the previous rects
  // in place — so the mask went STALE and silent. `areas()` already fails closed, so the emit that follows a
  // failure obscures the whole frame instead.
  const recompute = (): void => {
    lastSig = undefined; // a posted set is no longer the baseline
    try {
      sent = collectToPost();
      onChange(sent);
      netted = false;
    } catch (error) {
      fail(error);
    }
  };
  /** The freshness path: post only a set that differs from the last one posted. */
  const refresh = (): void => {
    try {
      const next = collectToPost();
      // A gate that cannot be read (a hostile or mid-teardown iframe rect) means "unknown", never "unchanged": post, and
      // the composer's own fallback decides what the post says.
      let layout: string;
      try {
        layout = opts.signature?.() ?? '';
      } catch (error) {
        onError?.(error);
        layout = `?${unreadable++}`;
      }
      const sig = JSONStringify(next) + layout;
      if (sig !== lastSig) {
        lastSig = sig;
        sent = next;
        onChange(next);
      }
      netted = false;
    } catch (error) {
      fail(error);
    }
  };
  /** Would a check compare with something else than a pull has just read? (`snapshot()` has forgotten `sent` where its own part differs.) */
  const gateDiffers = (read: readonly SecureArea[]): boolean => {
    if (lastSig === undefined) {
      return sent === undefined;
    }
    try {
      return JSONStringify(read) + (opts.signature?.() ?? '') !== lastSig;
    } catch {
      return true; // a page's own `toJSON`, or a layout that cannot be read
    }
  };
  const detach: Array<() => void> = [];
  let started = false;
  // Coalescing sampler for the freshness triggers: one timer, one recompute per SAMPLE_MS, re-armed only while a
  // motion window is open.
  let timer: unknown;
  let until = 0;
  let running = 0;
  const arm = (): void => {
    if (timer !== undefined) {
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      if (!started) {
        return;
      }
      try {
        if (needScan) {
          needScan = false;
          rediscover(); // once per coalesced tick, however many resizes asked
        }
        refresh();
      } catch (error) {
        fail(error);
      }
      if (Date.now() < until) {
        arm();
      } else {
        running = 0;
      }
    }, SAMPLE_MS);
    (timer as { unref?: () => void }).unref?.();
  };
  /** Open roots that came with no mutation and no `attachShadow` call (a root made through a replaced `attachShadow`, on an element already in the page). O(page): run at most once per coalesced tick for resize / fonts, once per poll period, never for motion sampling. */
  const rediscover = (): void => {
    shadow.discover(document);
    for (const root of shadow.all()) {
      shadow.discover(root); // an open root can appear inside a root we already track
    }
  };
  let needScan = false;
  // A watched field is no longer where it was posted (#913): post now, then once more a sample later for where it came to rest. While a
  // sample is pending the watch says nothing, so an animation or a scroll costs no read and no post it did not before.
  const busy = (): boolean => !started || timer !== undefined;
  const moved = (): void => {
    refresh();
    if (started) {
      arm(); // the post may have stopped the source
    }
  };
  const watch = createSecureWatch({
    document,
    busy,
    moved,
    // Every scroll event posted: only what moved since the last one is news (a style rule, say).
    settled: () => {
      try {
        const next = collectToPost();
        if (JSONStringify(next) !== JSONStringify(sent)) {
          lastSig = undefined; // as after any unconditional post
          onChange(next);
          netted = false;
        }
      } catch (error) {
        fail(error);
      }
    },
    intersectionObserver: opts.intersectionObserver,
  });
  const pulse = (ms: number): void => {
    until = MathMax(until, Date.now() + ms);
    arm();
  };
  const onMotion = (event: unknown): void => {
    const type = (event as { type?: string } | undefined)?.type;
    if (MOTION_STARTS.includes(type as never)) {
      running++;
      pulse(MOTION_CAP_MS);
    } else if (MOTION_ENDS.includes(type as never)) {
      running = MathMax(0, running - 1);
      if (running === 0) {
        until = 0; // the last one ended: one settled sample, then stop
      }
      arm();
    }
  };
  type Listenable = {
    addEventListener?(type: string, listener: () => void, options?: unknown): void;
    removeEventListener?(type: string, listener: () => void, options?: unknown): void;
  };
  // Focus moving between two fields of ONE shadow tree stops at the shadow boundary (the document sees no event), so a root
  // listens for it itself. The document already has its own focus / blur listeners, hence `withFocus`.
  // One focus change into nested roots is ONE composed event that every ancestor root and the document each hear: recompute
  // once per event, not once per listener.
  let lastFocusEvent: unknown;
  const onFocusMove = (event?: unknown): void => {
    if (typeof event === 'object' && event !== null) {
      if (event === lastFocusEvent) {
        return;
      }
      lastFocusEvent = event;
    }
    if (started) {
      recompute();
    }
  };
  const onScroll = (): void => {
    if (started) {
      watch.hold(); // before the collection, which would otherwise re-arm what this scroll holds
      opts.onHold?.(); // the composer's watch over frame elements, for the same reason
      recompute();
    }
  };
  const watchMotion = (target: Listenable, withFocus = false): void => {
    // No detach closure per root: it would pin every root a long session ever created. `stop()` sweeps the live
    // ones, and `started` gates the handler for any that is left.
    for (const type of [...MOTION_STARTS, ...MOTION_ENDS]) {
      target.addEventListener?.(type, onMotion as () => void, { capture: true, passive: true });
    }
    if (withFocus) {
      for (const type of DOCUMENT_EVENTS) {
        target.addEventListener?.(type, onFocusMove as () => void, {
          capture: true,
          passive: true,
        });
      }
      // An element's `scroll` is not composed: a scroller inside a shadow tree never reaches the window listener.
      target.addEventListener?.('scroll', onScroll, { capture: true, passive: true });
    }
  };
  const unwatchMotion = (target: Listenable, withFocus = false): void => {
    for (const type of [...MOTION_STARTS, ...MOTION_ENDS]) {
      target.removeEventListener?.(type, onMotion as () => void, { capture: true, passive: true });
    }
    if (withFocus) {
      for (const type of DOCUMENT_EVENTS) {
        target.removeEventListener?.(type, onFocusMove as () => void, {
          capture: true,
          passive: true,
        });
      }
      target.removeEventListener?.('scroll', onScroll, { capture: true, passive: true });
    }
  };

  // While this source observes and latches every change of the document, the browser's latch watch leaves the
  // replacement latch to it (#909).
  let cover: SensitiveLatchCover | undefined;
  const uncover = (): void => {
    const held = cover;
    cover = undefined;
    held?.release();
  };

  return {
    snapshot(): SecureArea[] {
      const now = areas();
      try {
        // Native may now hold another set than the one posted, so the end of a scroll hold must not compare with that one (#953).
        if (JSONStringify(now) !== JSONStringify(sent)) {
          sent = undefined;
        }
      } catch {
        sent = undefined; // a page's own `toJSON`
      }
      netted = false; // native has these rects now: a later failure leaves THEM stale, and is posted again
      return now;
    },
    busy,
    moved,
    refresh,
    pulled(read: readonly SecureArea[], moved: boolean | undefined, aside?: boolean): boolean {
      const stale = aside === true && lastSig !== undefined && gateDiffers(read);
      if (!(stale || (moved ?? gateDiffers(read)))) {
        chased = 0;
        return false;
      }
      lastSig = undefined; // only ever forgotten, so this can add a post and never takes one away
      sent = undefined;
      // the field may go back with nothing to say so. Not for ever: where every pull reads another set, the page is moving
      if (started && timer === undefined && chased < CHASE_MAX) {
        chased += 1;
        try {
          arm();
        } catch (error) {
          onError?.(error); // a page's own `setTimeout`: the pull that brought us here has its answer
        }
      }
      return true;
    },
    invalidate(undelivered = false): void {
      lastSig = undefined;
      if (undelivered) {
        sent = undefined;
      }
    },
    start(): void {
      if (started) {
        return; // idempotent — a second start() must not double-attach observers/listeners (duplicate emits)
      }
      started = true;
      try {
        attach();
      } catch (error) {
        uncover(); // a start that failed part way covers nothing
        // A throw here used to abort launch() AFTER the `obscuring` capability was declared, leaving native
        // stood down and receiving nothing for the whole session.
        onError?.(error);
      }
    },
    stop(): void {
      started = false;
      uncover(); // first: what the watch kept is latched while this observer still stands
      try {
        clearTimeout(timer as number);
      } catch (error) {
        onError?.(error); // removed or replaced by the page: the teardown below still runs, and `started` gates the sample
      }
      timer = undefined;
      until = 0;
      running = 0;
      lastSig = undefined;
      watch.stop();
      lastFocusEvent = undefined; // an Event keeps its target alive
      for (const root of shadow.all()) {
        try {
          unwatchMotion(root as Listenable, true);
        } catch (error) {
          onError?.(error);
        }
      }
      for (const off of detach.splice(0)) {
        try {
          off();
        } catch (error) {
          onError?.(error);
        }
      }
    },
  };

  function attach(): void {
    const Observer =
      opts.mutationObserver ??
      (globalThis as { MutationObserver?: MutationObserverCtor }).MutationObserver;
    const mutationOptions = {
      childList: true,
      subtree: true,
      attributes: true,
      // The old `type` of a field flipped between two collections: it no longer matches, so only the record knows.
      attributeOldValue: true,
      characterData: true, // a text-node change can move/resize a secure element (legacy parity)
    };
    let observer: MutationObserverLike | undefined;
    // The ResizeObserver watches the <html> and <body> that exist NOW: a replaced one is a new element it has never seen, and the old one
    // is let go (#829, #848).
    let resizer: ResizeObserverLike | undefined;
    const watchedRoots: { documentElement?: unknown; body?: unknown } = {};
    const followRoots = (): void => {
      if (resizer === undefined) {
        return;
      }
      const live = {
        documentElement: documentElement(document) ?? undefined,
        body: body(document) ?? undefined,
      };
      const keep: unknown[] = [live.documentElement, live.body];
      // Let go first, and only of what is live under NEITHER key (a body promoted to the root is still wanted); then take the new.
      for (const key of ['documentElement', 'body'] as const) {
        const seen = watchedRoots[key];
        if (seen !== undefined && !keep.includes(seen)) {
          resizer.unobserve?.(seen);
        }
      }
      const before = [watchedRoots.documentElement, watchedRoots.body]; // what was observed BEFORE this pass
      for (const key of ['documentElement', 'body'] as const) {
        const next = live[key];
        if (next !== undefined && !before.includes(next)) {
          resizer.observe(next);
        }
        watchedRoots[key] = next;
      }
    };
    /** Does this node (or anything under it) take input: a form-associated control or a contenteditable host? Read-only, guarded: a hostile node reads as "yes". */
    const takesInput = (node: unknown): boolean => {
      try {
        const el = node as { matches?(s: string): boolean; querySelector?(s: string): unknown };
        return (
          el.matches?.(CONTROL_SELECTOR) === true ||
          (el.querySelector?.(CONTROL_SELECTOR) ?? null) !== null
        );
      } catch {
        return true;
      }
    };
    /** Every record of the batch lies inside <head> and concerns no input: normally only a style / title / script that may move layout. A control added to, or an attribute changed on one in, a <head> a page displays is a field the latch must see NOW (its sensitive marker can be gone before the sampler runs, #848), so such a record makes the batch an ordinary one. */
    const headOnly = (
      records:
        | ArrayLike<{ target?: unknown; addedNodes?: ArrayLike<unknown>; type?: string }>
        | undefined,
    ): boolean => {
      const container = head(document);
      if (container?.contains === undefined || records === undefined || records.length === 0) {
        return false;
      }
      for (let r = 0; r < records.length; r += 1) {
        const record = records[r] as (typeof records)[number];
        if (!container.contains(record.target)) {
          return false;
        }
        if (record.type === 'attributes' && takesInput(record.target)) {
          return false;
        }
        const came = record.addedNodes ?? [];
        const count = listLength(came);
        for (let a = 0; a < count; a += 1) {
          const node = came[a];
          if (takesInput(node)) {
            return false;
          }
        }
      }
      return true;
    };
    // A shadow tree is its own mutation scope: observing the document never reports a change inside one.
    // So every root the tracker knows — and every one it records later — gets observed too.
    const observeRoot = (root: QueryRoot): void => {
      observer?.observe(root, mutationOptions);
      cover?.follow(root);
      watchMotion(root as Listenable, true);
    };
    let found = 0; // roots the tracker has handed over, so a look that found none says nothing
    if (Observer !== undefined) {
      observer = new Observer((records) => {
        try {
          // A flip first: a password field flipped to text and removed in the SAME batch reads as `text` by now, and only its record
          // knows it was secret. The replacement match below needs it latched to see the swap (#773).
          // By index, here and below: a page may replace how a list iterates (#907).
          const batch = records ?? [];
          for (let r = 0; r < batch.length; r += 1) {
            latchSensitiveTypeFlip(batch[r] as (typeof batch)[number]);
          }
          // A show-password toggle that REPLACES the input: the new field inherits the latch of the secret one removed in this batch (#773).
          // (an observer hands a real array; the type here is looser only for stand-ins)
          latchSensitiveReplacements(batch as Parameters<typeof latchSensitiveReplacements>[0]);
          cover?.latched();
          opts.onDomChange?.(records); // after the latches: a throw in it must not cost one
          // (after the latches: a field staged in <head> and flipped there is only known secret by its records, #848)
          // Open roots can arrive without an `attachShadow` call (parsed declarative shadow DOM, a subtree cloned in); also for a head-only batch, since a displayed <head> can hold a host (#848).
          const before = found;
          for (let r = 0; r < batch.length; r += 1) {
            const came = (batch[r] as (typeof batch)[number]).addedNodes ?? [];
            const count = listLength(came);
            for (let a = 0; a < count; a += 1) {
              shadow.discover(came[a]);
            }
          }
          if (found !== before) {
            opts.onDomChange?.(records); // again: a root just found may hold frames
          }
          if (headOnly(records)) {
            // A style / title / script in <head> can move layout but normally renders no secure field (latching and root discovery above still cover one that does): ride the coalescing sampler (at most one
            // scan per SAMPLE_MS however hard the page churns <head>) rather than one scan per batch. Never dropped (fail-closed).
            pulse(0);
            return;
          }
          followRoots();
          refresh(); // post only a set that changed: a mutation that moved nothing is not worth a crossing
        } catch (error) {
          uncover(); // the watch latches for itself again, what it kept included
          fail(error);
        }
      });
      // The DOCUMENT, not `body`: its subtree is every node in the page, so a field or frame appended under <html>, into a
      // body replaced after start, or into a replaced root element is reported (#829). One observer, one batch per
      // microtask, and the recompute behind it is the same one a body mutation already ran: no extra scan per record. A
      // <head>-only batch is coalesced onto the sampler (#848), an <html> attribute change (a theme class) is a normal batch.
      observer.observe(document, mutationOptions);
      detach.push(() => observer?.disconnect());
      // Before the roots are watched, so that each is handed on; `start` ends it if the rest of this fails.
      cover = coverSensitiveLatch(document);
    }
    // Roots that exist before this source does: the open ones by a one-off scan, every one the wrapper recorded.
    shadow.discover(document);
    // One root failing to set up (a hostile or revoked one) must not leave the others, or the triggers below, unattached.
    const watch = (root: QueryRoot): void => {
      try {
        observeRoot(root);
      } catch (error) {
        onError?.(error);
      }
    };
    // `all()`, not `roots()`: a root whose host is not in the page yet is observed too, so it is watched when the host arrives.
    for (const root of shadow.all()) {
      watch(root);
    }
    detach.push(
      shadow.subscribe((root) => {
        found += 1;
        watch(root);
        pulse(0); // a new tree may already hold secure fields
      }),
    );
    // DECLARATIVE ROOTS ON A LOADING PAGE (#920). `<template shadowrootmode>` attaches a root with no mutation and no
    // `attachShadow` call, so a host already handled as an added node gains one unseen. Until the document is parsed,
    // sweep it on a timer, and once more when it is. (A CLOSED declarative root answers `null`: nothing can find it.)
    try {
      if (readyState(document) === 'loading') {
        let parsing = true;
        const sweep = (): void => {
          const before = found;
          rediscover();
          if (found !== before) {
            opts.onDomChange?.();
            refresh();
          }
        };
        const end = (): void => {
          parsing = false;
          try {
            clearInterval(timer); // the page's own function: one that throws must not get out, nor stop the rest
          } catch (error) {
            onError?.(error);
          }
          document.removeEventListener('DOMContentLoaded', look, true);
        };
        const look = (): void => {
          if (!parsing) {
            return; // ended, by a timer that could not be cleared or an event already on its way
          }
          try {
            if (readyState(document) !== 'loading') {
              end();
            }
            sweep();
          } catch (error) {
            fail(error);
          }
        };
        const timer = setInterval(look, PARSE_MS);
        (timer as { unref?: () => void }).unref?.();
        document.addEventListener('DOMContentLoaded', look, true);
        detach.push(end);
      }
    } catch (error) {
      fail(error); // the triggers below are still attached
    }
    const options = { capture: true, passive: true };
    if (window !== undefined) {
      for (const type of WINDOW_EVENTS) {
        const listener = type === 'scroll' ? onScroll : recompute;
        window.addEventListener(type, listener, options);
        detach.push(() => window.removeEventListener(type, listener, options));
      }
    }
    for (const type of DOCUMENT_EVENTS) {
      document.addEventListener(type, onFocusMove, options);
      detach.push(() => document.removeEventListener(type, onFocusMove, options));
    }
    // Layout-only changes fire no mutation. Four triggers cover them, each coalesced and change-gated:
    // CSS motion (above), a ResizeObserver on <html>/<body>, the font set, and — only where ResizeObserver does not exist —
    // a slow poll.
    watchMotion(document);
    detach.push(() => unwatchMotion(document));
    const Resize =
      opts.resizeObserver ?? (globalThis as { ResizeObserver?: ResizeObserverCtor }).ResizeObserver;
    if (Resize !== undefined) {
      const resize = new Resize(() => {
        needScan = true;
        pulse(0);
      });
      resizer = resize;
      followRoots(); // the initial <html> and <body>
      detach.push(() => resize.disconnect());
    } else {
      const poll = setInterval(() => {
        try {
          opts.onDomChange?.();
          rediscover();
          refresh();
        } catch (error) {
          fail(error);
        }
      }, BACKSTOP_MS);
      (poll as { unref?: () => void }).unref?.();
      detach.push(() => clearInterval(poll));
    }
    const fonts = document.fonts;
    const onFonts = (): void => {
      needScan = true;
      pulse(0);
    };
    // `ready` settles once for the first load; `loadingdone` covers every later swap (a font that arrives after the first layout).
    fonts?.ready?.then(
      () => started && onFonts(),
      () => undefined,
    );
    fonts?.addEventListener?.('loadingdone', onFonts);
    detach.push(() => fonts?.removeEventListener?.('loadingdone', onFonts));
  }
}
