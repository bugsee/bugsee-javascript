import { ReflectApply } from './intrinsics';

export interface SettleThenReportOptions {
  /** Whether a returned (sync) or resolved value is a recovery. Default: any value. A throw or rejection never recovers; a throwing predicate is `false`. */
  isRecovered?: (value: unknown) => boolean;
  /** Only a native `Promise` is awaited. Any other thenable is treated as a plain value: its `then` is never called. Default `false`. */
  nativeOnly?: boolean;
}

/**
 * Run an APP-supplied recovery path (a framework error hook the app handed us to wrap) and file the report AFTER it settles, with its
 * verdict: `file(true)` when it returned (sync) or resolved (and `isRecovered`, when given, accepts the value), `file(false)` when it threw or rejected (the error escaped the app). The
 * value (or the throw/rejection) is forwarded to the framework unchanged, so the wrapper stays transparent. `file` is called exactly once, and a throw from it is swallowed.
 *
 * `then` is read ONCE and called through that reference: a hostile getter or a throwing `then` proves no recovery. A path that never
 * settles files nothing (that request gets no response either). The caller must capture the call-site stack BEFORE calling this: a
 * report filed after an async handler settles would see only microtask frames.
 * @internal shared by the adapters; not part of the public API.
 */
export function settleThenReport<T>(
  run: () => T,
  fileReport: (recovered: boolean) => void,
  options: SettleThenReportOptions = {},
): T {
  const { isRecovered, nativeOnly } = options;
  // A throwing predicate proves no recovery.
  const verdict = (value: unknown): boolean => {
    if (isRecovered === undefined) return true;
    try {
      return isRecovered(value);
    } catch {
      return false;
    }
  };
  // A throwing `file` must never replace the app's own value or error.
  let filed = false; // one report per run, even for a thenable that calls a callback AND throws
  const file = (recovered: boolean): void => {
    if (filed) return;
    filed = true;
    try {
      fileReport(recovered);
    } catch {
      // reporting never disrupts the app's recovery path
    }
  };
  let result: T;
  try {
    result = run();
  } catch (thrown) {
    file(false);
    throw thrown;
  }
  let thenFn: unknown;
  try {
    thenFn = (result as { then?: unknown } | null | undefined)?.then;
  } catch {
    file(false);
    return result;
  }
  if (typeof thenFn !== 'function' || (nativeOnly === true && !(result instanceof Promise))) {
    // With `nativeOnly` a custom thenable's `then` is never called: it is the application's object and the host only awaits native promises.
    file(verdict(result));
    return result;
  }
  if (nativeOnly === true) {
    // A native promise always chains, so the app's own value or rejection flows through untouched: no internal promise, no extra
    // microtask hops, and the value is never read again.
    try {
      return ReflectApply(thenFn, result, [
        (value: unknown) => {
          file(verdict(value));
          return value;
        },
        (thrown: unknown) => {
          file(false);
          throw thrown;
        },
      ]) as T;
    } catch {
      file(false);
      return result;
    }
  }
  // A thenable that does not chain (its `then` returns nothing) must still hand the framework the app's value or rejection, so the
  // callbacks also settle this native promise, returned in place of such a `then` result.
  let settleOk: (value: unknown) => void = noop;
  let settleNo: (thrown: unknown) => void = noop;
  const settled = new Promise<unknown>((resolve, reject) => {
    settleOk = resolve;
    settleNo = reject;
  });
  try {
    const chained: unknown = ReflectApply(thenFn, result, [
      (value: unknown) => {
        file(verdict(value));
        settleOk(value);
        return value;
      },
      (thrown: unknown) => {
        file(false);
        settleNo(thrown);
        // Hand the rejection on as a rejected promise rather than throwing: a chaining `then` (a native promise) still rejects with it,
        // while a non-chaining thenable has no chain to catch a throw and would leak it into its own scheduler.
        return settled;
      },
    ]);
    const chains =
      chained !== null && (typeof chained === 'object' || typeof chained === 'function');
    if (!chains) return settled as T;
    settled.then(noop, noop); // the chaining `then` result is returned instead: `settled` is internal, never an unhandled rejection
    return chained as T;
  } catch {
    file(false);
    settled.then(noop, noop); // `then` rejected `settled` and then threw: `result` is returned, so `settled` stays internal
    return result;
  }
}

function noop(): void {}
