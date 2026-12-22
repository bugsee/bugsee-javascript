// Rejection origin capture. A rejection with a NON-Error reason (`Promise.reject('Object Not Found')`, `reject('x')` in an executor) has
// no stack, so the report says what was thrown and not where. This wraps the global `Promise` constructor and its `reject` /
// `withResolvers` statics and records the CALL SITE of the rejection, keyed by the reason (identity for objects, type+text for
// primitives) so it can be found again where the rejection surfaces (`unhandledrejection`, a framework handler).
//
// Two traps shape it: (1) attaching ANY reaction to the promise marks it handled and silences `unhandledrejection`, so nothing is
// attached; (2) a Promise that someone else already replaced (zone.js, core-js, Bluebird) has a different prototype than the engine's
// own, and stacking on top of it would break their scheduling, so the hook then stays out (zone.js alone is read through its own
// record of unhandled rejections instead: `rejection-origin-zone.ts`). A wrapper must never break the app's call:
// every failure of our own degrades to the native behaviour.
//
// Runtime-portable: runtime globals are reached only through the injected `global`; no DOM or `node:*` types.

import { markSdkWrapper } from '@bugsee/core';
import {
  MathMax,
  ObjectDefineProperty,
  ObjectFreeze,
  ObjectGetPrototypeOf,
  ObjectIsFrozen,
  ReflectApply,
  ReflectConstruct,
  ReflectGet,
  ReflectGetOwnPropertyDescriptor,
} from '@bugsee/util';
import type { AsyncOrigin, AsyncOriginRecorder } from './async-origin';
import { hookZoneUncaughtRejections } from './rejection-origin-zone';

type CaptureStackTrace = (target: object, constructorOpt: (...args: never[]) => unknown) => void;
type Fn = (this: unknown, ...args: unknown[]) => unknown;

export interface RejectionOriginOptions {
  /** The realm to patch. Default `globalThis`. */
  global?: object;
  /** Does a `stack` string carry frames? Default: a regex for V8 `at ...` and Firefox/Safari `name@url:line:col` lines. */
  hasFrames?: (stack: string) => boolean;
  /** `Error.captureStackTrace` where the engine has it. `null`: not available. Default: the realm's own. */
  captureStackTrace?: CaptureStackTrace | null;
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
    if (ObjectIsFrozen(Native)) return undefined;
    const intrinsic = (
      options.intrinsicPromisePrototype ?? (() => ObjectGetPrototypeOf((async () => undefined)()))
    )();
    if (intrinsic === undefined) return undefined;
    // A Promise someone else replaced (zone.js, Bluebird, core-js) is not wrapped: stacking on it would break its scheduling. zone.js's
    // is the one exception, read through its own record of unhandled rejections instead of wrapped (`rejection-origin-zone.ts`).
    const replaced = Native.prototype !== intrinsic;

    const hasFrames = options.hasFrames ?? DEFAULT_HAS_FRAMES;
    const capture: CaptureStackTrace | null =
      options.captureStackTrace === undefined
        ? typeof global.Error?.captureStackTrace === 'function'
          ? (global.Error.captureStackTrace.bind(global.Error) as CaptureStackTrace)
          : null
        : options.captureStackTrace;
    const now = options.now ?? Date.now;
    const ringSize = MathMax(1, options.ringSize ?? 64);
    const ringTtl = options.ringTtlMs ?? 30_000;

    const byReason = new WeakMap<object, AsyncOrigin>();
    const byPromise = new WeakMap<object, AsyncOrigin>();
    const ring = new Map<string, { origin: AsyncOrigin; at: number }>();
    let active = true;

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
        // EVERY stackless rejection is recorded, with no per-minute budget: past one, the rest were located by a marker frame, so one
        // site signed two ways (two issues, and a flood-control burst of each). Measured on Node 22 (round 14): +2.4 µs (a shallow
        // stack) to +4.6 µs (40 frames) per stackless rejection in a tight loop; sustained at ~4,350/s for 20 s, 2.0% of a core
        // (shallow) and 3.3% (40 frames), against 0.8% / 0.9% with the old cap and 0.6% / 0.7% with no hook. An origin lives in a WeakMap tied to its reason or promise (a primitive's in the bounded ring), so memory stays flat, EXCEPT
        // with DevTools/CDP attached (developer mode), where each retained reason keeps its call site: about 360 B per rejection
        // (72 MB per 200,000, against 8.7 MB with the cap).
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

    const build = (installed: readonly string[], restore: () => void): AsyncOriginRecorder => ({
      originOf(reason) {
        try {
          let current: unknown = reason;
          for (let depth = 0; depth <= CAUSE_DEPTH; depth++) {
            const found = lookup(current);
            if (found !== undefined || !isObject(current)) return found;
            current = (current as { cause?: unknown }).cause;
            // Only an OBJECT cause is followed: it is found by identity. A primitive (or absent) cause is looked up by its TEXT, which
            // would hand any value whose cause is `'timeout'` / `0` / `undefined` the call site of an unrelated `reject('timeout')` /
            // `reject(0)` / `reject(undefined)` (a primitive REASON is still found at depth 0, by its own key).
            if (!isObject(current)) return undefined;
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
      installed,
      stop() {
        active = false;
        restore();
      },
    });

    if (replaced) {
      // zone.js: no wrapper; every unhandled `reject(x)` is read from zone.js's own record of it, at the moment it is made.
      const hook = hookZoneUncaughtRejections({
        global,
        Native,
        hasFrames,
        onError,
        // zone.js drains it: the rejection really is unhandled, so a framework that hands the reason (and ITS caller's frames) to the
        // report is handing over an unhandled one, and this call site leads those frames. A rejection that was handled meanwhile is never
        // drained, so a later `logException(sameText)` of an unrelated failure keeps its own frames.
        onDrained: (reason, promise) => {
          const origin = (isObject(promise) ? byPromise.get(promise) : undefined) ?? lookup(reason);
          if (origin !== undefined) origin.stackless = true;
        },
        onUnhandled: (reason, promise, holder) => {
          if (!recordable(reason)) return;
          // zone.js records EVERY link of a `.then` chain that rejects unhandled, the derived ones from its own microtask drain, and a
          // `throw` inside a `then` callback the same way: none has an application frame once zone.js's own are cut. Such a stack is no
          // call site (it would lead with zone.js and set the issue's location): nothing is recorded, and a derived promise is lent the
          // origin its reason already has. The stack is read NOW: the zone.js Error holds the promise, the zone and the task, and the
          // records live as long as the reason (a sentinel object) or the ring.
          const stack = holder.stack;
          if (typeof stack !== 'string' || !hasFrames(stack)) {
            const known = lookup(reason);
            if (known !== undefined && isObject(promise)) byPromise.set(promise, known);
            return;
          }
          const origin: AsyncOrigin = {
            api: 'Promise',
            target: undefined,
            holder,
            skip: 0,
          };
          remember(reason, origin);
          if (isObject(promise)) byPromise.set(promise, origin);
        },
      });
      if (hook === undefined) return undefined;
      return build(ObjectFreeze(['Promise (zone.js)']), () => hook.stop());
    }

    const nativeReject = Native.reject as Fn;
    const nativeWithResolvers = (Native as unknown as { withResolvers?: Fn }).withResolvers;
    const receiver = (self: unknown): unknown => (self === proxy ? Native : self);

    // Each wrapper below calls the native function from ONE place, where the native refusal of a bad argument is raised
    // (`Promise.all(undefined)`, `p.catch(Promise.reject)`): built by a factory over the function it calls, so the probe at the end
    // runs the very same code over a thrower and registers that place as the SDK's own.
    const makeReject = (impl: Fn): Fn =>
      function rejectWithOrigin(this: unknown, reason: unknown): unknown {
        const origin = record('Promise.reject', reason, rejectWithOrigin);
        const promise = ReflectApply(impl, receiver(this), [reason]);
        if (origin !== undefined && isObject(promise)) byPromise.set(promise, origin);
        return promise;
      };
    const reject = makeReject(nativeReject);

    ObjectDefineProperty(reject, 'name', { value: 'reject', configurable: true });
    ObjectDefineProperty(reject, 'length', { value: 1, configurable: true });

    const makeRejectResolver = (impl: (reason: unknown) => void, promise: unknown) =>
      function rejectResolver(reason: unknown): void {
        const origin = record('Promise.withResolvers', reason, rejectResolver);
        if (origin !== undefined && isObject(promise)) byPromise.set(promise, origin);
        impl(reason);
      };
    const makeWithResolvers = (impl: Fn): Fn =>
      function withResolversWithOrigin(this: unknown): unknown {
        const resolvers = ReflectApply(impl, receiver(this), []) as {
          promise: unknown;
          reject: (reason: unknown) => void;
        };
        resolvers.reject = makeRejectResolver(resolvers.reject, resolvers.promise);
        return resolvers;
      };
    const withResolvers: Fn | undefined =
      typeof nativeWithResolvers === 'function'
        ? makeWithResolvers(nativeWithResolvers)
        : undefined;

    const makeForwarder = (value: Fn): Fn =>
      function (this: unknown, ...args: unknown[]): unknown {
        return ReflectApply(value, receiver(this), args);
      };
    const wrapped = new Map<PropertyKey, unknown>();
    const forward = (key: PropertyKey, value: Fn): Fn => {
      let f = wrapped.get(key) as Fn | undefined;
      if (f === undefined || (f as unknown as { target: Fn }).target !== value) {
        f = makeForwarder(value);
        ObjectDefineProperty(f, 'target', { value, enumerable: false });
        // Look like the native static: `all.name === 'all'`, same arity.
        ObjectDefineProperty(f, 'name', { value: String(key), configurable: true });
        ObjectDefineProperty(f, 'length', { value: value.length, configurable: true });
        wrapped.set(key, f);
      }
      return f;
    };

    const proxy: PromiseConstructor = new Proxy(Native, {
      construct(target, args, newTarget) {
        const executor = args[0];
        // Not a function: the native constructor refuses it. The ENGINE constructs subclass promises itself (`then` on a subclass,
        // `Subclass.reject/withResolvers`) with a native executor of its own: its `reject` is the engine's, not the application's, so it
        // is not instrumented (and would record a frameless call site). Neither is wrapped.
        const instrument =
          typeof executor === 'function' && (newTarget === proxy || !isNativeFunction(executor));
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
        // ONE construction site for every executor, so the probe below (which goes through it) registers it: the native constructor's
        // refusal of a non-function executor is raised right here too, and must not be the application's frame either.
        promise = ReflectConstruct(
          target,
          instrument ? [instrumented, ...args.slice(1)] : args,
          newTarget,
        ) as object;
        if (recorded !== undefined) byPromise.set(promise, recorded);
        return promise;
      },
      get(target, key, recv) {
        if (key === OURS) return true;
        const value = ReflectGet(target, key, recv);
        // A proxy may not report a different value for a read-only, non-configurable own property (SES freezes the built-ins): answer truthfully.
        const own = ReflectGetOwnPropertyDescriptor(target, key);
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
    // Its construct trap and executor wrapper sit on the stack of whatever an application does inside `new Promise(...)`: registered
    // as the SDK's own (core's one wrapper-probe API), so a crash frame there is never the user's, even bundled with the application.
    markSdkWrapper((thrower) => {
      // The probe's promise rejects (the thrower throws in its executor): handled here, so it never reaches `unhandledrejection`.
      ReflectApply(Native.prototype.then, new proxy(thrower as never), [
        undefined,
        () => undefined,
      ]);
    });
    // The statics' wrappers, each over a thrower. The reason is an Error of this realm, which `record` turns away before the capture
    // budget or the reason ring is touched: the probe leaves no trace.
    const probeReason = new Error('bugsee wrapper probe');
    markSdkWrapper((thrower) =>
      ReflectApply(makeReject(thrower as unknown as Fn), Native, [probeReason]),
    );
    markSdkWrapper((thrower) =>
      makeRejectResolver(thrower as unknown as Fn, undefined)(probeReason),
    );
    markSdkWrapper((thrower) =>
      ReflectApply(makeWithResolvers(thrower as unknown as Fn), Native, []),
    );
    markSdkWrapper((thrower) => ReflectApply(makeForwarder(thrower as unknown as Fn), Native, []));

    return build(
      ObjectFreeze([
        'Promise',
        'Promise.reject',
        ...(withResolvers !== undefined ? ['Promise.withResolvers'] : []),
      ]),
      () => {
        if (global.Promise === proxy) global.Promise = Native;
      },
    );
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
