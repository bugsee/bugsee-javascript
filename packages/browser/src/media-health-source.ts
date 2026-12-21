import {
  type BlackoutGate,
  type BreadcrumbInput,
  type CaptureProvider,
  CaptureProviderBase,
  type EventSubscribable,
  getOrCreateInterceptor,
  type Interceptor,
  InterceptorBase,
  type Scheduler,
} from '@bugsee/core';
import { BugseeOption, sanitizeErrorMessage, sanitizeUrl } from '@bugsee/protocol';
import { MathRound, NumberIsFinite, reportGuarded } from '@bugsee/util';
import { hostRead } from './host-global';
import { describeTarget } from './input-source';
import { DEFAULT_MASK, isMaskedTarget } from './interaction-source';

// Browser MEDIA-HEALTH SOURCE (opt-in, `captureMediaHealth`): "the video stutters" made diagnosable, as BREADCRUMBS (no new
// wire name; the viewer needs the moment, not a curve).
//
//  - `waiting` / `stalled` (buffering, a stalled fetch)     -> `media.stall`          { event, ... }
//  - `error` (+ the element's `MediaError`)                 -> `media.error`          { code, codeName, errorMessage, ... }
//  - dropped frames, sampled while a <video> plays          -> `media.dropped-frames` { dropped, total, droppedTotal, totalTotal }
//
// Media events do NOT bubble, so one capture-phase listener per event type on the document sees every element in the document,
// including ones added later. NOT seen: media inside a shadow root (the events are not composed). When the media is fed by
// <source> children, a failing child fires `error` on the <source> (the media element's own `error` stays null and none fires on
// it), so an `error` on a <source> whose parent is a <video>/<audio> is reported against the PARENT, with the child's address.
// Not reported: an `error` after the app cleared the source on purpose (`el.src = ''`, an empty attribute: a whitespace-only one is a real, failed load). A <source>
// with a LATER <source> sibling is a candidate the browser skipped (an unplayable `type`, a failed try) before the next one: that is
// the fallback pattern working, so only the LAST child's failure is an error. A <source> without a `src` loads nothing.
// A <video> is sampled (`getVideoPlaybackQuality()`) only between `playing` and `pause`/`ended`/`emptied`/
// `error`, one shared timer, and only an INTERVAL with a visible burst (>= MIN_DROPPED frames and >= MIN_RATIO of that
// interval's frames) is reported: a healthy stream writes nothing. Counters that move backwards (a new source) re-baseline.
//
// NOT DONE: `navigator.mediaCapabilities.decodingInfo()` support results. A result exists only for a query somebody made; the
// SDK asking on its own would be a synthetic probe (a made-up codec string, not the page's actual stream), and wrapping the
// app's own calls patches an app-visible API. The `media.error` code + message carry the real "this device cannot decode it".
//
// PRIVACY: the element goes through `describeTarget` (tag/id/class, never text), and an element that is masked (the mask
// selector, a sensitive field, replay's block/mask markers: `isMaskedTarget`, fail-closed) is dropped ENTIRELY, events and
// sampling both. The source URL goes through `sanitizeUrl` (a `blob:` URL is reduced to `blob:`, a `data:` URL's payload is replaced by the
// sanitizer) and is clipped; the MediaError message is sanitized and clipped. No element is retained: the sample set holds
// `WeakRef`s (no WeakRef = no sampling, events still work), per-element state lives in a `WeakMap`. Volume is bounded: at most
// MAX_TRACKED sampled videos, one stall breadcrumb per element and event per STALL_THROTTLE_MS, and the provider caps the rest.
// Only trusted events count. Browser-only: nothing here is reachable from the WebView bundle.

const SAMPLE_MS = 5000;
const STALL_THROTTLE_MS = 5000;
const MAX_TRACKED = 8;
/** A sampled interval is reported when it dropped at least this many frames AND this share of its frames. */
const MIN_DROPPED = 5;
const MIN_RATIO = 0.1;
const MAX_SRC = 2048;
const MAX_MESSAGE = 200;
/** Longer raw text is not reported at all: clipping BEFORE sanitizing could cut a secret into a shape the sanitizers miss. */
const MAX_RAW_SRC = 8192;
const MAX_RAW_MESSAGE = 2000;
const MAX_CHILD_SCAN = 16;
/** At most this many breadcrumbs per {@link WINDOW_MS}; the rest are counted and reported on the next one. */
const MAX_PER_WINDOW = 20;
const WINDOW_MS = 10_000;

const CODE_NAMES: Readonly<Record<number, string>> = {
  1: 'MEDIA_ERR_ABORTED',
  2: 'MEDIA_ERR_NETWORK',
  3: 'MEDIA_ERR_DECODE',
  4: 'MEDIA_ERR_SRC_NOT_SUPPORTED',
};

interface Listenable {
  addEventListener(type: string, listener: (event: never) => void, options?: boolean): void;
  removeEventListener(type: string, listener: (event: never) => void, options?: boolean): void;
}

export interface MediaHealthEnv {
  /** Where the capture-phase media events are observed (and where already-playing videos are found on activation). */
  document: Listenable & { querySelectorAll?: (selector: string) => ArrayLike<unknown> };
  scheduler?: Scheduler;
  now?: () => number;
}

export type MediaHealthSource = EventSubscribable<{ breadcrumb: BreadcrumbInput }> & {
  /** The next dropped-frame sample of every video only re-baselines (a blackout began or ended in the interval). */
  rebaseline?(): void;
};

interface MediaLike {
  tagName?: unknown;
  paused?: unknown;
  ended?: unknown;
  currentSrc?: unknown;
  src?: unknown;
  currentTime?: unknown;
  readyState?: unknown;
  seeking?: unknown;
  networkState?: unknown;
  error?: unknown;
  parentElement?: unknown;
  nextElementSibling?: unknown;
  getAttribute?: (name: string) => string | null;
  querySelectorAll?: (selector: string) => ArrayLike<unknown>;
  getVideoPlaybackQuality?: () => unknown;
}

interface ElementState {
  ref?: WeakRef<object>;
  dropped: number;
  total: number;
  /** Time of the last stall breadcrumb, per event type. */
  stalledAt: Record<string, number>;
  /** The {@link MediaHealthSourceImpl.rebaseline} epoch the baseline belongs to. */
  epoch: number;
}

const globalTimers = globalThis as unknown as Scheduler;
const defaultScheduler: Scheduler = {
  setInterval: (cb, ms) => globalTimers.setInterval(cb, ms),
  clearInterval: (handle) => globalTimers.clearInterval(handle),
};

/** An XHTML document reports lower-case tag names. */
const upper = (tag: unknown): string => (typeof tag === 'string' ? tag.toUpperCase() : '');

const asNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && NumberIsFinite(value) ? value : undefined;

class MediaHealthSourceImpl extends InterceptorBase<{ breadcrumb: BreadcrumbInput }> {
  readonly name = 'browser-media-health';
  readonly #env: MediaHealthEnv;
  readonly #scheduler: Scheduler;
  readonly #now: () => number;
  readonly #states = new WeakMap<object, ElementState>();
  readonly #tracked = new Set<WeakRef<object>>();
  #timer: unknown;
  #timerOn = false;
  #epoch = 0;

  constructor(env: MediaHealthEnv) {
    super();
    this.#env = env;
    this.#scheduler = env.scheduler ?? defaultScheduler;
    this.#now = env.now ?? (() => Date.now());
  }

  #stateOf(el: object): ElementState {
    let state = this.#states.get(el);
    if (state === undefined) {
      state = { dropped: 0, total: 0, stalledAt: {}, epoch: this.#epoch };
      this.#states.set(el, state);
    }
    return state;
  }

  /** Observe-only: nothing a hostile event or element does may reach the app's dispatch. */
  #guard(
    handler: (el: MediaLike, event: Event) => void,
    allowSource = false,
  ): (event: Event) => void {
    return (event) => {
      try {
        let target = (event as { target?: unknown }).target as MediaLike | null | undefined;
        if ((event as { isTrusted?: unknown }).isTrusted === false || target == null) return;
        if (allowSource && upper(target.tagName) === 'SOURCE') {
          const source = target;
          const parent = source.parentElement as MediaLike | null | undefined;
          // A masked <source> is masked as itself too (its own markers), not only through the parent.
          if (parent == null || isMaskedTarget(source)) return;
          target = parent;
        }
        const tag = upper(target.tagName);
        if (tag !== 'VIDEO' && tag !== 'AUDIO') return;
        if (isMaskedTarget(target)) return;
        handler(target, event);
      } catch {
        // observe-only
      }
    };
  }

  #describe(el: MediaLike, address?: unknown): Record<string, unknown> {
    const desc = describeTarget(el, DEFAULT_MASK);
    const data: Record<string, unknown> = {};
    if (desc.tag !== undefined) data['view.tag'] = desc.tag;
    if (desc.id !== undefined) data['view.id'] = desc.id;
    if (desc.class !== undefined) data['view.class'] = desc.class;
    // `currentSrc` is whichever <source> child the browser picked, so a masked child hides the address of the whole element.
    const src =
      address ?? (this.#hasMaskedChild(el) ? undefined : hostRead(() => el.currentSrc || el.src));
    if (typeof src === 'string' && src !== '' && src.length <= MAX_RAW_SRC) {
      data.src = src.startsWith('blob:') ? 'blob:' : sanitizeUrl(src).slice(0, MAX_SRC);
    }
    const time = asNumber(el.currentTime);
    if (time !== undefined) data['currentTime'] = MathRound(time * 10) / 10;
    // `waiting` also fires on a cold start and on a seek into unbuffered data: tell those from a mid-playback rebuffer.
    if (typeof el.seeking === 'boolean') data.seeking = el.seeking;
    const readyState = asNumber(el.readyState);
    if (readyState !== undefined) data['readyState'] = readyState;
    const networkState = asNumber(el.networkState);
    if (networkState !== undefined) data['networkState'] = networkState;
    return data;
  }

  #hasMaskedChild(el: MediaLike): boolean {
    const children = hostRead(() => el.querySelectorAll?.('source'));
    if (children == null) return false;
    // More children than are scanned cannot be shown unmasked: fail closed, like `isMaskedTarget`.
    if (children.length > MAX_CHILD_SCAN) return true;
    for (let i = 0; i < children.length; i++) {
      if (isMaskedTarget(children[i])) return true;
    }
    return false;
  }

  /** A blackout began or ended: whatever interval is in flight overlaps it, so the next sample only re-baselines. */
  rebaseline(): void {
    this.#epoch += 1;
  }

  #untrack(el: object): void {
    const ref = this.#states.get(el)?.ref;
    if (ref === undefined) return;
    this.#tracked.delete(ref);
    delete this.#states.get(el)?.ref;
    this.#stopTimerIfIdle();
  }

  #stopTimerIfIdle(): void {
    if (this.#tracked.size === 0 && this.#timerOn) {
      this.#timerOn = false;
      this.#scheduler.clearInterval(this.#timer);
    }
  }

  readonly #onStall = (kind: 'waiting' | 'stalled') =>
    this.#guard((el) => {
      const state = this.#stateOf(el);
      const at = this.#now();
      const last = state.stalledAt[kind];
      if (last !== undefined && at - last < STALL_THROTTLE_MS) return;
      state.stalledAt[kind] = at;
      this.emit('breadcrumb', {
        type: 'system',
        category: 'media.stall',
        level: 'info',
        message: kind === 'waiting' ? 'Media is waiting for data' : 'Media loading stalled',
        data: { event: kind, ...this.#describe(el) },
      });
    });

  readonly #onWaiting = this.#onStall('waiting');
  readonly #onStalled = this.#onStall('stalled');

  #hasLaterSource(child: MediaLike): boolean {
    let next = hostRead(() => child.nextElementSibling) as MediaLike | null | undefined;
    for (let i = 0; next != null && i < 64; i++) {
      if (
        upper(next.tagName) === 'SOURCE' &&
        hostRead(() => next?.getAttribute?.('src')) !== '' &&
        hostRead(() => next?.getAttribute?.('src')) != null
      )
        return true;
      next = hostRead(() => next?.nextElementSibling) as MediaLike | null | undefined;
    }
    return false;
  }

  readonly #onError = this.#guard((el, event) => {
    this.#untrack(el);
    // An EMPTY `src` attribute is the app clearing the source on purpose (`el.src = ''` fires `error`), and `currentSrc` still
    // names the old, working URL: nothing failed.
    const attr = hostRead(() => el.getAttribute?.('src'));
    if (attr === '') return;
    const failed = (event as { target?: MediaLike | null }).target;
    const child = failed !== undefined && failed !== null && failed !== el ? failed : undefined;
    if (child !== undefined) {
      // an empty/absent child `src` loads nothing (its reflected `src` would be the page's own URL), and a later sibling means
      // the browser goes on to try it
      const childAttr = hostRead(() => child.getAttribute?.('src'));
      if (childAttr == null || childAttr === '' || this.#hasLaterSource(child)) return;
    }
    const childSrc = child !== undefined ? hostRead(() => child.src) : undefined;
    const error = el.error as { code?: unknown; message?: unknown } | null;
    const code = asNumber(error?.code);
    const codeName = code === undefined ? undefined : CODE_NAMES[code];
    const message =
      typeof error?.message === 'string' && error.message.length <= MAX_RAW_MESSAGE
        ? error.message
        : undefined;
    this.emit('breadcrumb', {
      type: 'system',
      category: 'media.error',
      level: 'error',
      message: `Media error${codeName !== undefined ? ` ${codeName}` : ''}`,
      data: {
        ...(code !== undefined ? { code } : {}),
        ...(codeName !== undefined ? { codeName } : {}),
        ...(message !== undefined && message !== ''
          ? { errorMessage: sanitizeErrorMessage(message).slice(0, MAX_MESSAGE) }
          : {}),
        ...this.#describe(el, childSrc),
      },
    });
  }, true);

  readonly #onPlaying = this.#guard((el) => this.#track(el));

  #track(el: MediaLike): void {
    // Only a <video> has playback quality; without WeakRef nothing can be sampled without retaining the element.
    if (upper(el.tagName) !== 'VIDEO' || typeof el.getVideoPlaybackQuality !== 'function') return;
    if (typeof WeakRef !== 'function') return;
    const state = this.#stateOf(el);
    if (state.ref !== undefined || this.#tracked.size >= MAX_TRACKED) return;
    const quality = this.#quality(el);
    state.dropped = quality?.dropped ?? 0;
    state.total = quality?.total ?? 0;
    state.epoch = this.#epoch;
    state.ref = new WeakRef(el);
    this.#tracked.add(state.ref);
    if (!this.#timerOn) {
      this.#timerOn = true;
      this.#timer = this.#scheduler.setInterval(() => this.#sample(), SAMPLE_MS);
    }
  }

  readonly #onStop = this.#guard((el) => this.#untrack(el));

  #quality(el: MediaLike): { dropped: number; total: number } | undefined {
    const q = hostRead(() => el.getVideoPlaybackQuality?.()) as
      | { droppedVideoFrames?: unknown; totalVideoFrames?: unknown }
      | undefined;
    const dropped = asNumber(q?.droppedVideoFrames);
    const total = asNumber(q?.totalVideoFrames);
    return dropped === undefined || total === undefined ? undefined : { dropped, total };
  }

  #sample(): void {
    for (const ref of [...this.#tracked]) {
      try {
        const el = ref.deref() as MediaLike | undefined;
        if (el === undefined) {
          this.#tracked.delete(ref);
          continue;
        }
        if (el.paused === true || el.ended === true) {
          this.#untrack(el);
          continue;
        }
        const quality = this.#quality(el);
        const state = this.#stateOf(el);
        if (quality === undefined) continue;
        const dropped = quality.dropped - state.dropped;
        const total = quality.total - state.total;
        state.dropped = quality.dropped;
        state.total = quality.total;
        if (state.epoch !== this.#epoch) {
          state.epoch = this.#epoch;
          continue; // a blackout began or ended within this interval: not reported, baseline only
        }
        // A masked video stays tracked (nothing says when it is unmasked) but is neither described nor reported meanwhile; its
        // baseline still moves, so frames dropped while masked are never folded into the first interval after the mask lifts.
        if (isMaskedTarget(el)) continue;
        // A counter that went backwards is a new source: a new baseline, nothing to report.
        if (dropped < MIN_DROPPED || total <= 0 || dropped / total < MIN_RATIO) continue;
        this.emit('breadcrumb', {
          type: 'system',
          category: 'media.dropped-frames',
          level: 'warning',
          message: `Video dropped ${dropped} of ${total} frames`,
          data: {
            dropped,
            total,
            droppedTotal: quality.dropped,
            totalTotal: quality.total,
            ...this.#describe(el),
          },
        });
      } catch {
        // observe-only
      }
    }
    this.#stopTimerIfIdle();
  }

  protected onActivate(): void {
    const doc = this.#env.document;
    doc.addEventListener('waiting', this.#onWaiting, true);
    doc.addEventListener('stalled', this.#onStalled, true);
    doc.addEventListener('error', this.#onError, true);
    doc.addEventListener('playing', this.#onPlaying, true);
    doc.addEventListener('pause', this.#onStop, true);
    doc.addEventListener('ended', this.#onStop, true);
    doc.addEventListener('emptied', this.#onStop, true);
    this.#discover();
  }

  /** A video already playing when capture starts (autoplay before launch, a restart) fires no `playing` again: find it. */
  #discover(): void {
    const found = hostRead(() => this.#env.document.querySelectorAll?.('video'));
    if (found == null) return;
    for (let i = 0; i < found.length && i < MAX_TRACKED * 4; i++) {
      try {
        const el = found[i] as MediaLike;
        // HAVE_FUTURE_DATA or more, not paused or ended: it is playing now
        if (el.paused !== false || el.ended === true || (asNumber(el.readyState) ?? 0) < 3)
          continue;
        if (isMaskedTarget(el)) continue;
        this.#track(el);
      } catch {
        // observe-only
      }
    }
  }

  protected override onDeactivate(): void {
    const doc = this.#env.document;
    doc.removeEventListener('waiting', this.#onWaiting, true);
    doc.removeEventListener('stalled', this.#onStalled, true);
    doc.removeEventListener('error', this.#onError, true);
    doc.removeEventListener('playing', this.#onPlaying, true);
    doc.removeEventListener('pause', this.#onStop, true);
    doc.removeEventListener('ended', this.#onStop, true);
    doc.removeEventListener('emptied', this.#onStop, true);
    // The per-element state outlives the set: forget the refs, or a video still playing on re-activation is never sampled again.
    for (const ref of this.#tracked) {
      const el = ref.deref();
      if (el !== undefined) delete this.#states.get(el)?.ref;
    }
    this.#tracked.clear();
    this.#stopTimerIfIdle();
  }
}

export function createMediaHealthSource(
  env: MediaHealthEnv,
): Interceptor<{ breadcrumb: BreadcrumbInput }> {
  return new MediaHealthSourceImpl(env);
}

const listenable = (value: unknown): value is Listenable =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Listenable).addEventListener === 'function' &&
  typeof (value as Listenable).removeEventListener === 'function';

/** The window's media-health source, shared through the carrier; undefined without a document to listen on. */
export function mediaHealthSourceFor(
  doc: object | undefined,
  options: {
    carrier?: object;
    onError?: (error: unknown) => void;
    scheduler?: Scheduler;
  } = {},
): (Interceptor<{ breadcrumb: BreadcrumbInput }> & MediaHealthSource) | undefined {
  try {
    if (!listenable(doc)) return undefined;
    return getOrCreateInterceptor(
      'browser-media-health',
      () =>
        createMediaHealthSource({
          document: doc,
          ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
        }),
      options.carrier,
    );
  } catch (error) {
    reportGuarded(options.onError, error); // a hostile document costs this surface only
    return undefined;
  }
}

/** Pumps the source into `client.addBreadcrumb`, at most {@link MAX_PER_WINDOW} per {@link WINDOW_MS}, dropped during a blackout. Gated by `captureBreadcrumbs`. */
class MediaHealthProvider extends CaptureProviderBase {
  readonly name = 'media-health';
  readonly controllingOption = BugseeOption.CaptureBreadcrumbs;
  readonly #source: MediaHealthSource;
  readonly #sink: (breadcrumb: BreadcrumbInput) => void;
  readonly #blackout: BlackoutGate | undefined;
  readonly #now: () => number;
  readonly #srcFilter: SrcFilter | undefined;
  #off: (() => void) | undefined;
  #offBlackout: (() => void) | undefined;
  #windowStart = 0;
  #sent = 0;
  #dropped = 0;

  constructor(
    source: MediaHealthSource,
    sink: (breadcrumb: BreadcrumbInput) => void,
    blackout: BlackoutGate | undefined,
    now: () => number,
    srcFilter: SrcFilter | undefined,
  ) {
    super();
    this.#srcFilter = srcFilter;
    this.#source = source;
    this.#sink = sink;
    this.#blackout = blackout;
    this.#now = now;
  }

  /** The app's network veto over an address: the `src` it hides is dropped, and so is the error text (it can quote it). */
  #filtered(crumb: BreadcrumbInput): BreadcrumbInput {
    const data = crumb.data as Record<string, unknown> | undefined;
    const src = data?.src;
    if (this.#srcFilter === undefined) return crumb;
    if (typeof src !== 'string') {
      // No address to show the filter (none, or too long to report): the error text may still quote one, so it cannot be vetted.
      if (data === undefined || !('errorMessage' in data)) return crumb;
      const { errorMessage: _dropped, ...rest } = data;
      return { ...crumb, data: rest };
    }
    const next = this.#srcFilter(src);
    const { src: _src, errorMessage: _message, ...rest } = data as Record<string, unknown>;
    if (next === undefined) return { ...crumb, data: rest };
    // The error text can quote the address as the app first saw it: kept only when the filter left the address alone.
    return {
      ...crumb,
      data: {
        ...rest,
        src: next,
        ...(next === src && _message !== undefined ? { errorMessage: _message } : {}),
      },
    };
  }

  protected onStart(): void {
    this.#windowStart = 0;
    this.#sent = 0;
    this.#dropped = 0;
    // An interval of dropped frames that overlaps a blackout is never reported: the source re-baselines on each transition.
    this.#offBlackout = this.#blackout?.onChange(() => this.#source.rebaseline?.());
    this.#off = this.#source.on('breadcrumb', (original) => {
      if (this.#blackout?.isActive() === true) return;
      const at = this.#now();
      if (this.#sent === 0 || at - this.#windowStart >= WINDOW_MS) {
        this.#windowStart = at;
        this.#sent = 0;
      }
      if (this.#sent >= MAX_PER_WINDOW) {
        this.#dropped += 1;
        return;
      }
      const crumb = this.#filtered(original); // only what will be recorded is shown to the app's filter
      this.#sent += 1;
      const dropped = this.#dropped;
      this.#dropped = 0;
      this.#sink(dropped > 0 ? { ...crumb, data: { ...crumb.data, suppressed: dropped } } : crumb);
    });
  }

  protected override onStop(): void {
    this.#off?.();
    this.#off = undefined;
    this.#offBlackout?.();
    this.#offBlackout = undefined;
  }
}

/** The app's network veto for an address: the (possibly rewritten) address, or undefined when it must not be reported. */
export type SrcFilter = (url: string) => string | undefined;

export function createMediaHealthProvider(
  source: MediaHealthSource,
  sink: (breadcrumb: BreadcrumbInput) => void,
  blackout?: BlackoutGate,
  now: () => number = () => Date.now(),
  srcFilter?: SrcFilter,
): CaptureProvider {
  return new MediaHealthProvider(source, sink, blackout, now, srcFilter);
}
