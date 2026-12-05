// Rejection origin capture. A rejection with a NON-Error reason (`Promise.reject('Object Not Found')`, `reject('x')` in an executor) has
// no stack, so the report says what was thrown and not where. This wraps the global `Promise` constructor and its `reject` /
// `withResolvers` statics and records the CALL SITE of the rejection, keyed by the reason (identity for objects, type+text for
// primitives) so it can be found again where the rejection surfaces (`unhandledrejection`, a framework handler).
//
// Two traps shape it: (1) attaching ANY reaction to the promise marks it handled and silences `unhandledrejection`, so nothing is
// attached; (2) a Promise that someone else already replaced (zone.js, core-js, Bluebird) has a different prototype than the engine's
// own, and stacking on top of it would break their scheduling, so the hook then stays out. A wrapper must never break the app's call:
// every failure of our own degrades to the native behaviour.
//
// Runtime-portable: runtime globals are reached only through the injected `global`; no DOM or `node:*` types.
import type { AsyncOrigin, AsyncOriginRecorder } from './async-origin';

type CaptureStackTrace = (target: object, constructorOpt: (...args: never[]) => unknown) => void;
type Fn = (this: unknown, ...args: unknown[]) => unknown;

export interface RejectionOriginOptions {
  /** The realm to patch. Default `globalThis`. */
  global?: object;
  /** Does a `stack` string carry frames? Default: a regex for V8 `at ...` and Firefox/Safari `name@url:line:col` lines. */
  hasFrames?: (stack: string) => boolean;
  /** `Error.captureStackTrace` where the engine has it. `null`: not available. Default: the realm's own. */
  captureStackTrace?: CaptureStackTrace | null;
  /** Cap on captured call sites per minute; the rejection passes through untouched beyond it. Default 200. */
  maxCapturesPerMinute?: number;
  /** How many primitive reasons are remembered. Default 64. */
  ringSize?: number;
  /** How long a primitive reason is remembered. Default 30 000 ms. */
  ringTtlMs?: number;
  now?: () => number;
  /** Where the engine-intrinsic promise prototype comes from. Default: the prototype of an async function's result. A test seam. */
  intrinsicPromisePrototype?: () => unknown;
  onError?: (error: unknown) => void;
}

const DEFAULT_HAS_FRAMES = (stack: string): boolean => /^\s*at\s|@\S+:\d+:\d+/m.test(stack);
const KEY_LIMIT = 256;
const CAUSE_DEPTH = 3;
const FORWARDED = new Set(['all', 'allSettled', 'any', 'race', 'resolve', 'try']);
// Marks OUR proxy. On the proxy itself (not a module-level set) so a second copy of this module in the same realm sees it too.
const OURS = Symbol.for('bugsee.rejectionOrigins');

// `Function.prototype.toString` does not throw for a function (a Proxy of one answers `[native code]`).
const isNativeFunction = (f: unknown): boolean =>
  /\[native code\]\s*\}\s*$/.test(Function.prototype.toString.call(f));

const isObject = (v: unknown): v is object =>
  (typeof v === 'object' && v !== null) || typeof v === 'function';

export function installRejectionOrigins(
  options: RejectionOriginOptions = {},
): AsyncOriginRecorder | undefined {
  const global = (options.global ?? globalThis) as {
    Promise?: PromiseConstructor;
    Error?: { captureStackTrace?: (...args: never[]) => void };
  };
  const onError = options.onError ?? (() => undefined);
  try {
    const Native = global.Promise;
    if (
      typeof Native !== 'function' ||
      (Native as unknown as Record<symbol, unknown>)[OURS] === true
    ) {
      return undefined;
    }
    // A frozen Promise (SES / lockdown) cannot be wrapped faithfully: a proxy may not report a different value for a read-only property.
    if (Object.isFrozen(Native)) return undefined;
    const intrinsic = (
      options.intrinsicPromisePrototype ?? (() => Object.getPrototypeOf((async () => undefined)()))
    )();
    if (intrinsic === undefined || Native.prototype !== intrinsic) return undefined;

    const hasFrames = options.hasFrames ?? DEFAULT_HAS_FRAMES;
    const capture: CaptureStackTrace | null =
      options.captureStackTrace === undefined
        ? typeof global.Error?.captureStackTrace === 'function'
          ? (global.Error.captureStackTrace.bind(global.Error) as CaptureStackTrace)
          : null
        : options.captureStackTrace;
    const now = options.now ?? Date.now;
    const maxPerMinute = options.maxCapturesPerMinute ?? 200;
    const ringSize = Math.max(1, options.ringSize ?? 64);
    const ringTtl = options.ringTtlMs ?? 30_000;

    const byReason = new WeakMap<object, AsyncOrigin>();
    const byPromise = new WeakMap<object, AsyncOrigin>();
    const ring = new Map<string, { origin: AsyncOrigin; at: number }>();
    let active = true;
    let windowStart = now();
    let used = 0;

    const keyOf = (reason: unknown): string =>
      `${typeof reason}:${String(reason).slice(0, KEY_LIMIT)}`;

    const remember = (reason: unknown, origin: AsyncOrigin): void => {
      if (isObject(reason)) {
        if (!byReason.has(reason)) byReason.set(reason, origin); // the first call site of an object wins
        return;
      }
      const key = keyOf(reason);
      ring.delete(key); // the newest call site of a repeated primitive wins
      ring.set(key, { origin, at: now() });
      while (ring.size > ringSize) {
        ring.delete(ring.keys().next().value as string); // size > ringSize ≥ 1, so there is an oldest
      }
    };

    const NativeError = global.Error as (new (...args: never[]) => unknown) | undefined;
    const recordable = (reason: unknown): boolean => {
      if (!isObject(reason)) return true;
      try {
        // An Error of this realm is taken to carry its own frames WITHOUT reading `.stack`: V8 formats the stack lazily, so reading it on
        // every rejected Error is a real cost (control-flow Errors: timeouts, aborts). One whose stack was stripped is not located by us.
        if (typeof NativeError === 'function' && reason instanceof NativeError) return false;
        const stack = (reason as { stack?: unknown }).stack;
        return !(typeof stack === 'string' && hasFrames(stack));
      } catch {
        return true; // an unreadable stack is no stack
      }
    };

    // The frames of this function and of the wrapper are the SDK's own: `skip` says how many to drop when the engine could not.
    const record = (
      api: string,
      reason: unknown,
      boundary: (...args: never[]) => unknown,
    ): AsyncOrigin | undefined => {
      if (!active) return undefined;
      try {
        if (!recordable(reason)) return undefined;
        const t = now();
        if (t - windowStart >= 60_000) {
          windowStart = t;
          used = 0;
        }
        if (used >= maxPerMinute) return undefined;
        used++;
        const holder: { stack?: string } = {};
        let skip = 0;
        if (capture !== null) capture(holder, boundary);
        else {
          holder.stack = new Error().stack;
          skip = 2;
        }
        const origin: AsyncOrigin = { api, target: undefined, holder, skip };
        remember(reason, origin);
        return origin;
      } catch (error) {
        onError(error);
        return undefined;
      }
    };

    const nativeReject = Native.reject as Fn;
    const nativeWithResolvers = (Native as unknown as { withResolvers?: Fn }).withResolvers;
    const receiver = (self: unknown): unknown => (self === proxy ? Native : self);

    const reject: Fn = function rejectWithOrigin(this: unknown, reason: unknown): unknown {
      const origin = record('Promise.reject', reason, rejectWithOrigin);
      const promise = Reflect.apply(nativeReject, receiver(this), [reason]);
      if (origin !== undefined && isObject(promise)) byPromise.set(promise, origin);
      return promise;
    };

    Object.defineProperty(reject, 'name', { value: 'reject', configurable: true });
    Object.defineProperty(reject, 'length', { value: 1, configurable: true });

    const withResolvers: Fn | undefined =
      typeof nativeWithResolvers === 'function'
        ? function withResolversWithOrigin(this: unknown): unknown {
            const resolvers = Reflect.apply(nativeWithResolvers, receiver(this), []) as {
              promise: unknown;
              reject: (reason: unknown) => void;
            };
            const nativeRejectFn = resolvers.reject;
            resolvers.reject = function rejectResolver(reason: unknown): void {
              const origin = record('Promise.withResolvers', reason, rejectResolver);
              if (origin !== undefined && isObject(resolvers.promise))
                byPromise.set(resolvers.promise, origin);
              nativeRejectFn(reason);
            };
            return resolvers;
          }
        : undefined;

    const wrapped = new Map<PropertyKey, unknown>();
    const forward = (key: PropertyKey, value: Fn): Fn => {
      let f = wrapped.get(key) as Fn | undefined;
      if (f === undefined || (f as unknown as { target: Fn }).target !== value) {
        f = function (this: unknown, ...args: unknown[]): unknown {
          return Reflect.apply(value, receiver(this), args);
        };
        Object.defineProperty(f, 'target', { value, enumerable: false });
        // Look like the native static: `all.name === 'all'`, same arity.
        Object.defineProperty(f, 'name', { value: String(key), configurable: true });
        Object.defineProperty(f, 'length', { value: value.length, configurable: true });
        wrapped.set(key, f);
      }
      return f;
    };

    const proxy: PromiseConstructor = new Proxy(Native, {
      construct(target, args, newTarget) {
        const executor = args[0];
        if (typeof executor !== 'function') return Reflect.construct(target, args, newTarget);
        // The ENGINE constructs subclass promises itself (`then` on a subclass, `Subclass.reject/withResolvers`) with a native executor of its
        // own: its `reject` is the engine's, not the application's, so it is not instrumented (and would record a frameless call site).
        if (newTarget !== proxy && isNativeFunction(executor)) {
          return Reflect.construct(target, args, newTarget);
        }
        let recorded: AsyncOrigin | undefined;
        let promise: object | undefined;
        const instrumented = (
          resolve: (v: unknown) => void,
          rejectNative: (r: unknown) => void,
        ): unknown =>
          (executor as Fn).call(undefined, resolve, function rejectExecutor(reason: unknown): void {
            const origin = record('Promise', reason, rejectExecutor);
            if (origin !== undefined) {
              recorded = origin;
              if (promise !== undefined) byPromise.set(promise, origin);
            }
            rejectNative(reason);
          });
        promise = Reflect.construct(target, [instrumented, ...args.slice(1)], newTarget) as object;
        if (recorded !== undefined) byPromise.set(promise, recorded);
        return promise;
      },
      get(target, key, recv) {
        if (key === OURS) return true;
        const value = Reflect.get(target, key, recv);
        // A proxy may not report a different value for a read-only, non-configurable own property (SES freezes the built-ins): answer truthfully.
        const own = Reflect.getOwnPropertyDescriptor(target, key);
        if (own !== undefined && own.configurable === false && own.writable === false) return value;
        // …and one the app has replaced (or spied on) since install is theirs, not ours.
        if (key === 'reject') return value === nativeReject ? reject : value;
        if (key === 'withResolvers' && withResolvers !== undefined) {
          return value === nativeWithResolvers ? withResolvers : value;
        }
        if (typeof key === 'string' && FORWARDED.has(key) && typeof value === 'function') {
          return forward(key, value as Fn);
        }
        return value;
      },
    });

    global.Promise = proxy;
    if (global.Promise !== proxy) return undefined;

    const lookup = (reason: unknown): AsyncOrigin | undefined => {
      if (isObject(reason)) return byReason.get(reason);
      const hit = ring.get(keyOf(reason));
      if (hit === undefined) return undefined;
      if (now() - hit.at > ringTtl) {
        ring.delete(keyOf(reason));
        return undefined;
      }
      return hit.origin;
    };

    return {
      originOf(reason) {
        try {
          let current: unknown = reason;
          for (let depth = 0; depth <= CAUSE_DEPTH; depth++) {
            const found = lookup(current);
            if (found !== undefined || !isObject(current)) return found;
            current = (current as { cause?: unknown }).cause;
          }
        } catch {
          // a hostile or revoked reason: no origin
        }
        return undefined;
      },
      originOfPromise(promise) {
        return isObject(promise) ? byPromise.get(promise) : undefined;
      },
      adoptPromise(reason, promise) {
        try {
          if (!isObject(promise)) return;
          const origin = byPromise.get(promise);
          if (isObject(reason)) {
            // an object reason keeps its first origin
            if (origin !== undefined && lookup(reason) === undefined) remember(reason, origin);
          } else if (origin !== undefined) {
            remember(reason, origin); // text: the event's own promise is the truth, over whatever the same text recorded before
          }
          // else: the event's promise is not one we recorded (an async function's own promise, a `.then()` derivative): the text ring entry stays
          // as the fallback. A native rejection with identical text could borrow it, which is far rarer than losing every wrapped rejection.
        } catch {
          // ignore
        }
      },
      arm() {},
      probeStack: undefined,
      installed: Object.freeze([
        'Promise',
        'Promise.reject',
        ...(withResolvers !== undefined ? ['Promise.withResolvers'] : []),
      ]),
      stop() {
        active = false;
        if (global.Promise === proxy) global.Promise = Native;
      },
    };
  } catch (error) {
    onError(error);
    return undefined;
  }
}

/**
 * One recorder out of several (the platform-API one and the rejection one) so the report side asks a single question. Asks in
 * order, first answer wins; a recorder that throws is skipped, never fatal. A single recorder is returned as it is.
 */
export function mergeOriginRecorders(
  recorders: readonly (AsyncOriginRecorder | undefined)[],
): AsyncOriginRecorder | undefined {
  const all = recorders.filter((r): r is AsyncOriginRecorder => r !== undefined);
  if (all.length <= 1) return all[0];
  const each = (fn: (r: AsyncOriginRecorder) => void): void => {
    for (const r of all) {
      try {
        fn(r);
      } catch {
        // one recorder failing must not stop the others
      }
    }
  };
  const first = <T>(ask: (r: AsyncOriginRecorder) => T | undefined): T | undefined => {
    for (const r of all) {
      try {
        const answer = ask(r);
        if (answer !== undefined) return answer;
      } catch {
        // skipped
      }
    }
    return undefined;
  };
  return {
    originOf: (reason) => first((r) => r.originOf(reason)),
    originOfPromise: (promise) => first((r) => r.originOfPromise(promise)),
    adoptPromise: (reason, promise) => each((r) => r.adoptPromise(reason, promise)),
    arm: () => each((r) => r.arm()),
    get probeStack() {
      return first((r) => r.probeStack);
    },
    installed: all.flatMap((r) => r.installed),
    stop: () => each((r) => r.stop()),
  };
}
