import {
  ArrayFrom,
  ArrayIsArray,
  guardedSink,
  MathAbs,
  MathCeil,
  MathFloor,
  MathMax,
  MathMin,
  NumberIsFinite,
  NumberParseFloat,
  ObjectFreeze,
} from '@bugsee/util';
import {
  documentElement,
  frameDocument,
  framelessLoad,
  frameWindow,
  MapCtor,
  mapEach,
  mapHas,
  newEvent,
  queryAll,
  rectOf,
  SetCtor,
  scrollX,
  scrollY,
  setHas,
  windowParent,
} from './dom-reads';
import { createFrameAttachments } from './frame-attach';
import {
  createObscuringSource,
  FAIL_CLOSED_AREA,
  FAIL_CLOSED_FOCUSED_AREA,
  type MutationObserverCtor,
  type ResizeObserverCtor,
  type SecureDocument,
  type SecureWindow,
} from './obscuring-source';
import { awaitPaint, type PaintWait } from './paint';
import type { SecureArea } from './protocol';
import type { SecureSignal } from './secure-signal';
import { createSecureWatch } from './secure-watch';
import {
  createShadowTracker,
  getShadowTracker,
  type QueryRoot,
  type ShadowTracker,
} from './shadow-roots';

// Sub-frame secure-rect COMPOSITION.
// A WebView can host (cross-origin) sub-frames, each injected with its own SDK. The native mask is composed over
// the WHOLE page, so the TOP frame must report the UNION of every frame's secure rects (in top-document
// coordinates) — otherwise sub-frame fields go unmasked. Ported from the legacy `VIEWS_BUBBLE` mechanism:
//   - each frame's obscuring SOURCE produces VIEWPORT-relative rects for that frame;
//   - a CHILD frame `postMessage`s its composed rects up to `window.parent` (cross-origin-safe — see below);
//   - a frame RECEIVES a child's bubble, re-maps it by that child's frame-element offset (read FRESH each compose,
//     so an intermediate-frame scroll never goes stale) into its own viewport space, and folds it in;
//   - the TOP frame adds the page scroll → DOCUMENT-ABSOLUTE → posts the `secure` message to native.
// SECURITY: the bubble carries only NON-PII rect coordinates, so `targetOrigin:'*'` (required cross-origin) is
// safe; a bubble is accepted ONLY from a DIRECT child window (`source.parent === window`, readable cross-origin; every frame
// element's `contentWindow` is one), or from a window that a frame element of this frame holds (a same-origin child may replace
// its own `parent`), looked up in a cache that is rebuilt only when dirty; one that cannot be placed is masked whole. Other
// windows are ignored. Composition only ADDS rects, so a malicious bubble can only OVER-mask, never leak (a frame that is masked until it reports, every frame
// under `maskSilentFrames` and a sandboxed one without allow-scripts in every mode, is lifted by ITS OWN page reporting, as a scripted frame must; a page can never mask or unmask another frame).

/** The cross-frame bubble marker + version (a JS<->JS channel, distinct from the JS<->native bridge protocol). */
const BUBBLE_KEY = '__bugsee_secure_bubble';
/** The farewell (pagehide) message: its OWN key, never `BUBBLE_KEY`, so a parent bundle from before the farewell existed (whose acceptance rule is `BUBBLE_KEY === 1 && areas is an array`) ignores it instead of reading it as an empty report that clears the frame's areas. */
const BYE_KEY = '__bugsee_secure_bubble_bye';
const BUBBLE_VERSION = 1;
/** Every element that frames a window: `<iframe>`, `<frame>` inside a frameset, and `<object>` holding a document (queried one tag at a time). */
const FRAME_TAGS = ['iframe', 'frame', 'object'] as const;
/** The shadow tracker of each child realm (keyed by its `Element.prototype`): a tracker wraps `attachShadow` for good, so one per realm. */
const childTrackers = new WeakMap<object, ShadowTracker>();
/** Stamped on the document a frame script runs on: a window outlives its documents, and a bubble is credited to a document only if that one carries it. */
const FRAME_SCRIPT_STAMP = Symbol.for('__bugsee_frame_script');
/** The private event a frame script listens for on its own window: a LIVENESS probe, see {@link hasFrameScript}. */
const FRAME_PING = '__bugsee_frame_ping';
/** The private event a child composer fires at its own window to learn whether it is heard at all, see `probeHearing`. */
const HEARING_PROBE = '__bugsee_hearing_probe';
/** The longest a child frame holds its empty first report while its document is still being parsed (#926): a parser stalled on a script, or a
 *  `document.open` that is never closed, may keep it `loading` for good, and the report must leave all the same. */
const FIRST_REPORT_WAIT_MS = 3000;
/** How many rendering steps a deaf frame script watches for its document to finish loading (about a minute), see `postWhenLoaded`. */
const MAX_LOAD_CHECKS = 3600;
/** What a top page that runs no scripts publishes: the whole view, the keyboard claimed (no event will ever say a field took the focus). An object of its own, never offset by the scroll: a later scroll would uncover what is above it, and no push would follow. */
const BLIND_AREA: SecureArea = { ...FAIL_CLOSED_FOCUSED_AREA };
/** The events whose first REAL delivery proves that a top script taken for unheard is heard after all. */
const PROOF_EVENTS = [
  'message',
  'scroll',
  'resize',
  'focus',
  'blur',
  'load',
  'pointerdown',
  'keydown',
] as const;
/**
 * Is a frame script alive on this document? The stamp is the script's probe: it fires {@link FRAME_PING} at the script's own window and
 * answers whether the listener heard it. `document.open()` keeps the Document object (and its stamp) but ERASES the window's listeners, so
 * a half-dead script (it can no longer hear scroll / resize / focus) answers false and the parent attaches.
 */
const hasFrameScript = (doc: unknown): boolean => {
  try {
    const probe = doc == null ? undefined : (doc as Record<symbol, unknown>)[FRAME_SCRIPT_STAMP];
    return typeof probe === 'function' && (probe as () => unknown)() === true;
  } catch {
    return false;
  }
};
let instanceCounter = 0;
const DateNow = (): number => Date.now();
/** A top frame's repeat of an EMPTY set is re-posted at most this often (#911). */
const REPEAT_MS = 250;
const FRAME_SELECTOR = FRAME_TAGS.join(',');

/**
 * The native limits a composed snapshot must stay under (Android and iOS alike): at most 4,096 areas, and at
 * most 1,048,576 chars for the `evaluateJavascript` result AS RECEIVED, i.e. the JSON-escaped string.
 *
 * The char limit follows from the area limit: the longest legal area is a focused `text` one with four 25-char finite doubles (the longest a finite double prints as is 25, e.g. `-0.0000012345678901234567`),
 * 178 chars once escaped, so 4,096 of them (plus commas) come to about 733,000, under the limit with room to spare. `MAX_SNAPSHOT_CHARS` is exported so the
 * test measures against the number the README documents. (The test builds the page's own 4,096 areas, since placed child areas round to
 * whole pixels; a collapsed child stays a raw iframe rect, so 733,000 remains the bound.)
 */
export const MAX_COMPOSED_AREAS = 4096;
export const MAX_SNAPSHOT_CHARS = 1_048_576;
/** What one CHILD frame may contribute (a quarter of the total). Above it the child collapses to its own iframe rect. */
export const MAX_CHILD_AREAS = 1024;

/** How many nodes the transform walk reads (the frame is depth 0). A chain deeper than this fails CLOSED: a turn or mirror keeps the size, so nothing else would catch it. */
const MAX_TRANSFORM_DEPTH = 64;
/** The SVG namespace, and a shadow root's `nodeType` (11), for the transform walk. */
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const SHADOW_ROOT_NODE = 11;
/** A computed `rotate` that turns nothing (`0deg`, `0rad`, ...): Tailwind's `rotate-0` computes to it. */
const ZERO_ANGLE = /^0(\.0+)?(deg|rad|grad|turn)$/;

/** A child that sent more than {@link MAX_CHILD_AREAS} areas: replaced, at compose time, by its iframe's own rect. */
const COLLAPSED = ObjectFreeze([]) as readonly SecureArea[];

interface ComposerElement {
  /** Present on frame elements (`<iframe>`, `<frame>`, `<object>`; null on an `<object>` with no document) — the framed window (matched against a bubble's `event.source`). */
  contentWindow?: unknown;
  /** The framed document (same-origin only; null otherwise): read to run the obscuring on a child no script bubbled for (#856). */
  contentDocument?: unknown;
  /** Read for `sandbox` (#879). */
  getAttribute?(name: string): string | null;
  getBoundingClientRect(): {
    readonly top: number;
    readonly left: number;
    readonly bottom: number;
    readonly right: number;
  };
  /** The UNtransformed, unzoomed border-box size (absent on a fake): compared with the bounding rect to detect a scale or zoom (#792). */
  readonly offsetWidth?: number;
  readonly offsetHeight?: number;
  /** The ancestor chain, for the transform walk (absent on a fake): `assignedSlot` for a slotted node (it is drawn under the shadow tree's wrapper), then
   *  `parentElement`, then the host of the shadow root it sits in (`getRootNode()` of nodeType 11). `namespaceURI` names an SVG ancestor. */
  readonly parentElement?: ComposerElement | null;
  readonly assignedSlot?: ComposerElement | null;
  readonly namespaceURI?: string | null;
  getRootNode?(): { readonly nodeType?: number; readonly host?: ComposerElement } | undefined;
}
/** The document surface the composer needs — the source's, plus `querySelectorAll('iframe' | 'frame' | 'object')` returning elements
 *  that expose `contentWindow`. Assignable to {@link SecureDocument} (a superset), so the source shares it. */
export interface ComposerDocument {
  querySelectorAll(selectors: string): ArrayLike<ComposerElement>;
  addEventListener(type: string, listener: (event: unknown) => void, options?: unknown): void;
  removeEventListener(type: string, listener: (event: unknown) => void, options?: unknown): void;
  body?: unknown;
}
/** The window surface — a change-event target + `message` channel, the page scroll, and `parent` to bubble to. */
export interface ComposerWindow {
  addEventListener(type: string, listener: (event: unknown) => void, options?: unknown): void;
  removeEventListener(type: string, listener: (event: unknown) => void, options?: unknown): void;
  /** Dispatches the private liveness probe a frame script hears on its own window. */
  dispatchEvent?(event: unknown): unknown;
  readonly scrollX?: number;
  readonly scrollY?: number;
  readonly parent?: { postMessage(message: unknown, targetOrigin: string): void };
  /** The frame element's computed border and padding: the content origin sits inside both. Computed (fractional) widths, not the rounded `clientLeft`. */
  getComputedStyle?(element: unknown):
    | {
        borderLeftWidth?: string;
        borderTopWidth?: string;
        paddingLeft?: string;
        paddingTop?: string;
        transform?: string;
        rotate?: string;
        scale?: string;
        offsetPath?: string;
      }
    | undefined;
}

export interface ObscuringComposer {
  /** Begin tracking (the source + the cross-frame bubble listener). A child bubbles its initial areas on start. */
  start(): void;
  /** Stop + detach everything. */
  stop(): void;
  /** The current composed secure areas — top frame: document-absolute (the native pull). */
  snapshot(): SecureArea[];
  /**
   * Recompute + re-emit/re-bubble now (the native `snapshot` control command).
   * `again`: our own re-signal (#962), which leaves the change gate's baseline alone, or the next poll would post once more.
   */
  refresh(again?: boolean): void;
}

/** Build the per-frame obscuring composer. Top frame → `onCompose(documentAbsoluteAreas)`; child → bubble up. */
export function createObscuringComposer(opts: {
  document: ComposerDocument;
  window?: ComposerWindow;
  /** Is this the TOP frame? Top composes+scrolls and posts to native; a child bubbles to its parent. */
  isTopFrame: boolean;
  /** Top frame: receives the composed DOCUMENT-ABSOLUTE areas whenever they change. */
  onCompose?: (areas: SecureArea[]) => void;
  /** MutationObserver constructor; injectable for tests. */
  mutationObserver?: MutationObserverCtor;
  /** For the watches over fields and frame elements (#913); injectable for tests. Default the ones of the realm at load. */
  intersectionObserver?: Parameters<typeof createSecureWatch>[0]['intersectionObserver'];
  requestAnimationFrame?: Parameters<typeof createSecureWatch>[0]['requestAnimationFrame'];
  /** ResizeObserver constructor / shadow tracker; injectable for tests. */
  resizeObserver?: ResizeObserverCtor;
  shadow?: ShadowTracker;
  /**
   * Treat every frame element whose window has not REPORTED as fully secure (its whole rect, mapped through the frame element), until it
   * reports: for a copy evaluated into a page whose frames loaded before it, where native injected no frame script (#856). Default off. The
   * parent attaches to no frame then (an attachment is no report, #893). A frame that navigates (a `load`) is masked again until its new
   * document reports. An iframe inside a CLOSED shadow root attached before launch cannot be found (a documented limit).
   */
  maskSilentFrames?: boolean;
  /** The real window of the document (a parent-side attachment runs on a wrapper): what a child's `parent` is compared with. */
  selfWindow?: unknown;
  /** A parent reading a frame where nothing it could hold for is on screen (#965): no wait for that frame's paint, and no post when it comes. */
  noPaintWait?: boolean;
  /** Top frame: the record of an unanswered `secure` signal (#962). While it says `skip()`, a change composes and posts nothing. */
  signal?: Pick<SecureSignal, 'skip' | 'out' | 'clear' | 'pulled'>;
  /** Where a collection/compose failure is reported. */
  onError?: (error: unknown) => void;
}): ObscuringComposer {
  const { document, window, isTopFrame, onCompose } = opts;
  // read for the top frame only: a child's options are not prototype-less
  const signal = isTopFrame ? opts.signal : undefined;
  // The host's sink, made safe ONCE: it is called from event handlers and catch blocks, where a throw would reach the page or
  // stop a fail-closed push.
  const onError = guardedSink(opts.onError);
  // Raw child-VIEWPORT areas keyed by the bubbling child window (re-mapped fresh at compose time).
  const childAreas = new MapCtor<unknown, readonly SecureArea[]>(); // COLLAPSED marks an over-cap child
  let ownAreas: readonly SecureArea[] = [];

  /** Translate by (dx, dy). `outward` (a child placed from fractional insets) rounds top/left DOWN and bottom/right UP, so the
   *  mask can only grow, never end inside the field. */
  const offset = (
    areas: readonly SecureArea[],
    dx: number,
    dy: number,
    outward = false,
  ): SecureArea[] => {
    const out: SecureArea[] = [];
    for (let i = 0; i < areas.length; i += 1) {
      const a = areas[i] as SecureArea;
      out[i] = {
        type: a.type,
        top: outward ? MathFloor(a.top + dy) : a.top + dy,
        left: outward ? MathFloor(a.left + dx) : a.left + dx,
        bottom: outward ? MathCeil(a.bottom + dy) : a.bottom + dy,
        right: outward ? MathCeil(a.right + dx) : a.right + dx,
        ...(a.focused === true ? { focused: true as const } : {}),
      };
    }
    return out;
  };

  /** Keep only well-formed secure areas from a received bubble — a valid type + four FINITE numeric coords. A
   *  bubble comes from an embedded (page-trusted) frame, but a buggy/hostile child must not be able to inject
   *  NaN/Infinity/non-numeric coordinates into the native obscuring payload. */
  const sanitize = (areas: readonly unknown[]): SecureArea[] => {
    const out: SecureArea[] = [];
    for (let i = 0; i < areas.length; i += 1) {
      const raw = areas[i];
      const a = raw as Partial<SecureArea>;
      if (
        (a?.type === 'text' || a?.type === 'hidden') &&
        NumberIsFinite(a.top) &&
        NumberIsFinite(a.left) &&
        NumberIsFinite(a.bottom) &&
        NumberIsFinite(a.right)
      ) {
        out[out.length] = {
          type: a.type,
          top: a.top as number,
          left: a.left as number,
          bottom: a.bottom as number,
          right: a.right as number,
          // Only a `text` area can hold the keyboard, and only the literal `true` counts (a bubble is page-reachable).
          ...(a.focused === true && a.type === 'text' ? { focused: true as const } : {}),
        };
      }
    }
    return out;
  };

  /** Indexed writes and counted loops: a replaced `push` or array iterator would leave entries out without a throw. */
  const append = <T>(to: T[], from: ArrayLike<T>): void => {
    for (let i = 0; i < from.length; i += 1) {
      to[to.length] = from[i] as T;
    }
  };
  const holds = <T>(list: ArrayLike<T>, item: T): boolean => {
    for (let i = 0; i < list.length; i += 1) {
      if (list[i] === item) {
        return true;
      }
    }
    return false;
  };
  /** Without `some`: the push path and its fail-closed post must not stand on a built-in the page can replace. */
  const claimsFocus = (areas: readonly SecureArea[]): boolean => {
    for (let i = 0; i < areas.length; i += 1) {
      if ((areas[i] as SecureArea).focused === true) {
        return true;
      }
    }
    return false;
  };
  const addNew = <T>(to: T[], from: ArrayLike<T>): void => {
    for (let i = 0; i < from.length; i += 1) {
      if (!holds(to, from[i] as T)) {
        to[to.length] = from[i] as T;
      }
    }
  };

  const shadow = opts.shadow ?? getShadowTracker();
  /** Every match in the document and the known shadow roots: one query per root. */
  const inRoots = (selector: string): ComposerElement[] => {
    const out: ComposerElement[] = [];
    const roots = shadow.roots() as QueryRoot[];
    for (let r = -1; r < roots.length; r += 1) {
      append(out, queryAll<ComposerElement>(r < 0 ? document : roots[r], selector));
    }
    return out;
  };

  // PENDING FRAMES (#921). Reading the `contentWindow` of an iframe that has not navigated yet makes the engine create its temporary
  // `about:blank`, where an injected frame script then runs for nothing. So an `http(s)` iframe added after start is masked whole and
  // nothing is read from it, until a report from its window or its own `load`. Once ended (or seen as anything else) it stays ended.
  const settled = new WeakSet<object>();
  /** Every frame that was ever pending: whatever its attributes say later, only a report or its `load` ends that. */
  const awaited = new WeakSet<object>();
  /** The pending frames, as of the last reconciliation. */
  const pending = new SetCtor<ComposerElement>();
  let pendingOff = false;
  const isPending = (el: ComposerElement): boolean => {
    try {
      if (settled.has(el)) {
        return false;
      }
      if (awaited.has(el)) {
        return true;
      }
      const frame = el as ComposerElement & { localName?: unknown; src?: unknown };
      if (
        pendingOff ||
        frame.localName !== 'iframe' ||
        el.getRootNode?.() !== document || // in a shadow root its `load` can go unheard
        el.getAttribute?.('srcdoc') != null ||
        el.getAttribute?.('sandbox') != null ||
        !el.getAttribute?.('src') || // an empty one resolves to this page's own URL and loads nothing
        !/^https?:/i.test(String(frame.src))
      ) {
        return false;
      }
      awaited.add(el);
      return true;
    } catch {
      return false; // unreadable: handled as any other frame
    }
  };
  const windowOf = (el: ComposerElement): unknown => (isPending(el) ? null : frameWindow(el));
  const pendingNow = (): ComposerElement[] => ArrayFrom(pending).filter(isPending);
  const pendingHolding = (win: unknown): ComposerElement | undefined => {
    try {
      return pendingNow().find((el) => frameWindow(el) === win);
    } catch (error) {
      reportCompose(error);
      return undefined;
    }
  };
  /** Every frame element this frame can hold: `<iframe>`, `<frame>` (a frameset page) and `<object>`, in the document AND in every
   *  shadow root the tracker knows (open, closed and nested ones alike; a query never crosses a shadow boundary). Always a full scan:
   *  it also REFILLS the admission cache below, since it just read every frame window. */
  const scanFrames = (): ComposerElement[] => {
    const out: ComposerElement[] = [];
    for (let t = 0; t < FRAME_TAGS.length; t += 1) {
      append(out, inRoots(FRAME_TAGS[t] as string));
    }
    const windows = new WeakSet<object>();
    const waiting: ComposerElement[] = [];
    for (let i = 0; i < out.length; i += 1) {
      const el = out[i] as ComposerElement;
      if (isPending(el)) {
        continue;
      }
      const w = frameWindow(el);
      if (w != null) {
        windows.add(w as object);
      } else {
        waiting[waiting.length] = el; // an `<object>` that has no window YET: it gets one later with no mutation (and, in a shadow root, no `load` we can hear)
      }
    }
    frameWindows = windows;
    windowless = waiting;
    framesDirty = false;
    return out;
  };
  const frames = (): ComposerElement[] => {
    if (childAreas.size === 0 && !silent) {
      return []; // the common page: no child has bubbled, so nothing to place (and no queries to pay for)
    }
    return scanFrames();
  };
  /** The `contentWindow` of every frame element, as of the last scan (#784). A bubble from a window whose `parent` is no longer this frame
   *  (a same-origin child may replace its own replaceable `parent`) is still ITS child if a frame element holds it. Rebuilt only when dirty:
   *  at start, on a DOM mutation or backstop poll (a frame added or removed), on any `load` heard at the document; so a forged message costs a set lookup
   *  (plus a re-read of the window-less frames, and of the pending ones while any frame is still loading), and at most one scan after each such change. */
  let frameWindows = new WeakSet<object>();
  /** The frame elements the last scan found with no window yet (re-read on a miss: a few property reads, no query). */
  let windowless: ComposerElement[] = [];
  let framesDirty = true;
  const isFrameWindow = (win: unknown): boolean => {
    try {
      if (framesDirty) {
        framesDirty = false; // never a scan per message, even on a page whose scan keeps failing: the next change retries
        scanFrames();
      }
      if (frameWindows.has(win as object)) {
        return true;
      }
      // a miss: a window-less `<object>` may have got its window since (nothing reports that), so read just those again
      windowless = windowless.filter((el) => {
        const w = frameWindow(el);
        if (w == null) {
          return true;
        }
        frameWindows.add(w as object);
        return false;
      });
    } catch (error) {
      windowless = [];
      reportCompose(error); // a root or element that cannot be read: reported once per episode
    }
    return frameWindows.has(win as object);
  };
  /** The frame element (in a list from {@link frames}) whose `contentWindow` is `win` (a stored child frame), or undefined. */
  const frameIn = (list: readonly ComposerElement[], win: unknown): ComposerElement | undefined => {
    // `win` is always a stored child window (a bubble is admitted only from a direct child or a frame element's window: never null)
    for (let i = 0; i < list.length; i += 1) {
      const el = list[i] as ComposerElement;
      if (windowOf(el) === win) {
        return el;
      }
    }
    return undefined;
  };
  /** Where a frame's content viewport starts inside its border box: computed border width + computed padding, per axis (#783). */
  const pixels = (value: unknown): number => {
    const n = NumberParseFloat(value as string);
    return NumberIsFinite(n) ? n : 0; // `auto`, empty or unresolved padding counts as 0
  };
  const contentInset = (el: ComposerElement): readonly [number, number] => {
    const style = window?.getComputedStyle?.(el);
    return [
      pixels(style?.borderLeftWidth) + pixels(style?.paddingLeft),
      pixels(style?.borderTopWidth) + pixels(style?.paddingTop),
    ];
  };
  /** Is the frame element placed by anything but a plain translation (a scale, zoom or rotation: its own or an ancestor's)? The bounding rect is
   *  then transformed while the framed document's coordinates are not, so they cannot be placed by `rect.left/top` and the frame is masked whole.
   *  A scale or zoom shows as a bounding size that differs from the untransformed `offsetWidth/Height` by more than rounding; a rotation that keeps
   *  the size (90 degrees of a square) and a skew show in the computed `transform` / `rotate` (#792). */
  /** The hosts of every shadow root the tracker knows, built at most once per pass (a compose or a signature read), however many frames it checks. */
  const lazyHosts = (): (() => Set<unknown>) => {
    let hosts: Set<unknown> | undefined;
    return () =>
      (hosts ??= new SetCtor((shadow.roots() as Array<{ host?: unknown }>).map((r) => r.host)));
  };
  const isTransformed = (
    el: ComposerElement,
    r: ReturnType<ComposerElement['getBoundingClientRect']>,
    hosts: () => Set<unknown>,
  ): boolean => {
    const { offsetWidth: ow, offsetHeight: oh } = el;
    if (
      (typeof ow === 'number' && MathAbs(r.right - r.left - ow) > 1) ||
      (typeof oh === 'number' && MathAbs(r.bottom - r.top - oh) > 1)
    ) {
      return true;
    }
    // the element's own transform AND every ancestor's: an ancestor's rotation or flip moves the frame without changing its size
    let node: ComposerElement | undefined = el;
    for (let depth = 0; node !== undefined && depth < MAX_TRANSFORM_DEPTH; depth++) {
      // WebKit reports `none` for the computed transform of an SVG element carrying a `transform` attribute: any SVG ancestor is unreadable, fail closed
      if (node.namespaceURI === SVG_NAMESPACE || misplaces(window?.getComputedStyle?.(node))) {
        return true;
      }
      // a light child of a shadow host that reports no assigned slot sits in a CLOSED root (`assignedSlot` is null for one): the wrapper it is drawn
      // under is out of reach, so fail closed (an unslotted child of an open host is not rendered at all)
      const parent = node.parentElement;
      if (node.assignedSlot == null && parent != null) {
        if (setHas(hosts(), parent)) {
          return true;
        }
      }
      node = parentOf(node);
    }
    return node !== undefined; // the depth cap was hit with ancestors left unread: fail closed
  };
  /** Does this computed style turn, skew or flip its box (the size check covers a positive scale)? */
  const misplaces = (
    style: ReturnType<NonNullable<ComposerWindow['getComputedStyle']>>,
  ): boolean => {
    const offsetPath = style?.offsetPath; // a motion path turns the box with `offset-rotate`
    if (offsetPath !== undefined && offsetPath !== '' && offsetPath !== 'none') {
      return true;
    }
    const rotate = style?.rotate;
    if (rotate !== undefined && rotate !== '' && rotate !== 'none' && !ZERO_ANGLE.test(rotate)) {
      return true;
    }
    const scale = style?.scale;
    if (scale !== undefined && scale !== '' && scale !== 'none') {
      // a negative or unparsable factor flips (or hides) the box
      if (scale.split(' ').some((f) => !(NumberParseFloat(f) > 0))) {
        return true;
      }
    }
    const transform = style?.transform;
    if (transform === undefined || transform === '' || transform === 'none') {
      return false;
    }
    const m = /^matrix\(([^)]*)\)$/.exec(transform);
    if (m === null) {
      return true; // matrix3d, or anything else: not provably a translation or a scale
    }
    const v = (m[1] as string).split(',').map(NumberParseFloat);
    // matrix(a, b, c, d, e, f): b and c are the rotation / skew terms; a and d must stay positive (a negative one mirrors the box,
    // which keeps its size); the magnitude of a and d is the size check's
    return !(
      MathAbs(v[1] as number) <= 0.001 &&
      MathAbs(v[2] as number) <= 0.001 &&
      (v[0] as number) > 0 &&
      (v[3] as number) > 0
    );
  };
  /** The element's parent for the transform walk: through a shadow root to its host. */
  const parentOf = (el: ComposerElement): ComposerElement | undefined => {
    const up = el.assignedSlot ?? el.parentElement;
    if (up != null) {
      return up;
    }
    // only a shadow root has a host (`document.host` is named access to any `<form name=host>`)
    const root = el.getRootNode?.();
    return root?.nodeType === SHADOW_ROOT_NODE ? root.host : undefined;
  };
  /** Is `win` a DIRECT child frame of this window? Readable cross-origin (`parent` is), unlike its document. */
  const self = opts.selfWindow ?? window;
  /** Does this composer's script receive events? WebKit runs an injected script in a document without `allow-scripts` (a sandboxed frame, or a
   *  `Content-Security-Policy: sandbox` page, top or framed) but delivers it NO events, `message` and `scroll` included: its rects go stale and it never
   *  hears its sub-frames. Asked of an injected script only (a parent-side attachment listens from the parent's realm): `undefined` where it is not asked,
   *  and a probe that throws counts as unheard. */
  const probeHearing = (): boolean | undefined => {
    if (opts.selfWindow !== undefined || window?.dispatchEvent === undefined) {
      return undefined;
    }
    let heard = false;
    const listen = (): void => {
      heard = true;
    };
    try {
      window.addEventListener(HEARING_PROBE, listen);
      try {
        window.dispatchEvent(newEvent(document, HEARING_PROBE));
      } finally {
        window.removeEventListener(HEARING_PROBE, listen);
      }
    } catch {
      return false;
    }
    return heard;
  };
  const hearing = probeHearing();
  const deaf = !isTopFrame && hearing === false;
  /** The top script's probe went unheard: the whole view is masked if the parser confirms that this document runs no scripts ({@link isBlind}). */
  const topUnheard = isTopFrame && hearing === false;
  /** What a report tells the parent about this script, between frames only. `h: 1` is the PROOF that it was heard: a parent lifts a sandboxed frame's mask
   *  for nothing less (the whole-frame answer of a failed post carries none). `h: 0` says it receives no events: the parent masks the frame whole. */
  const unheardMark = deaf ? { h: 0 as const } : {};
  const proof = hearing === true ? { h: 1 as const } : unheardMark;
  const silent = opts.maskSilentFrames === true || deaf;
  /** Does the PARSER say that this document runs no scripts? `<noscript>` is parsed into elements only then, whatever a page does to events (a page whose
   *  scripts do not run cannot tamper with anything). Only the HTML parser: the XML one of an XHTML page always makes elements. Asked ONCE (under Trusted
   *  Types the attempt is a violation the page reports); `undefined` = it could not be asked. */
  const askParser = (): boolean | undefined => {
    try {
      const doc = document as unknown as {
        contentType?: string;
        createElement(tag: string): {
          innerHTML: string;
          firstElementChild?: { childElementCount?: number } | null;
        };
      };
      if (doc.contentType !== 'text/html') {
        return undefined;
      }
      const box = doc.createElement('div');
      // biome-ignore lint/plugin: the PARSER is what is asked; under Trusted Types this throws and the media feature answers instead
      box.innerHTML = '<noscript><i></i></noscript>';
      return box.firstElementChild?.childElementCount === 1;
    } catch {
      return undefined;
    }
  };
  let parsed: { answer: boolean | undefined } | undefined;
  /** The parser's word, or the `scripting` media feature's where the parser cannot be asked (asked again each time: WebKit says no at document start). */
  const runsNoScripts = (): boolean => {
    parsed ??= { answer: askParser() };
    if (parsed.answer !== undefined) {
      return parsed.answer;
    }
    try {
      const media = window as unknown as { matchMedia?(query: string): { matches?: unknown } };
      return media.matchMedia?.('(scripting: none)').matches === true;
    } catch {
      return false;
    }
  };
  let recovered = false;
  let blindConfirmed = false;
  /** Is this a TOP page that runs no scripts (an unheard probe AND the parser's word, #904)? Asked at each compose until it says yes. */
  const isBlind = (): boolean => {
    if (!topUnheard || recovered) {
      return false;
    }
    if (!blindConfirmed && runsNoScripts()) {
      blindConfirmed = true;
      onError?.(new Error('Bugsee: this page runs no scripts, so the whole WebView is masked'));
    }
    return blindConfirmed;
  };
  /** This document's instance id and a post counter, sent with every bubble: a parent tells a NEW document's report from the old one's by the id, and a report sent after a given load by the counter. */
  instanceCounter += 1;
  const instance = `${DateNow().toString(36)}.${instanceCounter.toString(36)}.${Math.random().toString(36).slice(2, 8)}`;
  let postSeq = 0;
  /** Set once this document said goodbye (pagehide): it posts nothing more (a page's own later `pagehide` listener may still change the DOM), until restored from the bfcache. */
  let farewell = false;
  /** A sub-frame says `u: 1` while its document has not painted (#965). */
  let paint: PaintWait | undefined;
  const unpaintedMark = (): { u?: 1 } => (paint?.pending() ? { u: 1 } : {});
  const nextSeq = (): number => {
    postSeq += 1;
    return postSeq;
  };
  /** Per child window (weakly: a removed frame must not be kept alive): its last report's instance and counter, the windows whose frame loaded a document that has not reported since (their mask is on), and what was last heard when that load happened. */
  const reportedInstance = new WeakMap<object, string | undefined>();
  const reportedSeq = new WeakMap<object, number>();
  /** The windows whose LAST stored areas came with the proof that the reporting script receives events (#895). */
  const proven = new WeakSet<object>();
  /** The windows whose LAST script report said it receives no events (#904), with the script instance that said so and the document the window showed then
   *  (undefined: unreadable): masked whole, whatever it lists. */
  const unheard = new WeakMap<object, { doc: unknown; n: string | undefined }>();
  const staleWins = new WeakSet<object>();
  const loadMark = new WeakMap<object, { n: string | undefined; q: number }>();
  /** Masked whole until a report newer than the last one heard: another instance, or a later counter. */
  const holdStale = (win: object): void => {
    loadMark.set(win, { n: reportedInstance.get(win), q: reportedSeq.get(win) ?? -1 });
    staleWins.add(win);
  };
  // WHEN A FRAME IS HELD (#965). Per child window, kept here; a report's `u: 1` says "I have not painted".
  //   E  nothing shown yet (new, loading its first document, an empty `about:blank` that is read or waits for its `src`)  a report: never held -> F with fields, else N; a load heard first -> L
  //   N  the last document heard or read listed NO masked area (its own, or a nested frame's)   a new one's `u: 1`: not held -> F or N; a load heard first -> L
  //   F  fields, or unknown, may be on screen (listed; loaded silent; there at start  a new one's `u: 1` -> H
  //      and not read from here)
  //   L  a load was just heard in E or N, a report sent before it may still be queued  ONE report, or the task: not held -> F or N; after the task (100 ms at the latest) -> F
  //   H  held: the whole frame                                                        a report without `u` -> F or N (its own post at `load` still has it)
  // A window already in F or H never goes to L. A document with no script reports nothing: the load and farewell rules mask it as they do.
  /** Per window, the last document heard: named by its script's instance, or by the document itself where this frame reads it (a late report of the
   *  old one must not name the new). */
  const shownDocs = new WeakMap<object, unknown>();
  /** The windows where secure fields may be on screen: the last document heard listed some (and had painted, or was the first), or the window showed
   *  one nothing was heard from (there at start, loaded silent). */
  const mayShowFields = new WeakSet<object>();
  /** The windows whose `load` was taken for a silent one in this task: a message posted before a `load` is handled after it, so a report that is already on
   *  its way is of the document that loaded, not of a later one. Kept with the time it ends at the latest: a page can clear the timer. */
  const justLoaded = new WeakMap<object, number>();
  const ON_ITS_WAY_MS = 100;
  /** A frame there at start, or one that loaded. Where what it shows now was not heard from, it may show anything; an empty `about:blank` shows nothing. */
  const noteShown = (el: ComposerElement, onLoad: boolean): void => {
    try {
      const win = frameWindow(el) as object | null | undefined;
      if (win == null) {
        return;
      }
      // there at start, loaded, and read from here: what it shows is what is read. One still loading may be leaving another
      // never read from here: what is put into it without a `load` is not seen, so an empty one shows nothing only where it is read
      const read = !silent && el.getAttribute?.('sandbox') == null;
      const readNow = !onLoad && read && isComplete(documentOf(win));
      // ...unless it is the empty document before the one the element asks for: nothing was put there to be seen
      const blank = (): boolean => (read || asksForMore(el)) && isEmptyBlank(win);
      if (!readNow && (shownDocs.has(win) ? staleWins.has(win) : !blank())) {
        // never for a window that was to be held before this load: the report behind the load is then the held document's own (its post at `load`)
        const couldPass = onLoad && !mayShowFields.has(win);
        mayShowFields.add(win); // before the timer: a page's own that throws must not cost the hold
        if (couldPass) {
          setTimeout(() => justLoaded.delete(win), 0); // first: where no timer can be set, the hold has no exception
          justLoaded.set(win, DateNow() + ON_ITS_WAY_MS);
        }
      }
    } catch (error) {
      reportCompose(error);
    }
  };
  const isComplete = (doc: unknown): boolean =>
    (doc as { readyState?: unknown } | undefined)?.readyState === 'complete';
  const asksForMore = (el: ComposerElement): boolean =>
    !!el.getAttribute?.('src') &&
    /^(?:https?|data|blob|file):/i.test(String((el as ComposerElement & { src?: unknown }).src));
  const isEmptyBlank = (win: unknown): boolean => {
    const doc = documentOf(win) as
      | { URL?: unknown; body?: { firstChild?: unknown } | null }
      | undefined;
    return doc?.URL === 'about:blank' && doc.body?.firstChild == null;
  };
  /** Takes note of a report, and answers whether it is from a NEW document that has not painted (`u: 1`) where fields may be on screen (#965): the old
   *  pixels may still be there, so the frame is, or stays, masked whole until a report without the mark. */
  const heldUnpainted = (
    u: unknown,
    win: object,
    n: unknown,
    doc: unknown,
    listed: boolean,
  ): boolean => {
    const shown = shownDocs.get(win);
    const same = shownDocs.has(win) && (shown === n || shown === doc);
    const until = justLoaded.get(win);
    let onItsWay = false;
    if (until !== undefined) {
      justLoaded.delete(win); // one report, whatever it says
      try {
        onItsWay = DateNow() <= until; // the clock is read only here: a page's own may throw, and the report must not be lost
      } catch (error) {
        reportCompose(error);
      }
    }
    const held = u === 1 && !same && mayShowFields.has(win) && !onItsWay;
    if (held) {
      holdStale(win);
      return true;
    }
    shownDocs.set(win, n ?? doc);
    if (listed) {
      mayShowFields.add(win);
    } else {
      mayShowFields.delete(win);
    }
    return false;
  };
  /** The windows whose last report said `u: 1`. The next one without it may bring nothing but that: native is told nothing then. */
  const saidUnpainted = new WeakMap<object, boolean>();
  const noteMark = (win: object, u: unknown): boolean => {
    const before = saidUnpainted.get(win);
    saidUnpainted.set(win, u === 1);
    return before === true && u !== 1;
  };
  const areaKey = (a: SecureArea): string =>
    `${a.type},${a.top},${a.left},${a.bottom},${a.right},${a.focused}`;
  /** (not `JSONStringify`: a page's own `toJSON` would make every set the same) */
  const sameAreas = (a: readonly SecureArea[] | undefined, b: readonly SecureArea[]): boolean => {
    if (a?.length !== b.length || (a === COLLAPSED) !== (b === COLLAPSED)) {
      return false;
    }
    for (let i = 0; i < b.length; i += 1) {
      if (areaKey(a[i] as SecureArea) !== areaKey(b[i] as SecureArea)) {
        return false;
      }
    }
    return true;
  };
  /** A frame loaded. If it reported before, the document in it may be NEW and silent: its mask is on until a report that is provably not the old document's (a new instance, or one sent after this load). Only for a frame that is masked until it reports: any under `maskSilentFrames`, a sandboxed or held one in every mode. */
  const noteLoad = (event: unknown): void => {
    try {
      const target = (event as { target?: unknown } | undefined)?.target as
        | ComposerElement
        | undefined;
      const win = (target && frameWindow(target)) as object | null | undefined;
      if (win == null || !mapHas(childAreas, win)) {
        return; // not a frame, or one that never reported (silent already)
      }
      if (!silent && !holds(sandboxedFrames(), target as ComposerElement)) {
        return; // only a frame that is masked until it reports can go stale (every frame under maskSilentFrames, a sandboxed one always)
      }
      holdStale(win);
      source.invalidate();
      emit();
    } catch (error) {
      reportCompose(error);
    }
  };
  /** A pending frame loaded without having reported. A document that cannot be read stays masked whole until its script reports. */
  const landed = (el: ComposerElement): void => {
    try {
      const win = frameWindow(el);
      if (win != null && documentOf(win) === undefined) {
        markStale(win);
      } // a readable one was attached to by the reconciliation just made, which posts
    } catch (error) {
      reportCompose(error);
    }
  };
  let loadHandler: ((event?: unknown) => void) | undefined;
  /** The shadow roots whose `load` events this frame hears (a load does not cross a shadow boundary). */
  const hookedRoots = new WeakMap<object, (e: unknown) => void>();
  const hookShadowLoads = (): void => {
    if (loadHandler === undefined) {
      return;
    }
    for (const root of shadow.roots() as unknown as Array<{
      addEventListener?: (t: string, l: (e: unknown) => void, c: boolean) => void;
      removeEventListener?: (t: string, l: (e: unknown) => void, c: boolean) => void;
    }>) {
      if (hookedRoots.has(root) || root.addEventListener === undefined) {
        continue;
      }
      const onLoad = loadHandler;
      // only a FRAME's load matters here: an image load must not rescan every root
      const handler = (event: unknown): void => {
        let frame = true; // unreadable: treated as a frame, whose handling reports it
        try {
          const { target } = event as { target?: unknown };
          frame = target != null && frameWindow(target) != null;
        } catch {
          // a page-defined getter must not throw out of the listener
        }
        if (frame) {
          onLoad(event);
        }
      };
      hookedRoots.set(root, handler); // weakly: the tracker holds its roots weakly too, a closure per root would pin every discarded one
      root.addEventListener('load', handler, true);
      if (rootsAreLate) {
        coverLoaded(root as unknown as QueryRoot);
      }
    }
  };
  /** Set once the roots there at start are hooked. */
  let rootsAreLate = false;
  /** A root first hooked after start may hold a frame that loaded with nothing listening (a root the parser attached,
   *  #920): an unreadable one that never reported is masked whole until it does. */
  const coverLoaded = (root: QueryRoot): void => {
    for (let t = 0; t < FRAME_TAGS.length; t += 1) {
      const frames = queryAll<ComposerElement>(root, FRAME_TAGS[t] as string);
      for (let i = 0; i < frames.length; i += 1) {
        try {
          const win = frameWindow(frames[i]);
          if (win != null && !childAreas.has(win)) {
            if (documentOf(win) === undefined) {
              markStale(win);
            }
            noteShown(frames[i] as ComposerElement, false); // unless it is read from here, it may show anything (#965)
          }
        } catch (error) {
          reportCompose(error);
        }
      }
    }
  };
  /** The `<iframe sandbox>` elements (document and known shadow roots) whose sandbox lacks the `allow-scripts` token (#879): such a frame can never run a
   *  frame script wherever nothing is injected (Android / Chromium), so it never reports; where native injects one anyway (iOS) it does, without the proof.
   *  Masked whole until its current window sends a report WITH the proof (#895), in EVERY mode (whatever `maskSilentFrames` says). Split on ASCII whitespace, case-insensitive; an attribute that cannot be read
   *  (or is null) fails closed.
   *  A frame once seen like that is HELD under the same rule for as long as it keeps that browsing context, whatever its attribute says later: the browser applies
   *  a widened attribute only at the next navigation, so the script-less document stays. A `load` is no proof the new flags apply (Chromium commits an already
   *  started navigation with the old ones), so only a proven report unmasks it, by field; a new browsing context (an element re-inserted in a later task) is judged afresh.
   *  One attribute-selector query per root, plus one for all iframes once a frame has been held. */
  /** The window each held frame element had when it was last seen restrictive (weakly: a removed frame is not kept alive). */
  const held = new WeakMap<ComposerElement, unknown>();
  let anyHeld = false;
  /** Whether the last compose saw a sandboxed frame: a default-mode page without one pays no query on a focus change. */
  let anySandboxed = false;
  /** Does this `sandbox` value hold the `allow-scripts` token? Split on ASCII whitespace ONLY, as the browser tokenizes: a NBSP / vertical tab joins tokens into one unknown token (no scripts). */
  const allowsScripts = (sandbox: string): boolean => {
    const tokens = sandbox.toLowerCase().split(/[\t\n\f\r ]+/);
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i] === 'allow-scripts') {
        return true;
      }
    }
    return false;
  };
  const hold = (el: ComposerElement): void => {
    held.set(el, frameWindow(el));
    anyHeld = true;
  };
  /** A restriction added and widened again before any compose read it (in one task, a navigation in between) shows only in the OLD value of a later record. */
  const holdFromRecords = (records: ArrayLike<unknown> | undefined): void => {
    for (const record of ArrayFrom(records ?? [])) {
      const { attributeName, oldValue, target } = record as {
        attributeName?: string | null;
        oldValue?: string | null;
        target?: ComposerElement;
      };
      if (attributeName === 'sandbox' && oldValue != null && !allowsScripts(oldValue)) {
        try {
          hold(target as ComposerElement); // reads a page-reachable property: never throws into the page or skips the rest of the batch
        } catch (error) {
          reportCompose(error);
        }
      }
    }
  };
  const sandboxedFrames = (): ComposerElement[] => {
    const out: ComposerElement[] = [];
    const boxed = inRoots('iframe[sandbox]');
    for (let i = 0; i < boxed.length; i += 1) {
      const el = boxed[i] as ComposerElement;
      let scripts: boolean;
      try {
        scripts = allowsScripts(el.getAttribute?.('sandbox') ?? '');
      } catch {
        scripts = false;
      }
      if (!scripts) {
        out[out.length] = el;
        hold(el);
      }
    }
    if (anyHeld) {
      const all = inRoots('iframe');
      for (let i = 0; i < all.length; i += 1) {
        const el = all[i] as ComposerElement;
        if (held.has(el) && held.get(el) === frameWindow(el) && !holds(out, el)) {
          out[out.length] = el;
        }
      }
    }
    return out;
  };
  /** May this frame's mask stay lifted, and its reported areas be placed? Its window has reported, has not loaded anew since and, for a sandboxed or held
   *  frame, the report proves that its script receives events: one that receives none cannot keep its rects fresh (#895). */
  const reportCovers = (el: ComposerElement, sandboxed: readonly ComposerElement[]): boolean => {
    const win = windowOf(el);
    return (
      win != null &&
      mapHas(childAreas, win) &&
      !staleWins.has(win as object) &&
      !unheard.has(win as object) &&
      !(holds(sandboxed, el) && !proven.has(win as object))
    );
  };
  /** The ONE set of frame elements that are masked whole until a report covers them ({@link reportCovers}): every one under `maskSilentFrames`; in every mode
   *  a sandboxed or held one (#879), one whose attachment went stale (#893), one whose script said farewell (#896),
   *  and one still loading its first document (#921). */
  const wholeUntilReport = (
    list: readonly ComposerElement[],
    sandboxed: readonly ComposerElement[],
  ): ComposerElement[] => {
    const out: ComposerElement[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const el = list[i] as ComposerElement;
      if (silent || staleWins.has(windowOf(el) as object) || unheard.has(windowOf(el) as object)) {
        out[out.length] = el;
      }
    }
    addNew(out, pendingNow());
    addNew(out, sandboxed);
    return out;
  };
  let lastFocused = '';
  let focusFailures = 0;
  /** Which frame / embed elements hold the focus of their own tree, as a signature (the cheap part of the layout check: no compose). */
  const focusedFrames = (): string => {
    let out = '';
    let i = 0;
    // (under `maskSilentFrames` the set holds every frame, reported ones too)
    for (const el of [
      ...wholeUntilReport(frames(), sandboxedFrames()),
      ...(silent ? inRoots('embed') : []),
    ]) {
      if (isActiveElement(el)) {
        out += `${i},`;
      }
      i++;
    }
    return out;
  };
  /** Record which frame holds the focus, as of the push being made. */
  const rememberFocus = (): void => {
    try {
      lastFocused = focusedFrames();
    } catch (error) {
      reportCompose(error);
      lastFocused = `!${focusFailures++}`; // unknown: the first focus event pushes
    }
  };
  const anyWholeWindow = (): boolean => {
    for (const win of childAreas.keys()) {
      if (staleWins.has(win as object) || unheard.has(win as object)) {
        return true;
      }
    }
    return false;
  };
  /** Is this frame element the focused element of its own tree (the document, or the shadow root it sits in)? Then the soft keyboard may be up for a field inside it. */
  const isActiveElement = (el: ComposerElement): boolean => {
    try {
      const root = el.getRootNode?.() as { activeElement?: unknown } | undefined;
      return root?.activeElement === el;
    } catch {
      return true; // unreadable: claim it (the keyboard-hide signal over-masks, never under-masks)
    }
  };
  const isDirectChild = (win: unknown): boolean =>
    // `window` itself is its own parent in the top frame, hence the `!==`; the listener exists only when `window` does
    win != null && win !== self && windowParent(win) === self;
  /** A direct child whose window is still open: if it has no frame element now (not found yet, moved out of sight, an
   *  `<embed>`), it may still hold secure fields, so this frame is masked WHOLE until it is found or the window closes. */
  const isOpenDirectChild = (win: unknown): boolean =>
    isDirectChild(win) && (win as { closed?: unknown }).closed !== true;

  /** Compose own areas + every child's (re-mapped by its frame element's CURRENT offset); a removed frame is GC'd.
   *  A direct child that has no frame element yet is masked WHOLE (fail closed) until it is placed or its window closes.
   *  A child over {@link MAX_CHILD_AREAS} is already marked {@link COLLAPSED} and contributes its iframe's own
   *  rect. If the total still exceeds {@link MAX_COMPOSED_AREAS}, the largest children collapse until it fits. */
  let unstamp: (() => void) | undefined;
  /** The frame elements the last compose() masked that a stylesheet edit could move (#913), with the rects it read: those with
   *  reported secure areas, and those masked whole that are not still loading. */
  const seenFrames = new MapCtor<
    ComposerElement,
    ReturnType<ComposerElement['getBoundingClientRect']>
  >();
  const compose = (): SecureArea[] => {
    seenFrames.clear();
    if (startFailed) {
      // start() failed after the source attached (#785): no child bubble can ever arrive, so the frame's own rects alone would leave every
      // sub-frame unmasked. Every compose, push and pull answers whole-frame until a start() succeeds.
      return [failClosedArea()];
    }
    if (isBlind()) {
      return [BLIND_AREA];
    }
    const list = frames();
    const sandboxed = sandboxedFrames();
    anySandboxed = sandboxed.length > 0;
    const hosts = lazyHosts();
    let wholeFrame = attachFailed; // a readable child we could not attach to is an unmasked one
    let wholeFocus = false; // an unplaced child held (or, never read, may have held) the focused field
    const kids: Array<{
      areas: readonly SecureArea[];
      rect: ReturnType<ComposerElement['getBoundingClientRect']>;
      /** Collapsed to its iframe rect; `focus` is then whether that rect carries the soft-keyboard flag. */
      collapsed: boolean;
      focus: boolean;
      /** Where the framed document's viewport starts inside the border box: border + padding (x, y). */
      inset: readonly [number, number];
    }> = [];
    mapEach(childAreas, (areas, win) => {
      const frame = frameIn(list, win);
      if (frame === undefined) {
        if (isOpenDirectChild(win)) {
          wholeFrame = true; // a frame we cannot place may hold secure fields: mask this frame whole
          wholeFocus ||= areas === COLLAPSED || areas.some((a) => a.focused === true);
        } else {
          childAreas.delete(win); // the frame was removed — drop its stale rects
        }
        return;
      }
      if (!reportCovers(frame, sandboxed)) {
        return; // a NEW document in this frame (the old one's rects are stale) or rects that cannot be kept fresh: the whole-frame rect below covers it
      }
      // An over-cap child was never read, so whether it holds the focused field is UNKNOWN: claim it does (the
      // keyboard-hide signal then over-masks, never under-masks).
      const rect = rectOf(frame);
      if (areas === COLLAPSED || areas.length > 0) {
        seenFrames.set(frame, rect); // an iframe with nothing secure costs nothing
      }
      // a frame placed by a scale / zoom / rotation cannot place its child's coordinates: mask it whole, as a collapsed child (#792)
      const unplaceable = areas.length > 0 && isTransformed(frame, rect, hosts);
      kids[kids.length] = {
        areas,
        rect,
        collapsed: areas === COLLAPSED || unplaceable,
        focus: areas === COLLAPSED || (unplaceable && areas.some((a) => a.focused === true)),
        inset: contentInset(frame),
      };
    });
    const addWhole = (el: ComposerElement, watched = true): void => {
      const rect = rectOf(el);
      if (watched) {
        seenFrames.set(el, rect);
      }
      kids[kids.length] = {
        areas: [],
        rect,
        collapsed: true,
        focus: isActiveElement(el),
        inset: [0, 0],
      };
    };
    if (silent) {
      // an <embed type="text/html"> hosts a document but has no window to report from: always masked whole
      const embeds = inRoots('embed');
      for (let i = 0; i < embeds.length; i += 1) {
        addWhole(embeds[i] as ComposerElement);
      }
    }
    // every frame element that is masked until it reports (see `wholeUntilReport`) and whose report does not cover it (see `reportCovers`) is secure as a
    // whole: its own bounding rect covers it however it is placed (a transform only grows the box)
    const whole = wholeUntilReport(list, sandboxed);
    for (let i = 0; i < whole.length; i += 1) {
      if (!reportCovers(whole[i] as ComposerElement, sandboxed)) {
        const el = whole[i] as ComposerElement;
        addWhole(el, !isPending(el)); // one still loading is left as it is: nothing is observed during a load
      }
    }
    let total = ownAreas.length + (wholeFrame ? 1 : 0); // the whole-frame rect below is one more area
    for (const k of kids) {
      total += k.collapsed ? 1 : k.areas.length;
    }
    while (total > MAX_COMPOSED_AREAS) {
      let biggest: (typeof kids)[number] | undefined;
      for (const k of kids) {
        if (
          !k.collapsed &&
          k.areas.length > 1 &&
          (biggest === undefined || k.areas.length > biggest.areas.length)
        ) {
          biggest = k;
        }
      }
      if (biggest === undefined) {
        // nothing left to collapse (own areas, or a swarm of frames): mask the whole frame, and keep the keyboard signal
        // when any area is (or, for a collapsed child never read, may be) the focused one
        const focus =
          kids.some((k) => k.focus || k.areas.some((a) => a.focused === true)) ||
          wholeFocus ||
          ownAreas.some((a) => a.focused === true);
        return [focus ? FAIL_CLOSED_FOCUSED_AREA : FAIL_CLOSED_AREA];
      }
      total -= biggest.areas.length - 1;
      biggest.collapsed = true;
      biggest.focus = biggest.areas.some((a) => a.focused === true); // its `focused` field survives the collapse
    }
    const result: SecureArea[] = [];
    append(result, ownAreas);
    for (let k = 0; k < kids.length; k += 1) {
      const { areas, rect: r, collapsed, focus, inset } = kids[k] as (typeof kids)[number];
      if (collapsed) {
        result[result.length] = {
          type: focus ? 'text' : 'hidden',
          top: r.top,
          left: r.left,
          bottom: r.bottom,
          right: r.right,
          ...(focus ? { focused: true as const } : {}),
        };
      } else {
        // the child's rects are relative to its content viewport: from the content origin, not the border-box origin (#783),
        // and clipped to the frame (a nested fail-closed 1e7 area must mask the iframe, not the whole page; #793)
        const placed = offset(areas, r.left + inset[0], r.top + inset[1], true);
        const boxLeft = MathFloor(r.left);
        const boxTop = MathFloor(r.top);
        const right = MathCeil(r.right);
        const bottom = MathCeil(r.bottom);
        // a frame rect that is not finite or is inverted cannot clip anything: leave the areas as they are (an overflow then
        // fails closed in `bound`), never drop them
        if (
          !NumberIsFinite(boxLeft + boxTop + right + bottom) ||
          r.right < r.left ||
          r.bottom < r.top
        ) {
          append(result, placed);
          continue;
        }
        // the content box (border + padding in); when they exceed the rect (a hidden frame keeps its UA border at 0 x 0) the content
        // box is inverted: clip to the border box instead, never keep a child's whole-page fail-closed area
        const contentLeft = MathFloor(r.left + inset[0]);
        const contentTop = MathFloor(r.top + inset[1]);
        const left = contentLeft > right ? boxLeft : contentLeft;
        const top = contentTop > bottom ? boxTop : contentTop;
        let focusLost = false;
        for (let i = 0; i < placed.length; i += 1) {
          const a = placed[i] as SecureArea;
          const l = MathMax(a.left, left);
          const t = MathMax(a.top, top);
          const rt = MathMin(a.right, right);
          const bt = MathMin(a.bottom, bottom);
          if (rt > l && bt > t) {
            result[result.length] = { ...a, left: l, top: t, right: rt, bottom: bt };
          } else if (a.focused === true) {
            focusLost = true;
          }
        }
        // a FOCUSED area clipped away (scrolled out, an off-screen hidden input, a 0 x 0 field) still owes the keyboard signal:
        // claim it for the frame rect (over-masks, never under-masks)
        if (focusLost) {
          result[result.length] = {
            type: 'text',
            top: boxTop,
            left: boxLeft,
            bottom,
            right,
            focused: true,
          };
        }
      }
    }
    if (
      wholeFrame &&
      !ownAreas.some((o) => o === FAIL_CLOSED_AREA || o === FAIL_CLOSED_FOCUSED_AREA)
    ) {
      result[result.length] = wholeFocus ? FAIL_CLOSED_FOCUSED_AREA : FAIL_CLOSED_AREA; // (once: the source may already have answered whole-frame)
    }
    return result;
  };

  /** The last gate before anything leaves this frame (the COUNT is already bounded by `compose`): a coordinate that went non-finite (two huge finite values
   *  summed) would be stringified as `null`, which native cannot place; answer with the whole-frame rect instead. */
  const bound = (areas: SecureArea[]): SecureArea[] => {
    for (const a of areas) {
      if (
        !(
          NumberIsFinite(a.top) &&
          NumberIsFinite(a.left) &&
          NumberIsFinite(a.bottom) &&
          NumberIsFinite(a.right)
        )
      ) {
        // keep the keyboard signal: a focused (or claimed-focused) area in the input survives the whole-frame answer
        return [
          areas.some((x) => x.focused === true) ? FAIL_CLOSED_FOCUSED_AREA : FAIL_CLOSED_AREA,
        ];
      }
    }
    return areas;
  };

  // REPEATED EMPTY SETS (#911, top frame). Native pulls on each `secure`. An EMPTY set with no child field in it, read as a pull reads it, has nothing that
  // can move, so no extra pull can correct anything (a clipped child field leaves the set empty and can move into view: not held). A repeat of it is delayed, not dropped (it is what gets a lost or failed pull another try). Any other set is posted as it comes.
  /** When native last got an EMPTY set (a push or a pull answer); undefined: the last thing it got was not empty, or is unknown. */
  let emptySentAt: number | undefined;
  let repeatTimer: unknown;
  let waiting = false; // a delayed post is due: a callback of a dropped one does nothing
  const noteSent = (areas: readonly SecureArea[]): void => {
    emptySentAt = undefined;
    try {
      if (areas.length === 0) {
        emptySentAt = DateNow();
      }
    } catch {
      // no clock: nothing is ever held
    }
  };
  /** Is this an empty set that native already has? If so, how long its repeat waits; else 0 (also for NaN, a clock that jumped either way, and a set whose time is up). */
  const repeatsEmpty = (composed: readonly SecureArea[]): number => {
    try {
      if (
        emptySentAt === undefined ||
        composed.length !== 0 ||
        // a child's field clipped out of its frame is a set that can move
        ArrayFrom(childAreas.values()).some((areas) => areas.length !== 0)
      ) {
        return 0;
      }
      const wait = emptySentAt + REPEAT_MS - DateNow();
      return wait > 0 && wait <= REPEAT_MS ? wait : 0;
    } catch {
      return 0;
    }
  };
  const cancelRepeat = (): void => {
    waiting = false; // also forgets a timer that the page cleared
    try {
      clearTimeout(repeatTimer as number);
    } catch {
      // a throwing page timer: its callback does nothing now
    }
  };
  /** Delay such a repeat until the last post is REPEAT_MS old; false where no timer takes it. One wait at a time, never put off. */
  const holdRepeat = (wait: number): boolean => {
    try {
      if (!waiting) {
        waiting = true;
        repeatTimer = setTimeout(() => {
          if (waiting) {
            waiting = false;
            emptySentAt = undefined; // the delayed post goes out whatever the clock says
            emit();
          }
        }, wait);
      }
      return repeatTimer != null; // nothing taken: post now (a callback that runs all the same then does nothing)
    } catch {
      return false; // a page with no (or a throwing) timer: post now
    }
  };

  // THE FIRST REPORT OF A CHILD FRAME (#926). An empty set posted while the document is still being parsed says "nothing to mask" about
  // fields not parsed yet: the parent lifts the frame's whole-frame cover and the fields put it back. So it is not sent. The first report
  // leaves with the first field, at DOMContentLoaded, at `load`, or after FIRST_REPORT_WAIT_MS, and the frame stays covered until then.
  /** True until the first report has left. */
  let unreported = true;
  /** Ends the wait; undefined where nothing is held. */
  let endHold: (() => void) | undefined;
  /** When the wait is over, counted from the first hold: a restart does not start it again. */
  let holdUntil: number | undefined;
  const parsing = (): boolean => {
    try {
      return (document as unknown as { readyState?: unknown }).readyState === 'loading';
    } catch {
      return false; // unknown: report
    }
  };
  /** Is an empty first report still to be held back? Asked at each push: past the bound it is not, whatever became of the timers. */
  const holding = (): boolean =>
    endHold !== undefined && DateNow() < (holdUntil as number) && parsing();
  /** `document.close()` raises its events before the change observer has run: read the fields AND the frames as they are now. */
  const readAgain = (): void => {
    ownAreas = source.snapshot(); // first: an attachment made by the reconciliation emits at once
    syncAttachments();
  };
  const holdFirstReport = (): void => {
    endHold?.(); // a restart: never two listeners
    // a script that receives no events must say so at once (`h: 0`), and neither a listener nor a later read would reach it
    if (isTopFrame || deaf || !unreported || opts.selfWindow !== undefined || !parsing()) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = (event?: unknown): void => {
      // a page-made event ends nothing, and neither does a timer that outlived its hold
      if (endHold !== end || (event as { isTrusted?: unknown } | undefined)?.isTrusted === false) {
        return;
      }
      end();
      readAgain();
      emit();
    };
    const end = (): void => {
      endHold = undefined;
      try {
        clearTimeout(timer);
        window?.removeEventListener('DOMContentLoaded', release, true);
      } catch (error) {
        onError?.(error);
      }
    };
    endHold = end;
    try {
      // on the window, in the capture phase: registered at document start, ahead of any listener the page adds
      window?.addEventListener('DOMContentLoaded', release, true);
      holdUntil ??= DateNow() + FIRST_REPORT_WAIT_MS;
      timer = setTimeout(release, MathMax(0, holdUntil - DateNow()));
    } catch (error) {
      end();
      onError?.(error); // no way to come back to it: report at once
    }
  };

  // A stylesheet edit that moves a frame element changes nothing inside its document and leaves no record here (#913, step 2): the
  // same watch as for fields, over the frame elements. Nothing for a page without such a frame, and nothing while the page loads.
  let frameWatch: ReturnType<typeof createSecureWatch> | undefined;
  const loading = (): boolean => {
    try {
      const state = (document as unknown as { readyState?: unknown }).readyState;
      return state === 'loading' || state === 'interactive';
    } catch {
      return false;
    }
  };
  /** Answers whether a watched frame is new, or not where it was at the last call. */
  const watchFrames = (): boolean => {
    if (stopped || (frameWatch === undefined && seenFrames.size === 0)) {
      return false;
    }
    if (loading()) {
      return false; // the source recomputes on the window's `load`: the watch starts from that post
    }
    frameWatch ??= createSecureWatch({
      document,
      busy: () => source.busy(),
      moved: () => source.moved(),
      // The end of a scroll's hold: a rule may have moved a frame since its last event.
      settled: () => source.refresh(),
      ...(opts.intersectionObserver !== undefined
        ? { intersectionObserver: opts.intersectionObserver }
        : {}),
      ...(opts.requestAnimationFrame !== undefined
        ? { requestAnimationFrame: opts.requestAnimationFrame }
        : {}),
    });
    return frameWatch.sync(seenFrames);
  };

  /** Emit: top frame → composed+scrolled to native; child frame → bubble composed (viewport) to the parent. */
  const emit = (): void => {
    if (stopped) {
      return; // a stopped composer publishes nothing, even if a listener could not be removed (#744)
    }
    if (signal?.skip() === true) {
      return; // native has not pulled since the last signal: its pull reads what is there then (#962)
    }
    let composed = composeOrFailClosed();
    // The wait is over, and this push comes before the change observer's own re-read (a frame attached from its first callback emits at
    // once): read the fields now, or the set that ends the wait may miss them (#926)
    if (endHold !== undefined && composed.length === 0 && !holding()) {
      endHold();
      ownAreas = source.snapshot();
      composed = composeOrFailClosed();
    }
    const repeat = isTopFrame && !stopped && repeatsEmpty(composed) !== 0;
    if (repeat) {
      // held only if a FRESH read, as a pull makes it, is empty too: the child documents reconciled and the own fields re-read
      syncAttachments();
      ownAreas = source.snapshot();
      composed = composeOrFailClosed();
    }
    if (stopped) {
      return; // an onError reached from the compose failure stopped the composer: publish nothing after stop() returns
    }
    watchFrames();
    // the focus baseline is what THIS push claims: a frame focused before it turned masked whole must push again when the focus leaves it
    if (claimsFocus(composed)) {
      rememberFocus();
    } else {
      lastFocused = ''; // what was published claims no keyboard: the next frame to take focus is a change (the signature is positional, a replaced frame reads the same)
    }
    if (stopped) {
      return; // an onError reached from the focus read stopped the composer
    }
    try {
      if (isTopFrame) {
        const wait = repeat ? repeatsEmpty(composed) : 0; // looked at again: the fresh read may have found something
        if (!(wait !== 0 && holdRepeat(wait))) {
          const out = bound(documentAbsolute(composed));
          onCompose?.(out);
          cancelRepeat(); // delivered: it carries what a waiting post would have
          noteSent(out);
        }
      } else if (!farewell && composed.length === 0 && holding()) {
        source.invalidate(); // nothing was sent: the next check must come here again
      } else if (!farewell) {
        endHold?.();
        unreported = false;
        (window && windowParent(window))?.postMessage(
          {
            [BUBBLE_KEY]: BUBBLE_VERSION,
            areas: bound(composed),
            n: instance,
            q: nextSeq(),
            ...proof,
            ...unpaintedMark(),
            // a report of the initial `about:blank` must not end a parent's wait for the real document (#921)
            ...((document as unknown as { URL?: unknown }).URL === 'about:blank' ? { b: 1 } : {}),
          },
          '*',
        );
      }
    } catch (error) {
      // the scroll read (or the post) failed on a freshness or bubble path: a push that never arrives leaves native's list
      // stale, so answer with the whole-frame rect instead of throwing into the page or the source
      source.invalidate(true); // the real set was not delivered: forget the baseline so the next check pushes it again
      reportCompose(error); // the original error first (the sink failure of failClosed() is the same episode)
      failClosed();
      return;
    }
    if (composeOk) {
      composeBroken = false; // the whole push worked (the scroll read and the post too): the next failure is a new episode
    } else {
      signal?.clear(); // what was pushed answers for a failed compose: it leaves no mark (#962)
    }
  };

  /** With signals skipped, the pull may be what tells native of a focused field: the baseline of the focus listener follows its answer. */
  const pulledFocus = (areas: readonly SecureArea[]): void => {
    if (signal === undefined) {
      return;
    }
    if (claimsFocus(areas)) {
      rememberFocus();
    } else {
      lastFocused = '';
    }
  };

  /** Is a soft keyboard (possibly) up for a field of THIS frame? From what is stored: the frame element that held the focus at the last push that claimed
   *  it, own areas, every child's areas, and a child that collapsed unread (its focus is unknown, so it is claimed). */
  const storedFocus = (): boolean => {
    if (lastFocused !== '' || claimsFocus(ownAreas)) {
      return true;
    }
    for (const areas of childAreas.values()) {
      if (areas === COLLAPSED || claimsFocus(areas)) {
        return true;
      }
    }
    return false;
  };
  /** The whole-frame answer of every fail-closed path: it keeps the keyboard-hide signal (#775). */
  const failClosedArea = (): SecureArea =>
    storedFocus() ? FAIL_CLOSED_FOCUSED_AREA : FAIL_CLOSED_AREA;

  /** A failure of the compose / push / pull path (a broken shadow root, a scroll read) is reported once per episode, not on
   *  every freshness check; an episode ends when a whole push or pull works. The SOURCE's own failures (collector, attach,
   *  teardown) are different failures and always reach `onError`. */
  let composeBroken = false;
  let composeOk = true; // did the compose inside the current push succeed?
  const reportCompose = (error: unknown): void => {
    if (!composeBroken) {
      composeBroken = true;
      onError?.(error);
    }
  };

  /** Compose, or answer with the whole-frame rect — never with silence. */
  const composeOrFailClosed = (): SecureArea[] => {
    try {
      const composed = compose();
      composeOk = true;
      return composed;
    } catch (error) {
      composeOk = false;
      source.invalidate(true); // the real set was not delivered: the next unchanged check must push it (#789)
      reportCompose(error);
      return [failClosedArea()];
    }
  };

  /** Push the whole-frame rect, so a failure obscures MORE rather than leaving native's list stale. */
  const failClosed = (): void => {
    emptySentAt = undefined;
    if (stopped) {
      return; // an onError that stopped the composer (#789): no publication after stop() returns
    }
    try {
      if (isTopFrame) {
        onCompose?.([failClosedArea()]);
        signal?.clear(); // a failure never stands for the changes after it
      } else {
        (window && windowParent(window))?.postMessage(
          {
            [BUBBLE_KEY]: BUBBLE_VERSION,
            areas: [failClosedArea()],
            n: instance,
            q: nextSeq(),
            ...unheardMark,
            ...unpaintedMark(),
          },
          '*',
        );
      }
    } catch (error) {
      reportCompose(error); // a sink that keeps throwing is one episode too
    }
  };

  const onMessage = (event: unknown): void => {
    if (stopped) {
      return; // the listener could not be removed: a late bubble does no work
    }
    const e = event as { data?: unknown; source?: unknown };
    const data = e.data as
      | {
          [BUBBLE_KEY]?: unknown;
          [BYE_KEY]?: unknown;
          areas?: unknown;
          n?: unknown;
          q?: unknown;
          h?: unknown;
          b?: unknown;
          u?: unknown;
        }
      | null
      | undefined;
    if (data == null || typeof data !== 'object') {
      return; // not an object
    }
    if (data[BYE_KEY] === BUBBLE_VERSION) {
      // A farewell: the frame's document is going away, and the next one may run no script of ours (#896), so in EVERY mode the frame is masked whole until
      // it reports. Its `source` is the window of a document
      // that is being unloaded (cross-process in Chromium it fails the admission below), so it is matched by the instance id it carries
      // instead. That can only mask MORE (a forged farewell makes a frame stale, which its own next report lifts), never less.
      if (typeof data.n === 'string') {
        for (const win of childAreas.keys()) {
          if (reportedInstance.get(win as object) === data.n) {
            if (attachments.isCurrent(win, documentOf(win))) {
              break; // a late one (another process): the parent already reads the document shown now, and nothing would lift the mask on a page that stays as it is
            }
            // the sender's own counter is never trusted (a forged one could pin the mask): only a report newer than the last one HEARD lifts
            holdStale(win as object);
            source.invalidate();
            emit();
            break;
          }
        }
      }
      return;
    }
    if (data[BUBBLE_KEY] !== BUBBLE_VERSION || !ArrayIsArray(data.areas)) {
      return; // not a current-version Bugsee bubble
    }
    // SECURITY: only a child window of THIS frame is accepted. The cheap test comes first: a DIRECT child (`parent` is readable
    // cross-origin; every frame element's `contentWindow` is one). A same-origin child may replace its own (replaceable) `parent`
    // with a wrapper that still forwards its posts here: rejecting it would leave its secure fields out of the mask (fail OPEN), so a
    // window that a frame element holds is admitted too, looked up in a cache that a scan rebuilds only when dirty: a forged bubble
    // loop (the key is public) costs a set lookup (and, while frames are loading, a read of each), and at most one scan after each DOM change (#784).
    // A direct child that cannot be placed (a late-inserted one, an exotic tree) must not be dropped, its fields would go
    // unmasked: compose() places it, or masks this frame whole until it resolves. Any other window is foreign and rejected.
    let arrived = false;
    // only a window that can be in a pending frame is looked up, because the lookup reads them: a child of this one, or (one that replaced its own `parent`) a readable one
    if (
      pending.size !== 0 &&
      e.source !== self &&
      (isDirectChild(e.source) || documentOf(e.source) !== undefined) &&
      !isFrameWindow(e.source)
    ) {
      const el = pendingHolding(e.source);
      if (el !== undefined) {
        if (data.b === 1 && data.areas.length === 0) {
          return; // the empty initial `about:blank`, not the document that was asked for (which may have committed since)
        }
        settled.add(el);
        arrived = framesDirty = true;
      }
    }
    if (!isDirectChild(e.source) && !isFrameWindow(e.source)) {
      return;
    }
    // a script of the child's own is running IN ITS CURRENT DOCUMENT: the parent-side attachment (#856) steps aside. A script belongs to a
    // document, a window outlives it (a navigation keeps the window), so the document is remembered with the bubble
    const doc = documentOf(e.source);
    const alive = hasFrameScript(doc); // asked ONCE: a probe is a call into the page
    // (a script that says it receives no events fails the liveness probe for that very reason: it is heard here, not dropped)
    const saysUnheard = data.h === 0;
    if (!alive && !saysUnheard && attachments.isCurrent(e.source, doc)) {
      return; // the attachment is the authority on THIS document: a bubble from a script of an older one (or a forged one) changes nothing
    }
    const reported = typeof data.n === 'string' ? data.n : undefined;
    const marked = unheard.get(e.source as object);
    // A readable document that said it receives no events stays whole (saying so released its attachment, nothing else holds it back). The one way out
    // is the PROOF of another instance: the mark was read off the window when the report was handled, and may be an older document's, still in flight
    if (doc !== undefined && marked?.doc === doc && !(data.h === 1 && reported !== marked?.n)) {
      return;
    }
    const seq = typeof data.q === 'number' && NumberIsFinite(data.q) ? data.q : undefined;
    const win = e.source as object;
    const mark = loadMark.get(win);
    // nothing but the mark is new where the frame was neither held nor marked unheard, and its proof is what it was
    const onlyMark =
      noteMark(win, data.u) &&
      !staleWins.has(win) &&
      !(marked || saysUnheard) &&
      proven.has(win) === (data.h === 1);
    // the mask of a frame whose document loaded again lifts only for a report that is provably not the old document's: a NEW instance, or one sent after that load
    if (
      !heldUnpainted(data.u, win, reported, doc, data.areas.length > 0) &&
      staleWins.has(win) &&
      mark !== undefined &&
      (reported !== mark.n || (seq !== undefined && seq > mark.q))
    ) {
      staleWins.delete(win);
    }
    reportedInstance.set(win, reported);
    if (seq !== undefined) {
      reportedSeq.set(win, seq);
    }
    scriptedDocs.set(e.source as object, doc);
    if (saysUnheard) {
      unheard.set(win, { doc, n: reported });
    } else {
      unheard.delete(win);
    }
    // Any attachment left on this window steps aside: a live script is on the current document; and without one, the window now shows ANOTHER
    // document than the attachment's (a cross-origin one committed: unreadable, so it carries no stamp we can see; or a new same-origin one),
    // so this report, from the current document's script, must not be dropped (#893)
    attachments.release(e.source);
    acceptBubble(e.source, data.areas, doc, data.h === 1, onlyMark);
    if (arrived) {
      syncAttachments(); // in the same step: the frame is read from now on
    }
  };
  /** Store a child's areas (a bubble from its script, or the feed of an attachment) and re-emit. */
  const acceptBubble = (
    win: unknown,
    areas: readonly unknown[],
    producer: unknown,
    heard = false,
    onlyMark = false,
  ): void => {
    if (heard) {
      proven.add(win as object);
    } else {
      proven.delete(win as object);
    }
    areasDoc.set(win as object, producer); // which document these areas are of: a later teardown must not drop another document's
    // A child over the cap is not read at all (a hostile one could make that loop long): it collapses to its iframe's rect.
    const before = childAreas.get(win);
    const next = areas.length > MAX_CHILD_AREAS ? COLLAPSED : sanitize(areas); // drop malformed/non-finite rects before composing
    childAreas.set(win, next);
    // (not while a signal is unanswered, which may have been lost, nor after a failed compose: `emit` sees to both)
    if (onlyMark && !composeBroken && !signal?.out() && sameAreas(before, next)) {
      return; // the report that only drops `u`, of a frame that was not held: what native masks is what it was
    }
    source.invalidate(); // this post is the new baseline for the change gate
    emit();
  };

  // A same-origin child that no script bubbled for (a script-created about:blank filled by document.write, a srcdoc frame native did not
  // inject into): run the obscuring on its document from here, as its own script would, and place its areas through its frame element
  // exactly like a bubbled child's (#856). A cross-origin child stays native's job.
  /** True while a readable child frame is left unattached (over the cap, or the attach failed): this frame is then masked whole. */
  let attachFailed = false;
  let syncing = false;
  /** The document each bubbling window had when its script last bubbled (undefined for an unreadable one): a window with a NEW document has no script yet. */
  const scriptedDocs = new WeakMap<object, unknown>();
  /** The document that PRODUCED each window's stored areas (its script's bubble, or the attachment's feed of that document). */
  const areasDoc = new WeakMap<object, unknown>();
  const documentOf = (win: unknown): unknown => {
    try {
      return (win as { document?: unknown }).document ?? undefined;
    } catch {
      return undefined; // cross-origin: unreadable, never attached to either
    }
  };
  /** The attachment's document is gone from this window (it turned unreadable, or it is being unloaded): until a report of the CURRENT document, the frame is masked whole. */
  const markStale = (win: unknown): void => {
    const key = win as object;
    if (!childAreas.has(win)) {
      childAreas.set(win, []); // (a frame element is found through its window: the entry makes the compose and the layout check look at it)
    }
    holdStale(key);
    source.invalidate();
    emit();
  };
  const attachments = createFrameAttachments({
    stale: (win) => markStale(win),
    hasScript: (win, doc) => scriptedDocs.get(win as object) === doc && hasFrameScript(doc),
    start: (win, doc) => {
      try {
        const w = win as {
          addEventListener(type: string, listener: (e: unknown) => void, options?: unknown): void;
          removeEventListener(
            type: string,
            listener: (e: unknown) => void,
            options?: unknown,
          ): void;
          getComputedStyle?: ComposerWindow['getComputedStyle'];
          Element?: { prototype?: object };
        };
        // set by the window's `pagehide`: the document is LEAVING, and whatever its composer still posts (its page tearing down, a nested frame's own
        // `pagehide`) is for a document that is going away, so it feeds nothing
        let leaving = false;
        const shown = documentOf(win); // the window's document now, the one `doc` is (read through the window, as the check below reads it)
        const childWindow: ComposerWindow = {
          addEventListener: (t, l, o) => w.addEventListener(t, l, o),
          removeEventListener: (t, l, o) => w.removeEventListener(t, l, o),
          getComputedStyle: (el) => w.getComputedStyle?.(el),
          parent: {
            postMessage: (message) => {
              // a window that no longer shows OUR document (no `pagehide` heard) is as good as left: nothing of ours is accepted for it
              if (leaving || documentOf(win) !== shown) {
                syncAttachments(); // what replaced the document may be attached to by now
                return;
              }
              const data = message as { areas?: unknown; u?: unknown } | null;
              const key = win as object;
              // any masked area, of any kind; a list that cannot be read is unknown
              const listed = !ArrayIsArray(data?.areas) || data.areas.length > 0;
              if (!heldUnpainted(data?.u, key, undefined, doc, listed)) {
                staleWins.delete(key); // the parent reads this document itself: nothing silent about it
              }
              if (unheard.get(win as object)?.doc !== doc) {
                unheard.delete(win as object); // the unheard script was another document's
              }
              acceptBubble(win, ArrayIsArray(data?.areas) ? data.areas : [], doc);
              syncAttachments(); // a re-opened document is noticed from its first change
            },
          },
        };
        // the child's realm has its own `Element.prototype`: its shadow roots are tracked through its own `attachShadow`
        const proto = w.Element?.prototype;
        let tracker = proto === undefined ? undefined : childTrackers.get(proto);
        if (tracker === undefined) {
          tracker = createShadowTracker({
            ...(proto !== undefined ? { proto } : {}),
            ...(onError !== undefined ? { onError } : {}),
          });
          if (proto !== undefined) {
            childTrackers.set(proto, tracker); // one per realm: a re-attach (document.open) must not wrap `attachShadow` again
          }
        }
        tracker.ensure();
        const child = createObscuringComposer({
          document: doc as ComposerDocument,
          window: childWindow,
          isTopFrame: false,
          shadow: tracker,
          selfWindow: win,
          noPaintWait: !mayShowFields.has(win as object),
          ...(opts.mutationObserver !== undefined
            ? { mutationObserver: opts.mutationObserver }
            : {}),
          ...(opts.resizeObserver !== undefined ? { resizeObserver: opts.resizeObserver } : {}),
          ...(onError !== undefined ? { onError } : {}),
        });
        child.start();
        // the document of this window is going away (a navigation, a close): its areas are for a document that is leaving, and what replaces it is
        // unknown until it reports or is attached to again (a same-origin one is, at the next sync, and its feed lifts this). A restored page
        // (bfcache) is the same document again. Only the browser's own events count: a page-made one must not switch the mask on or off.
        const onHide = (event?: unknown): void => {
          if ((event as { isTrusted?: unknown } | undefined)?.isTrusted === false) {
            return;
          }
          leaving = true;
          markStale(win);
        };
        const onShow = (event?: unknown): void => {
          const e = event as { persisted?: unknown; isTrusted?: unknown } | undefined;
          if (e?.persisted === true && e.isTrusted !== false) {
            leaving = false;
            child.refresh(); // its CURRENT areas: the feed lifts the mask
          }
        };
        try {
          w.addEventListener('pagehide', onHide);
          w.addEventListener('pageshow', onShow);
        } catch (error) {
          reportCompose(error); // (a window whose listener API throws already failed its child composer closed)
        }
        return {
          stop: () => {
            for (const [type, l] of [
              ['pagehide', onHide],
              ['pageshow', onShow],
            ] as const) {
              try {
                w.removeEventListener(type, l);
              } catch {
                // a window that cannot be written to costs only its own listener
              }
            }
            child.stop();
            // our own feed is stale now (the frame is gone, turned unreadable, or its own script takes over and posts afresh): drop it
            // only areas OUR document produced go: what another (newer) document's script bubbled is not ours to drop
            if (!areasDoc.has(win as object) || areasDoc.get(win as object) === doc) {
              childAreas.delete(win);
            }
          },
        };
      } catch (error) {
        reportCompose(error);
        return undefined;
      }
    },
  });
  /** Every frame element this frame holds (document and known shadow roots), by ONE combined query per root: it leaves the admission cache's own scan, and its dirty flag, alone. */
  const attachCandidates = (): ComposerElement[] => {
    const out: ComposerElement[] = [];
    pending.clear();
    // under `maskSilentFrames` nothing is attached to: an attachment is not a report (#893), a frame with no script of its own is masked
    // whole, and nothing here may lift that (a field in a closed shadow root, or already a text input, is not found by reading the
    // document). A deaf script is silent too: an attachment it made would read a child once and never hear it change
    const sandboxed = silent ? undefined : sandboxedFrames(); // masked whole already (#879): never read
    const all = inRoots(FRAME_SELECTOR);
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i] as ComposerElement;
      if (isPending(el)) {
        pending.add(el);
      } else {
        settled.add(el); // its window may be read from here on: it never turns pending
        if (sandboxed !== undefined && !holds(sandboxed, el)) {
          out[out.length] = el;
        }
      }
    }
    return out;
  };
  /** The frames the last reconcile could read and the document each showed then: a new one is noticed at any `load`. */
  let tracked: ComposerElement[] = [];
  let shown: unknown[] = [];
  const shownBy = (el: ComposerElement): unknown => {
    try {
      const doc = frameDocument(el);
      // the root, as `attachments` compares: it changes with the document, and also when `document.open` rewrites one
      return doc == null ? undefined : documentElement(doc);
    } catch {
      return undefined; // unreadable, as `attachments` takes it
    }
  };
  /** Is there something a reconcile could catch? Costs one read per tracked frame, and no query. */
  const frameMoved = (): boolean => {
    for (let i = 0; i < tracked.length; i += 1) {
      if (shownBy(tracked[i] as ComposerElement) !== shown[i]) {
        return true;
      }
    }
    // a root no `load` listener is on yet: a look that found it (a resize, a font) asked for no reconcile (the list, no query)
    try {
      const roots = shadow.roots() as unknown as Array<{ addEventListener?: unknown }>;
      for (let i = 0; i < roots.length; i += 1) {
        const root = roots[i] as { addEventListener?: unknown };
        if (root.addEventListener !== undefined && !hookedRoots.has(root)) {
          return true;
        }
      }
    } catch {
      return true; // a root that cannot be read: the reconcile meets it, fails closed and reports
    }
    return attachFailed;
  };
  /** Reconcile the attachments with the frames now in the page. Never throws; a nested call (an attach emits at once) does nothing. */
  const syncAttachments = (): void => {
    if (syncing || stopped || startFailed) {
      return;
    }
    syncing = true;
    try {
      syncedAt = Date.now();
      hookShadowLoads();
      tracked = attachCandidates();
      shown = [];
      for (let i = 0; i < tracked.length; i += 1) {
        shown[i] = shownBy(tracked[i] as ComposerElement);
      }
      attachFailed = attachments.sync(tracked);
    } catch (error) {
      attachFailed = true; // unreadable frames: unmasked ones. Fail closed
      reportCompose(error);
    } finally {
      syncing = false;
    }
  };

  /** The part of the composed output this frame's own rects do not capture: where each child frame sits now. */
  let unreadable = 0;
  /** When the frames were last reconciled: the layout checks (a 100 ms motion sample, a scroll) re-scan at most this often (the O(page) scan is never for motion sampling). */
  let syncedAt = -Infinity;
  const SIGNATURE_SYNC_INTERVAL_MS = 250;
  const layoutSignature = (): string => {
    if (Date.now() - syncedAt >= SIGNATURE_SYNC_INTERVAL_MS) {
      syncAttachments(); // at most every 250 ms: a frame inside a shadow root hears no `load` at the document (a DOM change, a load, a start, a pull and a refresh sync at once)
    }
    try {
      return readLayout();
    } catch (error) {
      reportCompose(error); // the same frame reads that make compose() throw: one report per episode
      return `!${unreadable++}`; // unknown is never "unchanged": a different value each time, so the set is re-posted
    }
  };
  /** A masked element's edges and focus, as the signature writes them. */
  const stamp = (el: ComposerElement, r: ReturnType<typeof rectOf>): string =>
    `,${r.left},${r.top},${r.right},${r.bottom},${isActiveElement(el) ? 'a' : ''}`;
  // built as one string: a replaced `push` or `join` would leave it the same forever, and nothing would be re-posted
  const readLayout = (): string => {
    let out = attachFailed ? 'f' : '';
    const list = frames();
    const sandboxed = sandboxedFrames();
    if (silent) {
      const embeds = inRoots('embed');
      for (let i = 0; i < embeds.length; i += 1) {
        const el = embeds[i] as ComposerElement;
        out += `e${stamp(el, rectOf(el))}`;
      }
    }
    const whole = wholeUntilReport(list, sandboxed);
    for (let i = 0; i < whole.length; i += 1) {
      const el = whole[i] as ComposerElement;
      if (!reportCovers(el, sandboxed)) {
        out += `s${stamp(el, rectOf(el))}`;
      }
    }
    const hosts = lazyHosts();
    mapEach(childAreas, (areas, win) => {
      const el = frameIn(list, win);
      if (el !== undefined) {
        const r = rectOf(el);
        const inset = contentInset(el);
        // all four edges, raw (a collapsed child is published unfloored): a collapsed child is reported AS its iframe rect, raw, so an iframe that only grows, even by a fraction, must change the gate; and the insets, so a border or padding change alone refreshes too
        // only a frame with areas is ever masked whole for its transform (as in compose): the others pay no walk
        out += `,${r.left},${r.top},${r.right},${r.bottom},${inset[0]},${inset[1]},${
          areas.length > 0 && isTransformed(el, r, hosts) ? 'x' : ''
        }`;
      } else if (isOpenDirectChild(win)) {
        out += ',u'; // not placed (yet) and masked whole; a closed window is dropped by the next compose, so it leaves the gate
      }
    });
    return out;
  };

  const source = createObscuringSource({
    signature: layoutSignature,
    onDomChange: (records) => {
      framesDirty = true; // a frame may have been added or removed
      holdFromRecords(records); // before anything reads or attaches to the frames
      syncAttachments();
    },
    document,
    onHold: () => frameWatch?.hold(),
    ...(opts.intersectionObserver !== undefined
      ? { intersectionObserver: opts.intersectionObserver }
      : {}),
    ...(window !== undefined ? { window: window as unknown as SecureWindow } : {}),
    onChange: (areas) => {
      ownAreas = areas;
      const failed = areas[0] === FAIL_CLOSED_FOCUSED_AREA; // the source's own failure goes out whatever is pending
      if (failed) {
        signal?.clear();
      }
      emit();
      if (failed) {
        signal?.clear();
      }
    },
    ...(opts.mutationObserver !== undefined ? { mutationObserver: opts.mutationObserver } : {}),
    ...(opts.resizeObserver !== undefined ? { resizeObserver: opts.resizeObserver } : {}),
    ...(opts.shadow !== undefined ? { shadow: opts.shadow } : {}),
    ...(onError !== undefined ? { onError } : {}),
  });

  let detachMessage: (() => void) | undefined;
  /** For a deaf frame script, or a top one whose probe went unheard: an IntersectionObserver callback does reach it, one per rendering step for each `observe`. Watch until the document is
   *  complete, then post the areas as they are now: that report is newer than the frame's `load` in the parent, which masked it whole. */
  const postWhenLoaded = (): void => {
    try {
      const Observer = (
        window as unknown as {
          IntersectionObserver?: new (
            callback: () => void,
          ) => { observe(target: unknown): void; disconnect(): void };
        }
      ).IntersectionObserver;
      if (Observer === undefined) {
        return; // it stays masked whole until something in it changes
      }
      // observe an element of our own that is never inserted: nothing of the page is needed (at document start there may be no <html> yet)
      const target = (document as unknown as { createElement(tag: string): unknown }).createElement(
        'div',
      );
      let checks = 1;
      let watching = true;
      const observer = new Observer(() => {
        if (!watching) {
          return;
        }
        try {
          observer.disconnect();
          if ((document as unknown as { readyState?: unknown }).readyState === 'complete') {
            ownAreas = source.snapshot();
            source.invalidate();
            emit();
          } else if (checks < MAX_LOAD_CHECKS) {
            checks += 1;
            observer.observe(target);
          }
        } catch (error) {
          reportCompose(error);
        }
      });
      observer.observe(target);
      extraDetach.push(() => {
        watching = false;
        observer.disconnect();
      });
    } catch (error) {
      reportCompose(error);
    }
  };
  /** Listeners of the extra triggers (the frame script's window `load` post, the silent-frame focus push), each undone on stop (and on a restart). */
  const extraDetach: Array<() => void> = [];
  const undoExtras = (): void => {
    for (const undo of extraDetach.splice(0)) {
      try {
        undo();
      } catch (error) {
        onError?.(error);
      }
    }
  };
  let detachLoad: (() => void) | undefined;
  /** Did the last start() fail? The source may already be running (observer, listeners), so its own changes keep reaching compose(). */
  let startFailed = false;
  // Set from the FIRST moment stop() runs. Cleanup below can throw on a hostile page (a patched `removeEventListener`), and a composer that
  // is half-stopped must not publish rects into a parent's slot ahead of its replacement.
  let stopped = false;
  const documentAbsolute = (composed: readonly SecureArea[]): SecureArea[] =>
    composed[0] === BLIND_AREA
      ? [{ ...BLIND_AREA }]
      : offset(
          composed,
          MathFloor((window && (scrollX(window) as number)) ?? 0),
          MathFloor((window && (scrollY(window) as number)) ?? 0),
        );

  return {
    snapshot(): SecureArea[] {
      signal?.pulled(); // before anything is read: a change from here on signals again
      // The synchronous native pull, at frame-capture time. `source.snapshot()` already fails closed, but
      // compose() reads every child frame element's live rect and documentAbsolute() reads window scroll — either
      // can throw on a hostile or mid-teardown page, and native has already stood its own masking down.
      try {
        ownAreas = source.snapshot(); // fresh own areas for the synchronous native pull
        syncAttachments();
        const composed = compose();
        const out = bound(isTopFrame ? documentAbsolute(composed) : [...composed]);
        composeBroken = false; // the whole pull worked: the next failure is a new episode
        if (isTopFrame) {
          noteSent(out); // native now holds exactly this
        }
        // a pull places the frames afresh, and a push may not follow for a while (#962). Where it moves the watch on, the change
        // gate must not go on holding the old place, or the way back would be silent
        if (watchFrames()) {
          source.invalidate();
        }
        pulledFocus(out);
        return out;
      } catch (error) {
        emptySentAt = undefined; // a waiting repeat stays: it posts, and native pulls again
        reportCompose(error);
        const out = [failClosedArea()];
        pulledFocus(out);
        return out;
      }
    },
    refresh(again?: boolean): void {
      // The PUSH path. A failure here used to emit NOTHING, so a receiver that masks from the push
      // silently kept its previous rects — exactly the "stale rects report success" state the pull path
      // was hardened against.
      //
      // The push must still be correct, and must still fail CLOSED, for both receiver generations. An
      // older one masks from it directly (`BridgeSecureSink.setSecureAreas` replaces the stored rects). A
      // current one (Android) discards the payload and treats the message purely as a freshness
      // signal that triggers `requestSnapshot` — so a push that never arrives is a pull that never
      // happens, and the mask goes stale either way.
      // Nothing here can throw: the source answers a failed read with the whole-frame rect, and emit() guards every other step.
      ownAreas = source.snapshot();
      syncAttachments();
      if (again !== true) {
        source.invalidate(); // this post is the new baseline for the change gate
      }
      emptySentAt = undefined; // native asked: always publish
      signal?.clear();
      emit();
      signal?.clear();
    },
    start(): void {
      emptySentAt = undefined;
      framesDirty = true; // what a frame holds is unknown until the next lookup
      lastFocused = '';
      // before anything below can post: a nested frame's attachment emits at once
      paint?.stop(); // a restart: never two waits
      paint =
        isTopFrame || deaf || opts.noPaintWait === true
          ? undefined
          : awaitPaint(opts.selfWindow ?? window, document, emit); // then a report without `u`
      if (!isTopFrame && opts.selfWindow === undefined && window !== undefined) {
        try {
          // a script of the child's own (not a parent-side attachment): the stamp is its liveness probe
          let heard = false;
          let live = true;
          const ear = (): void => {
            heard = true;
          };
          const win = window;
          win.addEventListener(FRAME_PING, ear);
          unstamp?.(); // a restart: never two stamps
          const rec = document as unknown as Record<symbol, unknown>;
          rec[FRAME_SCRIPT_STAMP] = (): boolean => {
            if (!live) {
              return false;
            }
            heard = false;
            win.dispatchEvent?.(newEvent(document, FRAME_PING));
            return heard;
          };
          unstamp = (): void => {
            live = false; // first: whatever fails below, a stopped script never speaks for the document again
            try {
              delete rec[FRAME_SCRIPT_STAMP];
            } finally {
              win.removeEventListener(FRAME_PING, ear); // a page-patched listener API may throw: the stamp is already withdrawn
            }
          };
        } catch {
          // a frozen document or a patched listener API: the parent attaches as well (finer masking is never lost)
        }
      }
      try {
        try {
          // the frames already there may have loaded before we could hear it: they are not pending
          const first = queryAll<ComposerElement>(document, 'iframe');
          for (let i = 0; i < first.length; i += 1) {
            const el = first[i] as ComposerElement;
            if (!awaited.has(el)) {
              settled.add(el); // (on a restart: one already pending stays so)
            }
          }
        } catch (error) {
          pendingOff = true;
          reportCompose(error);
        }
        // every frame element the mask covers, in shadow roots too (the open ones that are older than the tracker are looked for
        // first): what each shows now was not heard from. A failure here costs only that: what is pending stays so
        try {
          shadow.discover(document);
          for (let t = 0; t < FRAME_TAGS.length; t += 1) {
            const shown = inRoots(FRAME_TAGS[t] as string);
            for (let i = 0; i < shown.length; i += 1) {
              const el = shown[i] as ComposerElement;
              if (!isPending(el)) {
                noteShown(el, false);
              }
            }
          }
        } catch (error) {
          reportCompose(error);
        }
        ownAreas = source.snapshot();
        source.start();
        if (window !== undefined) {
          const handler = (e: unknown): void => onMessage(e);
          window.addEventListener('message', handler);
          detachMessage = (): void => window.removeEventListener('message', handler);
        }
        // An `<object>`'s window can change when it loads, with no mutation (an iframe keeps its window across navigation). `load` does not bubble: capture phase.
        const onLoad = (event?: unknown): void => {
          framesDirty = true;
          let arrived: ComposerElement | undefined;
          let loaded: ComposerElement | undefined;
          try {
            const { target, isTrusted } = (event ?? {}) as {
              target?: ComposerElement;
              isTrusted?: unknown;
            };
            if (target === undefined || !isPending(target)) {
              noteLoad(event);
              loaded = target;
            } else if (isTrusted !== false) {
              settled.add(target); // (a `load` the page dispatched itself ends nothing)
              arrived = loaded = target;
            }
          } catch (error) {
            reportCompose(error);
          }
          if (!framelessLoad(event) || frameMoved()) {
            syncAttachments(); // a frame finished loading (or was written and closed): its document may be new
          }
          if (arrived !== undefined) {
            landed(arrived);
          }
          if (loaded !== undefined) {
            // last: what could be read has been, and only what was not heard from is left
            noteShown(loaded, true);
          }
        };
        loadHandler = onLoad;
        undoExtras();
        // a frame script that started while its document was still loading posts once more when the document has loaded: a parent that
        // masked the frame at its `load` (maskSilentFrames) lifts that mask on this report, which is provably newer than the load
        if ((!isTopFrame || topUnheard) && opts.selfWindow === undefined && window !== undefined) {
          let state: unknown;
          try {
            state = (document as unknown as { readyState?: unknown }).readyState;
          } catch {
            state = 'complete'; // unreadable: the extra post is only a convenience for a parent that masked at the frame load
          }
          if (state !== 'complete') {
            if (deaf || (topUnheard && !isBlind())) {
              postWhenLoaded(); // the window `load` below never reaches a deaf script
            }
            const onWindowLoad = (event?: unknown): void => {
              if (
                endHold !== undefined &&
                (event as { isTrusted?: unknown } | undefined)?.isTrusted !== false
              ) {
                endHold(); // loaded, whatever `readyState` says
                readAgain();
              }
              emit();
            };
            window.addEventListener('load', onWindowLoad);
            extraDetach.push(() => window.removeEventListener('load', onWindowLoad));
          }
        }
        // a frame script says goodbye when its document goes away (a navigation, a close): the parent masks this frame whole at once (#896),
        // from the commit of the NEXT document, not only from its load (a slow subresource would leave a window); a restored page (bfcache)
        // speaks again
        if (!isTopFrame && opts.selfWindow === undefined && window !== undefined) {
          const onHide = (event?: unknown): void => {
            if ((event as { isTrusted?: unknown } | undefined)?.isTrusted === false) {
              return; // a page-made (synthetic) pagehide must not silence this frame, only the browser's own does
            }
            farewell = true;
            try {
              windowParent(window)?.postMessage({ [BYE_KEY]: BUBBLE_VERSION, n: instance }, '*');
            } catch (error) {
              reportCompose(error);
            }
          };
          const onShow = (event: unknown): void => {
            const e = event as { persisted?: unknown; isTrusted?: unknown } | undefined;
            if (e?.persisted === true && e.isTrusted !== false) {
              farewell = false;
              emit();
            }
          };
          window.addEventListener('pagehide', onHide);
          window.addEventListener('pageshow', onShow);
          extraDetach.push(() => {
            window.removeEventListener('pagehide', onHide);
            window.removeEventListener('pageshow', onShow);
          });
        }
        // a top script taken for unheard that does receive an event is heard: back to masking by field, at once
        if (topUnheard && window !== undefined) {
          const onProof = (event?: unknown): void => {
            if (recovered || (event as { isTrusted?: unknown } | undefined)?.isTrusted !== true) {
              return; // a page-made event proves nothing
            }
            recovered = true;
            ownAreas = source.snapshot();
            source.invalidate();
            emit();
          };
          for (const type of PROOF_EVENTS) {
            window.addEventListener(type, onProof, true);
          }
          extraDetach.push(() => {
            for (const type of PROOF_EVENTS) {
              window.removeEventListener(type, onProof, true);
            }
          });
        }
        // focus moving INTO a masked-whole frame (silent, sandboxed or stale) fires `blur` on this window and no event on this document: a push, or the keyboard stays up
        if (window !== undefined) {
          const onFocusMoved = (): void => {
            setTimeout(() => {
              // only a CHANGE of which frame element holds the focus is worth a push (every in-page field focus fires these events too)
              if (
                stopped ||
                (!silent && !anySandboxed && !anyWholeWindow() && pending.size === 0)
              ) {
                return; // (a default-mode page with no sandboxed or stale frame pays no query for a focus change)
              }
              let now: string;
              try {
                now = focusedFrames();
              } catch (error) {
                reportCompose(error);
                now = `!${focusFailures++}`; // unknown is never unchanged: it forces the push below
              }
              if (now !== lastFocused) {
                lastFocused = now;
                source.invalidate();
                emit();
              }
            }, 0);
          };
          window.addEventListener('blur', onFocusMoved, true);
          window.addEventListener('focus', onFocusMoved, true);
          extraDetach.push(() => {
            window.removeEventListener('blur', onFocusMoved, true);
            window.removeEventListener('focus', onFocusMoved, true);
          });
        }
        try {
          detachLoad?.(); // a restart: never two listeners, the older one would leak
          document.addEventListener('load', onLoad, true);
          detachLoad = (): void => document.removeEventListener('load', onLoad, true);
        } catch (error) {
          pendingOff = true; // a frame's `load` would go unheard
          onError?.(error); // only the cache's freshness hint is lost (a page-patched listener API): never worth masking the whole frame
        }
      } catch (error) {
        // A swallowed start() failure used to leave `obscuring` declared while the bubble listener was never
        // attached — native stood its own masking down and every SUB-FRAME became invisible, with nothing
        // able to detect it. Degrade to masking the whole frame instead.
        startFailed = true;
        onError?.(error);
        failClosed();
        return;
      }
      startFailed = false;
      syncAttachments(); // the child frames already in the page
      rootsAreLate = true;
      holdFirstReport();
      // ALWAYS emit an initial set. A top frame used to push nothing at launch, so between declaring the
      // capability and the first mutation/scroll/focus native masked NOTHING — and a static page injected
      // after `load` never pushed at all.
      emit();
    },
    stop(): void {
      stopped = true;
      endHold?.();
      paint?.stop();
      pending.clear(); // a strong set: a stopped composer keeps no frame alive
      tracked = [];
      shown = [];
      cancelRepeat();
      try {
        unstamp?.();
      } catch {
        // a frozen document: nothing more to take back
      }
      unstamp = undefined;
      attachments.stopAll();
      try {
        for (const root of shadow.all() as unknown as Array<{
          removeEventListener?: (t: string, l: (e: unknown) => void, c: boolean) => void;
        }>) {
          const handler = hookedRoots.get(root);
          if (handler !== undefined) {
            hookedRoots.delete(root);
            try {
              root.removeEventListener?.('load', handler, true); // disconnected roots too (all, not roots): a retained component must not keep us alive
            } catch (error) {
              onError?.(error); // one root's failure costs only itself
            }
          }
        }
      } catch (error) {
        onError?.(error);
      }
      source.stop(); // guards its own listener removal
      // A page-patched `removeEventListener` can throw here: told through onError, not thrown past the caller.
      try {
        detachMessage?.();
      } catch (error) {
        onError?.(error);
      }
      detachMessage = undefined;
      undoExtras();
      try {
        detachLoad?.();
      } catch (error) {
        onError?.(error);
      }
      detachLoad = undefined;
      childAreas.clear();
      frameWatch?.stop();
      seenFrames.clear();
      frameWindows = new WeakSet(); // frame elements are not kept alive by a stopped composer
      windowless = [];
    },
  };
}
