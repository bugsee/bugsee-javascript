// The clean-install suite asserts that the started app's `onError` stayed EMPTY (absent optional peers must be silent).
// That assertion must not turn a SLOW DISK into a failure: under a loaded gate a `statfs` of the data dir can overrun its
// 5 s deadline, and the SDK's disk-pressure probe then tells `onError` ONCE (non-fatal by design: a diagnostic, never a
// failure; Android logs failed storage reads but has no slow-read detection to compare) and skips that sample. It is a diagnostic about the machine, not about the app under
// test, so exactly this one message is tolerated; every other `onError` entry still fails the test.
//
// The text is pinned against the real tracker by `statfs-diagnostic.test.ts` in @bugsee/instrumentation-tests.
export const SLOW_STATFS_DIAGNOSTIC =
  'bugsee: statfs did not answer in time; no further read starts until it does';

/** The `onError` reports that are NOT the tolerated slow-disk diagnostic (an `Error:`-prefixed `String(e)` is accepted). */
export function unexpectedErrors(errors: readonly string[]): string[] {
  return errors.filter(
    (e) => e !== SLOW_STATFS_DIAGNOSTIC && e !== `Error: ${SLOW_STATFS_DIAGNOSTIC}`,
  );
}
