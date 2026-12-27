import {
  ObjectCreate,
  ObjectDefineProperty,
  ObjectGetPrototypeOf,
  ObjectPrototypePropertyIsEnumerable,
  ReflectApply,
  ReflectOwnKeys,
} from './intrinsics';

// `Object.prototype.propertyIsEnumerable` is page-patchable, and `.call` on it goes through the page-patchable `Function.prototype.call`: the options bag
// carries the capture and control nonces, so it is tested through the method pinned at load, applied by `ReflectApply` (#859).
/**
 * Hand an error to the host's `onError` sink without ever letting the sink hurt the caller. The sink is the application's callback,
 * and the SDK calls it from the application's own paths (launch, a report, a timer, an IPC listener): a sink that throws is swallowed;
 * one that returns a rejected promise, or any thenable that rejects, has the rejection absorbed (an unhandled rejection would crash a
 * Node process under `--unhandled-rejections=strict`). The diagnostic is advice: losing it is better than breaking the host.
 */
export function reportGuarded<E = unknown>(
  onError: ((error: E) => unknown) | undefined,
  error: E,
): void {
  try {
    const result = onError?.(error);
    if (
      (typeof result === 'object' || typeof result === 'function') &&
      result !== null &&
      typeof (result as { then?: unknown }).then === 'function'
    ) {
      // `Promise.resolve` adopts any thenable (a throwing `then` becomes a rejection), and the rejection is absorbed.
      Promise.resolve(result).catch(() => undefined);
    }
  } catch {
    /* the host's own sink threw, or its result could not be read: nothing left to tell */
  }
}

const GUARDED = new WeakSet<object>();

/**
 * `onError` made safe to call from anywhere ({@link reportGuarded} on every call); `undefined` stays `undefined`, so a caller that
 * checks whether a sink was given still can. A platform wraps the application's sink ONCE at launch, and every part of the SDK it is
 * handed to then calls a guarded one. Wrapping a guarded sink again returns it.
 * @internal
 */
export function guardedSink<E = unknown>(
  onError: ((error: E) => unknown) | undefined,
): ((error: E) => void) | undefined {
  if (onError === undefined || GUARDED.has(onError))
    return onError as ((error: E) => void) | undefined;
  const sink = (error: E): void => reportGuarded(onError, error);
  GUARDED.add(sink);
  return sink;
}

/**
 * `options` with its `onError` guarded ({@link guardedSink}): a copy when there is one to guard, else `options` itself. A launch entry
 * point calls it first, so no part of the SDK is ever handed the application's raw callback. A platform that wraps its sink further passes
 * its own `guard`, which must return a {@link guardedSink} (or `undefined` for none).
 * @internal
 */
export function withGuardedOnError<O extends { onError?: ((error: never) => unknown) | undefined }>(
  options: O,
  guard: (
    onError: ((error: unknown) => unknown) | undefined,
  ) => ((error: unknown) => void) | undefined = guardedSink,
): O {
  const onError = options.onError as ((error: unknown) => unknown) | undefined;
  const guarded = guard(onError);
  if (guarded === onError) return options;
  // The copy keeps the original's prototype: a page-reachable launch hands a null-prototype bag so nothing planted on
  // `Object.prototype` is inherited into the launch, and a spread into `{}` would restore exactly that inheritance.
  // Its fields are DEFINED, as a spread defines them (review on #344): set, an accessor planted on Object.prototype threw (a getter-only
  // `onError`) or swallowed an own value (a setter for another key) of an ordinary options object.
  const copy = ObjectCreate(ObjectGetPrototypeOf(options)) as O;
  // A counted loop: `for...of` runs the page-owned array iterator, and a patched `next` that skips a key silently drops an option (the `transport` that
  // declares the native sink, the `controlNonce`) from the copy (#859).
  const keys = ReflectOwnKeys(options);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i] as PropertyKey;
    if (ReflectApply(ObjectPrototypePropertyIsEnumerable, options, [key]) as boolean) {
      define(copy, key, (options as Record<PropertyKey, unknown>)[key]);
    }
  }
  define(copy, 'onError', guarded);
  return copy;
}

/** `target[key] = value` as an own data property (what a spread or an object literal creates), never through a setter. */
function define(target: object, key: PropertyKey, value: unknown): void {
  // A null-prototype descriptor: defineProperty asks it for `get`/`set`, which on an ordinary literal walks `Object.prototype` (a page getter there
  // would run with `this` = the descriptor, whose `value` can be a nonce) (#859).
  const descriptor = ObjectCreate(null) as PropertyDescriptor;
  descriptor.value = value;
  descriptor.writable = true;
  descriptor.enumerable = true;
  descriptor.configurable = true;
  ObjectDefineProperty(target, key, descriptor);
}
