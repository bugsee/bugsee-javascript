import { describe, expect, it, vi } from 'vitest';
import { settleThenReport } from './settle-then-report';

describe('settleThenReport', () => {
  it('a sync return: files recovered=true AFTER the run, returns the value untouched', () => {
    const order: string[] = [];
    const file = vi.fn((r: boolean) => order.push(`file:${r}`));
    const out = settleThenReport(() => {
      order.push('run');
      return { message: 'oops' };
    }, file);
    expect(out).toEqual({ message: 'oops' });
    expect(order).toEqual(['run', 'file:true']);
  });

  it('a sync throw: files recovered=false and rethrows the SAME error', () => {
    const boom = new Error('boom');
    const file = vi.fn();
    expect(() =>
      settleThenReport(() => {
        throw boom;
      }, file),
    ).toThrow(boom);
    expect(file.mock.calls).toEqual([[false]]);
  });

  it('a resolving promise: files nothing until it settles, then recovered=true; value forwarded', async () => {
    const file = vi.fn();
    const out = settleThenReport(() => Promise.resolve(7), file) as Promise<number>;
    expect(file).not.toHaveBeenCalled();
    await expect(out).resolves.toBe(7);
    expect(file.mock.calls).toEqual([[true]]);
  });

  it('a rejecting promise: files recovered=false and the rejection propagates unchanged', async () => {
    const boom = new Error('later');
    const file = vi.fn();
    const out = settleThenReport(() => Promise.reject(boom), file) as Promise<unknown>;
    await expect(out).rejects.toBe(boom);
    expect(file.mock.calls).toEqual([[false]]);
  });

  it('a hostile `then` getter proves no recovery: files false, returns the result', () => {
    const hostile = {
      // biome-ignore lint/suspicious/noThenProperty: a hostile thenable is the point of this case
      get then(): never {
        throw new Error('getter');
      },
    };
    const file = vi.fn();
    expect(settleThenReport(() => hostile, file)).toBe(hostile);
    expect(file.mock.calls).toEqual([[false]]);
  });

  it('a throwing `then` proves no recovery: files false, returns the result', () => {
    const thenable = {
      // biome-ignore lint/suspicious/noThenProperty: a hostile thenable is the point of this case
      then(): never {
        throw new Error('then');
      },
    };
    const file = vi.fn();
    expect(settleThenReport(() => thenable, file)).toBe(thenable);
    expect(file.mock.calls).toEqual([[false]]);
  });

  it('reads `then` exactly once', () => {
    let reads = 0;
    const thenable = {
      // biome-ignore lint/suspicious/noThenProperty: a hostile thenable is the point of this case
      get then() {
        reads++;
        return (ok: (v: number) => void) => ok(1);
      },
    };
    settleThenReport(() => thenable, vi.fn());
    expect(reads).toBe(1);
  });

  it('null and undefined results are a normal return (recovered)', () => {
    const file = vi.fn();
    expect(settleThenReport(() => undefined, file)).toBeUndefined();
    expect(settleThenReport(() => null, file)).toBeNull();
    expect(file.mock.calls).toEqual([[true], [true]]);
  });

  it('a non-function `then` is a plain value (recovered), never called', () => {
    const file = vi.fn();
    // biome-ignore lint/suspicious/noThenProperty: a non-function `then` is the point of this case
    const value = { then: 1 };
    expect(settleThenReport(() => value, file)).toBe(value);
    expect(file.mock.calls).toEqual([[true]]);
  });

  it('a throwing `file` never replaces the value, the throw or the rejection', async () => {
    const file = vi.fn(() => {
      throw new Error('file failed');
    });
    expect(settleThenReport(() => 5, file)).toBe(5);
    const boom = new Error('app');
    expect(() =>
      settleThenReport(() => {
        throw boom;
      }, file),
    ).toThrow(boom);
    await expect(settleThenReport(() => Promise.resolve(1), file)).resolves.toBe(1);
    await expect(settleThenReport(() => Promise.reject(boom), file)).rejects.toBe(boom);
    expect(file).toHaveBeenCalledTimes(4);
  });

  it('files exactly once, with the FIRST verdict, for a thenable that settles AND throws, or calls both callbacks', () => {
    const boom = new Error('x');
    type Cb = { ok: (v: unknown) => void; no: (e: unknown) => void };
    const swallow = (fn: () => void): void => {
      try {
        fn(); // tolerated: the reject callback no longer throws
      } catch {
        // swallowed
      }
    };
    const run = (then: (cb: Cb) => void): boolean[] => {
      const file = vi.fn();
      const thenable = {
        // biome-ignore lint/suspicious/noThenProperty: a hostile thenable is the point of this case
        then: (ok: (v: unknown) => void, no: (e: unknown) => void) => then({ ok, no }),
      };
      settleThenReport(() => thenable, file);
      return file.mock.calls.map((c) => c[0] as boolean);
    };
    expect(
      run(({ ok }) => {
        ok(1);
        throw boom;
      }),
    ).toEqual([true]);
    expect(
      run(({ no }) => {
        swallow(() => no(boom));
        throw boom;
      }),
    ).toEqual([false]);
    expect(
      run(({ ok, no }) => {
        ok(1);
        swallow(() => no(boom));
      }),
    ).toEqual([true]);
  });

  it('a NON-CHAINING thenable (then returns undefined) still hands the framework its value / rejection, filing once', async () => {
    const boom = new Error('nope');
    const make = (settle: (ok: (v: unknown) => void, no: (e: unknown) => void) => void) => ({
      // biome-ignore lint/suspicious/noThenProperty: a non-chaining thenable is the point of this case
      then(ok: (v: unknown) => void, no: (e: unknown) => void): undefined {
        settle(ok, no);
        return undefined;
      },
    });
    const fileOk = vi.fn();
    const okOut = settleThenReport(() => make((ok) => ok('v')), fileOk);
    await expect(okOut).resolves.toBe('v');
    expect(fileOk.mock.calls).toEqual([[true]]);

    const fileNo = vi.fn();
    const noOut = settleThenReport(
      () =>
        make((_ok, no) => {
          try {
            no(boom);
          } catch {
            // tolerated: the reject callback no longer throws
          }
        }),
      fileNo,
    );
    await expect(noOut).rejects.toBe(boom);
    expect(fileNo.mock.calls).toEqual([[false]]);

    // asynchronous settle, and nothing is filed until it does
    const fileLate = vi.fn();
    let release: (v: unknown) => void = () => {};
    const lateOut = settleThenReport(() => make((ok) => (release = ok)), fileLate);
    expect(fileLate).not.toHaveBeenCalled();
    release(3);
    await expect(lateOut).resolves.toBe(3);
    expect(fileLate.mock.calls).toEqual([[true]]);
  });

  it('a non-chaining thenable that rejects asynchronously, or synchronously without a catch, neither throws nor leaks', async () => {
    const boom = new Error('rej');
    {
      const file = vi.fn();
      let reject: (e: unknown) => void = () => {};
      const out = settleThenReport(
        () => ({
          // biome-ignore lint/suspicious/noThenProperty: a non-chaining thenable is the point of this case
          then(_ok: unknown, no: (e: unknown) => void): undefined {
            reject = no;
            return undefined;
          },
        }),
        file,
      );
      expect(() => reject(boom)).not.toThrow(); // no rethrow into the thenable's scheduler
      await expect(out).rejects.toBe(boom);
      expect(file.mock.calls).toEqual([[false]]);

      const file2 = vi.fn();
      const out2 = settleThenReport(
        () => ({
          // biome-ignore lint/suspicious/noThenProperty: a non-chaining thenable is the point of this case
          then(_ok: unknown, no: (e: unknown) => void): undefined {
            no(boom); // no try/catch in the thenable
            return undefined;
          },
        }),
        file2,
      );
      await expect(out2).rejects.toBe(boom);
      expect(file2.mock.calls).toEqual([[false]]);
    }
  });

  it('a rejection nobody observes never surfaces as an unhandled rejection (vitest fails the run on one)', async () => {
    const boom = new Error('internal');
    // rejects, then returns a non-adopted object (chaining but not adopting)
    const nonAdopting = {
      // biome-ignore lint/suspicious/noThenProperty: a non-adopting thenable is the point of this case
      then(_ok: unknown, no: (e: unknown) => void): object {
        no(boom);
        return {};
      },
    };
    settleThenReport(() => nonAdopting, vi.fn());
    // rejects, then throws: the raw thenable is returned
    const throwing = {
      // biome-ignore lint/suspicious/noThenProperty: a throwing thenable is the point of this case
      then(_ok: unknown, no: (e: unknown) => void): never {
        no(boom);
        throw new Error('then threw');
      },
    };
    expect(settleThenReport(() => throwing, vi.fn())).toBe(throwing);
    await Promise.resolve(); // an unobserved rejection is reported when the file finishes
  });

  it('a `then` returning null is non-chaining too', async () => {
    const thenable = {
      // biome-ignore lint/suspicious/noThenProperty: a non-chaining thenable is the point of this case
      then(ok: (v: unknown) => void): null {
        ok('n');
        return null;
      },
    };
    await expect(settleThenReport(() => thenable, vi.fn())).resolves.toBe('n');
  });

  it('a chaining thenable keeps returning what its `then` returned', () => {
    const chained = { marker: 1 };
    const thenable = {
      // biome-ignore lint/suspicious/noThenProperty: a chaining thenable is the point of this case
      then: () => chained,
    };
    expect(settleThenReport(() => thenable, vi.fn())).toBe(chained);
    const fnChained = () => 1;
    const fnThenable = {
      // biome-ignore lint/suspicious/noThenProperty: a chaining thenable is the point of this case
      then: () => fnChained,
    };
    expect(settleThenReport(() => fnThenable, vi.fn())).toBe(fnChained);
  });
});
