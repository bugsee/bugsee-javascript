import { describe, expect, it, vi } from 'vitest';
import {
  SLOW_STATFS_DIAGNOSTIC,
  unexpectedErrors,
} from '../../nextjs-e2e/test/support/tolerated-diagnostics';
import { StorageTracker } from '../../trackers/src/node/storage-tracker';

// Issue #384: a slow `statfs` under load made the nextjs clean-install e2e fail on its "onError stays empty" assertion.
// The SDK side is already quiet (one non-fatal onError per hang, sample skipped); the harness tolerates exactly that text.
describe('nextjs-e2e tolerated slow-statfs diagnostic', () => {
  it('is exactly what the real tracker reports for a never-answering statfs, once, without throwing', () => {
    let now = 0;
    const tick: Array<() => void> = [];
    const onError = vi.fn();
    const tracker = new StorageTracker(
      {
        dataDir: '/data',
        statfs: () => new Promise(() => {}),
        scheduler: {
          setInterval: (cb) => {
            tick.push(cb);
            return 1;
          },
          clearInterval: () => {},
        },
        now: () => now,
        statfsTimeoutMs: 5000,
      },
      onError,
    );
    tracker.on('disk', () => {});
    for (now = 5000; now <= 30_000; now += 1000) tick[0]?.();
    expect(onError).toHaveBeenCalledTimes(1);
    const reported = `${onError.mock.calls[0]?.[0] as Error}`;
    expect(unexpectedErrors([reported])).toEqual([]);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(SLOW_STATFS_DIAGNOSTIC);
    expect(tracker.current()).toBeUndefined(); // the sample is skipped, no reading invented
  });

  it('tolerates ONLY that diagnostic: anything else still fails the assertion', () => {
    const other = 'Error: bugsee: could not read the disk';
    expect(
      unexpectedErrors([other, SLOW_STATFS_DIAGNOSTIC, `Error: ${SLOW_STATFS_DIAGNOSTIC}`]),
    ).toEqual([other]);
    expect(unexpectedErrors([`${SLOW_STATFS_DIAGNOSTIC} (extra)`])).toHaveLength(1);
    expect(unexpectedErrors([])).toEqual([]);
  });
});
