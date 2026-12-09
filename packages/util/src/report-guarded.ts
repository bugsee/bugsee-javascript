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
 * point calls it first, so no part of the SDK is ever handed the application's raw callback.
 * @internal
 */
export function withGuardedOnError<O extends { onError?: ((error: never) => unknown) | undefined }>(
  options: O,
): O {
  const onError = options.onError as ((error: unknown) => unknown) | undefined;
  const guarded = guardedSink(onError);
  if (guarded === onError) return options;
  // The copy keeps the original's prototype: a page-reachable launch hands a null-prototype bag so nothing planted on
  // `Object.prototype` is inherited into the launch, and a spread into `{}` would restore exactly that inheritance.
  const copy = Object.assign(Object.create(Object.getPrototypeOf(options)) as O, options);
  copy.onError = guarded as O['onError'];
  return copy;
}
