import { MathAbs, MathFloor, ReflectApply } from '@bugsee/util';
import { MapCtor, mapHas } from './dom-reads';

// A secure field moved by a stylesheet edit (`insertRule`, a rule's style, `adoptedStyleSheets`, ...) leaves no DOM record and need not
// resize anything, so nothing asked for its rect again (#913). IntersectionObservers do, per field: one whose root is shrunk onto the
// field's own rect, so leaving or outgrowing it is a callback; one plain one for all, for a field that comes into view or gets a box.
// No frame loop, no standing timer, no patched page API, nothing on a page without secure fields. Pinned at load: what a page replaces
// afterwards is not used. No ResizeObserver per field: a page that sizes a field from its own would get a "loop completed with
// undelivered notifications" error on `window` because of ours.
// Not an intrinsic alias: fake timers and spies must keep working.
const DateNow = (): number => Date.now();
type Rect = { top: number; left: number; right: number; bottom: number };
type El = { getBoundingClientRect(): Rect };
type Entry = {
  target: El;
  boundingClientRect: Rect;
  rootBounds?: Rect | null;
  intersectionRatio?: number;
};
interface Observer {
  observe(target: unknown): void;
  unobserve?(target: unknown): void;
  disconnect(): void;
}
type Ctor = new (callback: (entries: Entry[]) => void, options?: unknown) => Observer;
type Size = { clientWidth: number; clientHeight: number };
type Frame = (run: () => void) => unknown;
type Cancel = (handle: unknown) => void;
type Field = {
  at: Rect;
  own?: Observer | undefined;
  /** For a partly clipped field: the same share with no shrunk root, which sees it slide further into view. */
  clipped?: Observer | undefined;
  /** Its move observer is not on `at`, or not as it should be. */
  stale: boolean;
  /** How often its observers were corrected for `at`: capped, so that no page can drive a loop. */
  tuned?: number | undefined;
  /** The visible share of a clipped field, the threshold to watch. */
  ratio?: number | undefined;
};

const realm = globalThis as unknown as {
  IntersectionObserver?: Ctor;
  requestAnimationFrame?: Frame;
  cancelAnimationFrame?: Cancel;
  innerWidth?: number;
  innerHeight?: number;
};
const PinnedIntersectionObserver = realm.IntersectionObserver;
const rawFrame = realm.requestAnimationFrame;
const PinnedFrame: Frame | undefined =
  typeof rawFrame === 'function' ? (run) => ReflectApply(rawFrame, realm, [run]) : undefined;
const rawCancel = realm.cancelAnimationFrame;
const PinnedCancel: Cancel | undefined =
  typeof rawCancel === 'function'
    ? (handle) => void ReflectApply(rawCancel, realm, [handle])
    : undefined;

/** The most fields watched at once: those with a box first, then collection order (inputs before `.bugsee-hide`). The rest are as
 *  without a watch. */
export const MAX_WATCHED = 64;
const hasBox = ({ top, left, right, bottom }: Rect): boolean => right > left && bottom > top;
/** Move observers are rebuilt at most once per period, however often the rects change. */
const ARM_MS = 100;
/** A scroll's hold ends this long after its LAST event. They come 16-20 ms apart, so a few dropped ones do not end it early; ending
 *  early costs one rebuild, no more. It is also the longest a field moved after the last event waits for the collection. */
const HOLD_MS = 100;
/** Corrections of a clipped field's share, per collected rect. */
const MAX_TUNES = 4;

export function createSecureWatch(opts: {
  document: unknown;
  /** A recompute is already pending: a signal adds nothing to it, and is dropped before anything is read. */
  busy: () => boolean;
  /** A watched field is no longer where it was collected. */
  moved: () => void;
  /** A hold ended: collect afresh, now. */
  settled?: () => void;
  intersectionObserver?: Ctor | null;
  requestAnimationFrame?: Frame | null;
  cancelAnimationFrame?: Cancel | null;
}): {
  /** Answers whether an element is new, or its rect is not the one of the last call. */
  sync(seen: ReadonlyMap<El, Rect>): boolean;
  hold(): void;
  stop(): void;
} {
  const Io =
    opts.intersectionObserver === undefined
      ? PinnedIntersectionObserver
      : opts.intersectionObserver;
  const frame = opts.requestAnimationFrame === undefined ? PinnedFrame : opts.requestAnimationFrame;
  const cancel = opts.cancelAnimationFrame === undefined ? PinnedCancel : opts.cancelAnimationFrame;
  const fields = new MapCtor<El, Field>();
  /** The frame still asked for. Left pending, it keeps an off-screen frame rendering in WebKit (#937). */
  let requested: unknown;
  const unrequest = (): void => {
    if (requested !== undefined) {
      const handle = requested;
      requested = undefined;
      quietly(() => cancel?.(handle));
    }
  };
  let view: Observer | undefined;
  let timer: unknown;
  /** The size of the observers' root, and what the page said it was when that was last taken. */
  let width = 0;
  let height = 0;
  let viewport = '';
  /** Collections seen: a signal older than the latest is already answered. */
  let collections = 0;
  /** The timer that ends a hold: while there is one, nothing is observed. */
  let held: unknown;
  /** By when that hold is surely over, whatever became of its timer (a page can clear every id): twice its length, so as never to
   *  run ahead of a timer that is merely due. */
  let heldUntil = 0;
  /** Which timer may end it: one that came late, or that the page would not let be cleared, must not end a later hold. */
  let holds = 0;
  let waiting: (() => void) | undefined;
  let fallback: unknown;
  // Every entry point is a page-run callback or a teardown: nothing here may throw into the page.
  const quietly = (run: () => void): void => {
    try {
      run();
    } catch {
      // the field stays as it would be without a watch
    }
  };
  /** Under a pixel apart: an observer's rect differs from `getBoundingClientRect` by that under a transform or a zoom. */
  const same = (a: Rect, b: Rect): boolean =>
    MathAbs(a.top - b.top) < 1 &&
    MathAbs(a.left - b.left) < 1 &&
    MathAbs(a.right - b.right) < 1 &&
    MathAbs(a.bottom - b.bottom) < 1;
  const check = (entries: Entry[]): void => {
    quietly(() => {
      if (opts.busy()) {
        return;
      }
      for (const { target, boundingClientRect } of entries) {
        const field = fields.get(target);
        if (field !== undefined && !same(field.at, boundingClientRect)) {
          signal();
          return;
        }
      }
    });
  };
  // An observer reports a script's scroll before that frame's `scroll` event, which collects anyway: wait a frame, and act only if
  // nothing was collected meanwhile. Where no frame can be asked for, at once; where it never comes, from a timer.
  const signal = (): void => {
    if (waiting !== undefined) {
      return;
    }
    const since = collections;
    const act = (): void => {
      if (waiting !== act) {
        return;
      }
      waiting = undefined;
      quietly(() => clearTimeout(fallback as number));
      unrequest();
      if (since === collections && !opts.busy()) {
        quietly(opts.moved);
      }
    };
    waiting = act;
    try {
      if (!frame) {
        act();
        return;
      }
      fallback = setTimeout(act, ARM_MS);
      (fallback as { unref?: () => void }).unref?.();
      requested = frame(() => {
        requested = undefined;
        act();
      });
    } catch {
      act();
    }
  };
  const schedule = (): void => {
    if (timer === undefined) {
      timer = setTimeout(arm, ARM_MS);
      (timer as { unref?: () => void }).unref?.();
    }
  };
  const restale = (field: Field): void => {
    field.stale = true;
    field.tuned = field.ratio = undefined;
  };
  // The document as root says how big the root really is. The page's own numbers are wrong on a mobile page wider than the screen,
  // and in quirks mode where `body` scrolls.
  const measure = ({ rootBounds: bounds }: Entry): void => {
    if (!bounds) {
      return;
    }
    const w = bounds.right - bounds.left;
    const h = bounds.bottom - bounds.top;
    if (w > 0 && h > 0 && (MathAbs(w - width) >= 1 || MathAbs(h - height) >= 1)) {
      width = w;
      height = h;
      fields.forEach(restale);
      schedule();
    }
  };
  const onView = (entries: Entry[]): void => {
    quietly(() => measure(entries[entries.length - 1] as Entry));
    check(entries);
  };
  // A field only partly visible crosses no fixed threshold as it moves: its own share is one.
  const tune = (field: Field, { intersectionRatio: ratio = 1 }: Entry): void => {
    const tuned = field.tuned ?? 0;
    // 99 % and up is a rounding, not a clip
    const changed = ratio > 0 && ratio < 0.99 && MathAbs(ratio - (field.ratio ?? 0)) > 0.001;
    if (!field.stale && changed && tuned < MAX_TUNES) {
      field.tuned = tuned + 1;
      field.stale = true;
      field.ratio = ratio;
      schedule();
    }
  };
  const viewObserver = (): Observer => {
    const threshold = [0, 0.5, 1];
    try {
      return new (Io as Ctor)(onView, { root: opts.document, threshold });
    } catch {
      return new (Io as Ctor)(onView, { threshold }); // an engine that takes no document as a root
    }
  };
  const arm = (): void => {
    timer = undefined;
    quietly(armStale);
  };
  const armStale = (): void => {
    if (held !== undefined) {
      return; // an arm that was already pending when the hold began
    }
    for (const [el, field] of fields) {
      if (!field.stale) {
        continue;
      }
      field.stale = false;
      quietly(() => {
        disarm(field);
        if (!hasBox(field.at)) {
          return; // no box: the plain observer sees it get one
        }
        const { top, left, right, bottom } = field.at;
        const inset = (value: number): string => `${-MathFloor(value)}px`;
        const { ratio } = field;
        const share = ratio === undefined ? [] : [ratio, ratio + 0.01];
        // The share is read from this one only: the two differ by rounding and would rebuild each other.
        const report = (entries: Entry[]): void => {
          quietly(() => tune(field, entries[entries.length - 1] as Entry));
          check(entries);
        };
        field.own = new (Io as Ctor)(report, {
          root: opts.document,
          rootMargin: `${inset(top)} ${inset(width - right)} ${inset(height - bottom)} ${inset(left)}`,
          threshold: ratio === undefined ? [0, 0.5, 0.9, 0.99, 1] : [0, ...share, 1],
        });
        field.own.observe(el);
        if (ratio !== undefined) {
          field.clipped = new (Io as Ctor)(check, { root: opts.document, threshold: share });
          field.clipped.observe(el);
        }
      });
    }
  };
  const disarm = (field: Field): void => {
    quietly(() => field.own?.disconnect());
    quietly(() => field.clipped?.disconnect());
    field.own = field.clipped = undefined;
  };
  const look = (el: El): void => {
    view ??= viewObserver();
    view.observe(el); // nothing for an element it already observes
  };
  // The collection first: the observers are armed on what it read, and its own sync arms nothing while the hold stands.
  const release = (mine: number): void => {
    if (mine !== holds || held === undefined) {
      return; // superseded, or stopped
    }
    quietly(() => opts.settled?.());
    held = undefined;
    quietly(() => {
      for (const el of fields.keys()) {
        look(el);
      }
    });
    quietly(armStale);
  };
  const drop = (el: El): void => {
    const field = fields.get(el);
    fields.delete(el);
    if (field) {
      disarm(field);
    }
    quietly(() => view?.unobserve?.(el));
  };
  return {
    sync(seen): boolean {
      collections++;
      if (!Io || (seen.size === 0 && fields.size === 0)) {
        return false;
      }
      let changed = false;
      quietly(() => {
        const watched = new MapCtor<El, Rect>();
        // Hidden fields ahead of a visible one must not take every place.
        for (const boxed of [true, false]) {
          for (const [el, rect] of seen) {
            if (watched.size < MAX_WATCHED && hasBox(rect) === boxed) {
              watched.set(el, rect);
            }
          }
        }
        for (const el of fields.keys()) {
          if (!mapHas(watched, el)) {
            drop(el);
          }
        }
        // Read here, right after the collection measured the fields (layout is clean), never when arming. The scrolling element's
        // client size is the viewport's in quirks mode too.
        const doc = opts.document as { scrollingElement?: Size | null; documentElement?: Size };
        const page = doc.scrollingElement ?? doc.documentElement;
        const client = [page?.clientWidth ?? 0, page?.clientHeight ?? 0] as const;
        // A rotation or a keyboard moves no top-left field but makes every observer's root wrong: all are rebuilt, and the root
        // is measured afresh.
        const now = `${client} ${realm.innerWidth} ${realm.innerHeight}`;
        let stale = false;
        if (now !== viewport) {
          viewport = now;
          [width, height] = client;
          view?.disconnect();
          view = undefined;
          fields.forEach(restale);
          stale = fields.size > 0;
        }
        for (const [el, rect] of watched) {
          const field = fields.get(el);
          if (field === undefined) {
            fields.set(el, { at: rect, stale: true });
          } else if (!same(field.at, rect)) {
            field.at = rect;
            restale(field);
          } else {
            continue;
          }
          stale = changed = true;
        }
        if (held !== undefined) {
          if (DateNow() < heldUntil) {
            return;
          }
          quietly(() => clearTimeout(held as number)); // overdue, or cleared by the page
          held = undefined;
          quietly(() => clearTimeout(timer as number)); // a page that cleared it may have cleared this one, which would block the arm
          timer = undefined;
          stale = true;
        }
        for (const el of watched.keys()) {
          look(el);
        }
        if (stale) {
          schedule();
        }
      });
      return changed;
    },
    // The document is scrolling: each event collects anyway, and observers being rebuilt under it delay the mask (#953).
    hold(): void {
      quietly(() => {
        if (!Io || fields.size === 0) {
          return;
        }
        const previous = held;
        const mine = ++holds;
        held = setTimeout(() => release(mine), HOLD_MS); // first: with no timer to end it, nothing is held
        heldUntil = DateNow() + 2 * HOLD_MS;
        (held as { unref?: () => void }).unref?.();
        if (previous !== undefined) {
          clearTimeout(previous as number);
          return;
        }
        waiting = undefined;
        unrequest();
        fields.forEach((field) => {
          disarm(field);
          restale(field);
        });
        view?.disconnect();
        view = undefined;
      });
    },
    stop(): void {
      quietly(() => clearTimeout(held as number));
      held = undefined;
      waiting = undefined;
      unrequest();
      viewport = '';
      quietly(() => {
        for (const el of fields.keys()) {
          drop(el);
        }
      });
      quietly(() => view?.disconnect());
      view = undefined;
      // Last, and contained: a page may have removed or replaced it, and the observers must be gone whatever it does.
      quietly(() => clearTimeout(timer as number));
      quietly(() => clearTimeout(fallback as number));
      timer = undefined;
    },
  };
}
