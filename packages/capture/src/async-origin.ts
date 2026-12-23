// Async origin capture (docs/design/async-origin-capture.md §4). A platform API that fails ASYNCHRONOUSLY rejects with a
// value that has no stack (`video.play()` → a `NotSupportedError` DOMException), so the report says what failed and not where.
// This wraps the promise-returning methods listed in `async-origin-table.ts` and records the CALL SITE, keyed by the REASON
// object so it can be found again wherever the rejection surfaces (`unhandledrejection`, a framework's error handler, a boundary).
//
// The trap that shapes the code: attaching ANY reaction to a promise marks it handled and silences `unhandledrejection`. So the
// wrapper returns a DERIVED promise, built with a PRISTINE `then` (never the global one, which zone.js / core-js / Bluebird
// replace), and when no pristine `then` exists it attaches nothing and keys the origin by the returned promise instead.
// A wrapper must never break the app's call: every failure of our own degrades to "return the platform's promise untouched".
//
// Runtime-portable: it reaches runtime globals only through the injected `global`; no DOM or `node:*` types.
import {
  ObjectDefineProperty,
  ObjectGetOwnPropertyDescriptor,
  ObjectGetPrototypeOf,
} from '@bugsee/util';
import {
  ASYNC_ORIGIN_EXTRAS,
  ASYNC_ORIGIN_TABLE,
  type AsyncOriginMode,
  type AsyncOriginRow,
  rowTargets,
} from './async-origin-table';

/** Where a platform API was called. */
export interface AsyncOrigin {
  /** `Interface.method` of the target the method was found on, e.g. `HTMLMediaElement.play`. */
  api: string;
  /** The receiver (`this`) of the call: the element / registry / context. Describe it at REPORT time, not here. */
  target: unknown;
  /** Holds the call-site stack. `.stack` is formatted lazily by the engine, so reading it is paid only when a report needs it. */
  holder: { stack?: string };
  /**
   * Set by the zone.js rejection hook once zone.js DRAINED the rejection (it is unhandled for good): the reason had NO frames of its own,
   * and what a framework hands the report with it is zone.js's drain loop (`ErrorHandler.handleError` runs from it), so this call site
   * leads those frames.
   */
  stackless?: true;
  /** Leading stack frames that are the wrapper's own (1 when the engine could not omit it, else 0). */
  skip: number;
}

export interface AsyncOriginRecorder {
  /** The origin for a rejection reason: its own, else one found through `reason.cause` (a few levels). */
  originOf(reason: unknown): AsyncOrigin | undefined;
  /** The origin recorded against a promise, for the fallback mode that attaches no reaction (a bare call only). */
  originOfPromise(promise: unknown): AsyncOrigin | undefined;
  /**
   * Link the origin recorded for a PROMISE (the fallback mode, which attaches no reaction) to the reason that promise rejected with, so
   * the report can find it by reason. An `unhandledrejection` event carries both. A no-op when the reason already has an origin, the
   * promise has none, or the reason is not an object.
   */
  adoptPromise(reason: unknown, promise: unknown): void;
  /** Install the `armed` rows. Called on the first stackless rejection nobody could locate; idempotent. */
  arm(): void;
  /** The stack of a throwaway call through the wrapper: the wrapper's call site is the first non-native frame after the first (the thrower's own) frame; found by position because a minifier renames the thrower. */
  readonly probeStack?: string | undefined;
  /** `Interface.method` of every wrapper currently installed (targets named for mixins). */
  readonly installed: readonly string[];
  /** Restore every method this recorder wrapped (leaving one that another patcher has since wrapped on top). */
  stop(): void;
}

type ThenFn = (this: unknown, ...args: unknown[]) => unknown;
type CaptureStackTrace = (target: object, constructorOpt: (...args: never[]) => unknown) => void;

export interface InstallAsyncOriginsOptions {
  /** The realm to patch. Default `globalThis`. */
  global?: object;
  /** Default: the generated table plus the hand-added extras. */
  rows?: readonly AsyncOriginRow[];
  /** Which modes to install. Default `['always', 'armed']`; `armed` rows install on `arm()`, `off` rows only when asked for. */
  modes?: readonly AsyncOriginMode[];
  /** A `then` known to be the engine's own. Default: the engine intrinsic, else the global one if still native, else a hidden iframe's. `null`: none. */
  cleanThen?: ThenFn | null;
  /**
   * Does a `stack` string carry frames? Default: a regex for V8 `at ...` and Firefox/Safari `name@url:line:col` lines. The browser passes
   * its own parser (`parseStack(stack).length > 0`) so the recorder and the report decide "stackless" the same way (one definition).
   */
  hasFrames?: (stack: string) => boolean;
  /** Where the engine-intrinsic promise prototype comes from. Default: the prototype of an async function's result. A test seam. */
  intrinsicPromisePrototype?: () => unknown;
  /** `Error.captureStackTrace` where the engine has it (omits the wrapper frame, one capture). `null`: not available. */
  captureStackTrace?: CaptureStackTrace | null;
  onError?: (error: unknown) => void;
}

const MARK = Symbol.for('bugsee.asyncOrigin');
/**
 * Settled calls in a row with no stackless rejection after which a method stops recording (round 14: the CPU bound). A stack capture
 * per call cost +2.6 us in Chromium and doubled Firefox's busy time in a 14k calls/s page, nearly all of it `scheduler.yield` and
 * `postTask`, which never reject stackless there.
 */
const QUIET_AFTER = 1024;
/** A quiet method still records one call in this many (a probe): a method that starts failing stackless is recorded again. */
const PROBE_EVERY = 1024;
const CAUSE_DEPTH = 3;
const ZONE_THEN = '__zone_symbol__then';

const isObjectLike = (value: unknown): value is object =>
  (typeof value === 'object' && value !== null) || typeof value === 'function';

// Never throws: a platform result with a hostile `then` getter is simply not a thenable to us (the call must still return it).
const isThenable = (value: unknown): value is { then: unknown } => {
  try {
    return isObjectLike(value) && typeof (value as { then?: unknown }).then === 'function';
  } catch {
    return false;
  }
};

/**
 * Does a `stack` string carry FRAMES? Chromium's async DOMExceptions have a stack that is only the header line (`NotAllowedError: ...`),
 * which is no more use than none, so a bare "is it a non-empty string" would leave the call site unrecorded for exactly those.
 * V8 frames are `at ...`; Firefox and Safari frames are `name@url:line:col`.
 */
const defaultHasFrames = (stack: string): boolean =>
  stack
    .split('\n')
    // V8: an INDENTED `at ...` line (a message line that merely starts with "at " is not indented). Firefox/Safari: a line that ENDS in
    // `url:line:col` after an `@` (header text such as `user@host:8080` has no line and column).
    .some((line) => /^\s+at\s+\S/.test(line) || /^[^\n]*@\S+:\d+:\d+\s*$/.test(line));

const isNative = (fn: unknown): boolean =>
  typeof fn === 'function' &&
  /\{\s*\[native code\]\s*\}\s*$/.test(Function.prototype.toString.call(fn));

/**
 * The engine's own `then`, from the prototype of a promise an async function returns: that promise is made by the engine, not by
 * whatever now sits on `globalThis.Promise`, so no library can have swapped it. (A toString-based check on the GLOBAL cannot be
 * trusted: core-js patches `Function.prototype.toString` so its own `Promise` and `then` read as `[native code]`, and calling its
 * `then` on a native promise throws.)
 */
const defaultIntrinsicPromisePrototype = (): unknown =>
  ObjectGetPrototypeOf((async () => undefined)());

function intrinsicThen(prototypeOf: () => unknown): ThenFn | undefined {
  try {
    const then = (prototypeOf() as { then?: unknown } | null | undefined)?.then;
    return isNative(then) ? (then as ThenFn) : undefined;
  } catch {
    return undefined;
  }
}

/** A `then` that is the engine's own, read once at install. See design §4.1a. Never throws: a hostile realm just has none. */
function cleanThenOf(
  global: Record<string, unknown>,
  prototypeOf: () => unknown,
): ThenFn | undefined {
  try {
    const intrinsic = intrinsicThen(prototypeOf);
    if (intrinsic !== undefined) {
      return intrinsic;
    }
    // Something patched the native prototype's `then` in place (zone.js does, and keeps the original on the promise: see ZONE_THEN).
    const own = (global.Promise as { prototype?: { then?: unknown } } | undefined)?.prototype?.then;
    if (isNative(global.Promise) && isNative(own)) {
      return own as ThenFn;
    }
    // The global Promise was replaced (zone.js, core-js, Bluebird): a fresh same-origin iframe still has the native one. A promise
    // from another realm is fine: the brand check is on the promise, not the realm.
    const doc = global.document as
      | {
          createElement?: (tag: string) => {
            style?: Record<string, string>;
            setAttribute?: (name: string, value: string) => void;
            remove?: () => void;
            contentWindow?: { Promise?: { prototype?: { then?: unknown } } };
          };
          documentElement?: { appendChild?: (node: unknown) => unknown };
        }
      | undefined;
    const frame = doc?.createElement?.('iframe');
    if (frame === undefined || doc?.documentElement?.appendChild === undefined) {
      return undefined;
    }
    if (frame.style !== undefined) {
      frame.style.display = 'none';
    }
    frame.setAttribute?.('aria-hidden', 'true');
    doc.documentElement.appendChild(frame);
    try {
      const then = frame.contentWindow?.Promise?.prototype?.then;
      return isNative(then) ? (then as ThenFn) : undefined;
    } finally {
      frame.remove?.(); // also when the read throws: never leave the probe in the page
    }
  } catch {
    return undefined;
  }
}

type Observe = (promise: object, target: unknown, self: (...args: never[]) => unknown) => unknown;

/**
 * THE wrapper: every wrapped method (and the probe below) is one of these, so the `original.apply(...)` line is ONE source location.
 * That location is what shows up as the top frame of a reason's own stack when the wrapped API rejects with a stack made inside the
 * call (a TypeError from argument validation), and what `probeStack` lets a report recognise and drop.
 */
function createWrapper(
  original: (...args: unknown[]) => unknown,
  state: { active: boolean },
  observe: Observe,
): (this: unknown, ...args: unknown[]) => unknown {
  return function wrapped(this: unknown, ...args: unknown[]): unknown {
    const result = original.apply(this, args);
    if (!state.active || !isThenable(result)) {
      return result;
    }
    try {
      return observe(result as object, this, wrapped as never);
    } catch {
      return result;
    }
  };
}

/** The stack of a throwaway call through {@link createWrapper}: the wrapper's call site is the first non-native frame after the first (the thrower's own) frame; found by position because a minifier renames the thrower. */
function probeStackOf(ErrorCtor: unknown): string | undefined {
  let stack: unknown;
  try {
    const Ctor = (typeof ErrorCtor === 'function' ? ErrorCtor : Error) as new (
      message: string,
    ) => unknown;
    const probe = createWrapper(
      function probeThrower(): never {
        throw new Ctor('probe');
      },
      { active: false },
      /* v8 ignore next -- the thrower throws before the wrapper can reach observe */
      (promise) => promise,
    );
    probe.call(undefined);
  } catch (error) {
    stack = (error as { stack?: unknown } | null)?.stack;
  }
  return typeof stack === 'string' ? stack : undefined;
}

/**
 * Whether one wrapped method records its calls (round 14 H). It stops after {@link QUIET_AFTER} quiet settles (fulfilled, or rejected
 * WITH a stack); a stackless rejection while recording makes it `sticky` (recorded for good, so every later call of a failing site is
 * located the same way and signs once); `arm()` records it again.
 */
interface Meter {
  recording: boolean;
  quiet: number;
  sticky: boolean;
  skipped: number;
}

interface Installed {
  key: string;
  owner: Record<string, unknown>;
  name: string;
  original: unknown;
  wrapper: unknown;
  state: { active: boolean };
  meter: Meter;
}

export function installAsyncOrigins(options: InstallAsyncOriginsOptions = {}): AsyncOriginRecorder {
  const global = (options.global ?? globalThis) as Record<string, unknown>;
  const rows = options.rows ?? [...ASYNC_ORIGIN_TABLE, ...ASYNC_ORIGIN_EXTRAS];
  const modes = new Set<AsyncOriginMode>(options.modes ?? ['always', 'armed']);
  const onError = options.onError ?? (() => undefined);
  const cleanThen =
    options.cleanThen === undefined
      ? cleanThenOf(global, options.intrinsicPromisePrototype ?? defaultIntrinsicPromisePrototype)
      : (options.cleanThen ?? undefined);
  const captureStackTrace: CaptureStackTrace | undefined =
    options.captureStackTrace === undefined
      ? (
          global.Error as { captureStackTrace?: CaptureStackTrace } | undefined
        )?.captureStackTrace?.bind(global.Error)
      : (options.captureStackTrace ?? undefined);

  const probeStack = probeStackOf(global.Error);
  const framesIn = options.hasFrames ?? defaultHasFrames;
  // A non-string stack has none; a stack GETTER that throws, or a predicate that throws, counts as "no frames" (keep the call site;
  // nothing escapes into the page).
  const reasonHasFrames = (reason: object): boolean => {
    try {
      const stack = (reason as { stack?: unknown }).stack;
      return typeof stack === 'string' && framesIn(stack);
    } catch {
      return false;
    }
  };
  const byReason = new WeakMap<object, AsyncOrigin>();
  const byPromise = new WeakMap<object, AsyncOrigin>();
  const installed: Installed[] = [];
  let stopped = false;

  const thenOf = (promise: object): ThenFn | undefined => {
    const stored = (promise as Record<string, unknown>)[ZONE_THEN];
    return typeof stored === 'function' ? (stored as ThenFn) : cleanThen;
  };

  function wrap(owner: Record<string, unknown>, name: string, api: string): Installed | undefined {
    const descriptor = ObjectGetOwnPropertyDescriptor(owner, name);
    const original = descriptor?.value;
    if (
      descriptor === undefined ||
      typeof original !== 'function' ||
      (original as { [MARK]?: boolean })[MARK] === true
    ) {
      return undefined;
    }
    const state = { active: true };
    const meter: Meter = { recording: true, quiet: 0, sticky: false, skipped: 0 };
    const quietly = (): void => {
      if (!meter.sticky && ++meter.quiet >= QUIET_AFTER) meter.recording = false;
    };
    const fulfilled = (value: unknown): unknown => {
      quietly();
      return value;
    };
    // Every call is recorded while the method can still fail stackless (no per-minute budget, round 13: past one, a call passed
    // through unrecorded and one site signed two ways). A method that has failed stackless is recorded for good; one that has not,
    // after QUIET_AFTER quiet calls, records one call in PROBE_EVERY (round 14 H). The origin lives in a WeakMap keyed by its reason
    // or promise, so memory stays flat; the cost is one stack capture per recorded call.
    const observe: Observe = (promise, target, self) => {
      if (!meter.recording && ++meter.skipped % PROBE_EVERY !== 0) return promise;
      const holder: { stack?: string } = {};
      let skip = 0;
      if (captureStackTrace !== undefined) {
        captureStackTrace(holder, self);
      } else {
        holder.stack = new Error().stack;
        skip = 2; // `observe` and `wrapped` sit above the caller; captureStackTrace(…, self) omits both
      }
      const origin: AsyncOrigin = { api, target, holder, skip };
      const then = thenOf(promise);
      if (then !== undefined) {
        try {
          const derived = then.call(promise, fulfilled, (reason: unknown) => {
            // Only a reason with no stack of its own is worth remembering, and the FIRST origin wins.
            try {
              if (isObjectLike(reason) && !reasonHasFrames(reason)) {
                meter.sticky = true; // it fails stackless: recorded for good
                meter.recording = true;
                if (!byReason.has(reason)) byReason.set(reason, origin);
              } else {
                quietly();
              }
            } catch {
              // remembering is best-effort: the caller must still see the platform's own reason
            }
            throw reason;
          });
          if (isThenable(derived)) {
            return derived;
          }
        } catch {
          // fall through: no usable then on this promise
        }
      }
      byPromise.set(promise, origin);
      return promise;
    };

    const wrapper = createWrapper(original as (...args: unknown[]) => unknown, state, observe);
    ObjectDefineProperty(wrapper, 'name', {
      value: (original as { name: string }).name,
      configurable: true,
    });
    ObjectDefineProperty(wrapper, 'length', {
      value: (original as { length: number }).length,
      configurable: true,
    });
    ObjectDefineProperty(wrapper, 'toString', {
      value: () => Function.prototype.toString.call(original),
      configurable: true,
      writable: true,
    });
    ObjectDefineProperty(wrapper, MARK, { value: true });
    try {
      ObjectDefineProperty(owner, name, { ...descriptor, value: wrapper });
    } catch {
      return undefined; // frozen or sealed prototype
    }
    if (owner[name] !== wrapper) {
      return undefined; // a setter-less or otherwise ignored define
    }
    return { key: api, owner, name, original, wrapper, state, meter };
  }

  const installRows = (wanted: (mode: AsyncOriginMode) => boolean): void => {
    for (const row of rows) {
      if (!wanted(row.mode)) {
        continue;
      }
      for (const target of rowTargets(row)) {
        try {
          const owner =
            target === 'globalThis'
              ? global
              : (global[target] as { prototype?: unknown } | undefined)?.prototype;
          if (!isObjectLike(owner)) {
            continue;
          }
          for (const method of row.methods) {
            const entry = wrap(owner as Record<string, unknown>, method, `${target}.${method}`);
            if (entry !== undefined) {
              installed.push(entry);
            }
          }
        } catch (error) {
          onError(error);
        }
      }
    }
  };

  installRows((mode) => mode === 'always' && modes.has('always'));
  if (modes.has('off')) {
    installRows((mode) => mode === 'off');
  }

  return {
    originOf(reason: unknown): AsyncOrigin | undefined {
      let current: unknown = reason;
      // Bounded, so a cyclic `cause` costs a few steps rather than a loop.
      for (let depth = 0; depth <= CAUSE_DEPTH && isObjectLike(current); depth++) {
        const found = byReason.get(current);
        if (found !== undefined) {
          return found;
        }
        current = (current as { cause?: unknown }).cause;
      }
      return undefined;
    },
    originOfPromise(promise: unknown): AsyncOrigin | undefined {
      return isObjectLike(promise) ? byPromise.get(promise) : undefined;
    },
    adoptPromise(reason: unknown, promise: unknown): void {
      if (!isObjectLike(reason) || byReason.has(reason) || !isObjectLike(promise)) {
        return;
      }
      const found = byPromise.get(promise);
      if (found !== undefined) {
        byReason.set(reason, found);
      }
    },
    arm(): void {
      if (stopped) {
        return;
      }
      // An unlocated stackless rejection: a quiet method may be its source, so every one records again (until quiet once more).
      for (const { meter } of installed) {
        meter.recording = true;
        meter.quiet = 0;
      }
      if (modes.has('armed')) {
        installRows((mode) => mode === 'armed'); // already-wrapped methods are skipped by their mark: a second call adds none
      }
    },
    probeStack,
    get installed(): readonly string[] {
      return installed.filter((entry) => entry.state.active).map((entry) => entry.key);
    },
    stop(): void {
      if (stopped) {
        return;
      }
      stopped = true;
      for (const entry of installed) {
        entry.state.active = false;
        // Leave it alone when another patcher wrapped on top of ours: restoring would drop THEIR patch. The read is inside the try: a
        // replaced accessor can throw, and one bad entry must not strand the rest.
        try {
          if (entry.owner[entry.name] === entry.wrapper) {
            ObjectDefineProperty(entry.owner, entry.name, {
              ...Object.getOwnPropertyDescriptor(entry.owner, entry.name),
              value: entry.original,
            });
          }
        } catch (error) {
          onError(error);
        }
      }
    },
  };
}
