import { ReflectApply } from './intrinsics';

/**
 * Run an APP-supplied recovery path (a framework error hook the app handed us to wrap) and file the report AFTER it settles, with its
 * verdict: `file(true)` when it returned (sync) or resolved, `file(false)` when it threw or rejected (the error escaped the app). The
 * value (or the throw/rejection) is forwarded to the framework unchanged, so the wrapper stays transparent. `file` is called exactly once, and a throw from it is swallowed.
 *
 * `then` is read ONCE and called through that reference: a hostile getter or a throwing `then` proves no recovery. A path that never
 * settles files nothing (that request gets no response either). The caller must capture the call-site stack BEFORE calling this: a
 * report filed after an async handler settles would see only microtask frames.
 * @internal shared by the adapters; not part of the public API.
 */
export function settleThenReport<T>(run: () => T, fileReport: (recovered: boolean) => void): T {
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
  if (typeof thenFn !== 'function') {
    file(true);
    return result;
  }
  try {
    return ReflectApply(thenFn, result, [
      (value: unknown) => {
        file(true);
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
