import { describe, expect, it, vi } from 'vitest';
import { settleThenReport } from './settle-then-report';

const noopFn = (): void => {};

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

  describe('isRecovered', () => {
    it('a sync value: the verdict is the predicate applied to that value', () => {
      const isRecovered = vi.fn((v: unknown) => v === 'ok');
      const file = vi.fn();
      expect(settleThenReport(() => 'ok', file, { isRecovered })).toBe('ok');
      expect(settleThenReport(() => 'no', file, { isRecovered })).toBe('no');
      expect(file.mock.calls).toEqual([[true], [false]]);
      expect(isRecovered.mock.calls).toEqual([['ok'], ['no']]);
    });

    it('a resolved value: the predicate sees the RESOLVED value, the value is forwarded', async () => {
      const isRecovered = (v: unknown) => v === 'ok';
      const file = vi.fn();
      await expect(
        settleThenReport(() => Promise.resolve('no'), file, { isRecovered }),
      ).resolves.toBe('no');
      await expect(
        settleThenReport(() => Promise.resolve('ok'), file, { isRecovered }),
      ).resolves.toBe('ok');
      expect(file.mock.calls).toEqual([[false], [true]]);
    });

    it('a throw or rejection never consults the predicate', async () => {
      const isRecovered = vi.fn(() => true);
      const file = vi.fn();
      expect(() =>
        settleThenReport(
          () => {
            throw new Error('x');
          },
          file,
          { isRecovered },
        ),
      ).toThrow('x');
      await expect(
        settleThenReport(() => Promise.reject(new Error('y')), file, { isRecovered }),
      ).rejects.toThrow('y');
      expect(isRecovered).not.toHaveBeenCalled();
      expect(file.mock.calls).toEqual([[false], [false]]);
    });

    it('a throwing predicate proves no recovery (sync and async), the value still flows', async () => {
      const isRecovered = () => {
        throw new Error('pred');
      };
      const file = vi.fn();
      expect(settleThenReport(() => 5, file, { isRecovered })).toBe(5);
      await expect(settleThenReport(() => Promise.resolve(6), file, { isRecovered })).resolves.toBe(
        6,
      );
      expect(file.mock.calls).toEqual([[false], [false]]);
    });

    it('is not consulted when the `then` getter throws', () => {
      const hostile = {
        // biome-ignore lint/suspicious/noThenProperty: a hostile thenable is the point of this case
        get then(): never {
          throw new Error('getter');
        },
      };
      const isRecovered = vi.fn(() => true);
      const file = vi.fn();
      expect(settleThenReport(() => hostile, file, { isRecovered })).toBe(hostile);
      expect(file.mock.calls).toEqual([[false]]);
      expect(isRecovered).not.toHaveBeenCalled();
    });
  });

  describe('nativeOnly', () => {
    it('a non-native thenable is NEVER called: its object is returned, verdict from the predicate', () => {
      const then = vi.fn();
      const thenable = {
        then,
      };
      const file = vi.fn();
      const isRecovered = vi.fn(() => false);
      expect(settleThenReport(() => thenable, file, { nativeOnly: true, isRecovered })).toBe(
        thenable,
      );
      expect(then).not.toHaveBeenCalled();
      expect(isRecovered.mock.calls).toEqual([[thenable]]);
      expect(file.mock.calls).toEqual([[false]]);
    });

    it('a non-native thenable is a recovery under the default predicate', () => {
      const thenable = {
        // biome-ignore lint/suspicious/noThenProperty: a custom thenable is the point of this case
        then: vi.fn(),
      };
      const file = vi.fn();
      settleThenReport(() => thenable, file, { nativeOnly: true });
      expect(file.mock.calls).toEqual([[true]]);
    });

    it('a native promise is still awaited and its rejection forwarded', async () => {
      const file = vi.fn();
      const isRecovered = (v: unknown) => v === 1;
      await expect(
        settleThenReport(() => Promise.resolve(1), file, { nativeOnly: true, isRecovered }),
      ).resolves.toBe(1);
      const boom = new Error('b');
      await expect(
        settleThenReport(() => Promise.reject(boom), file, { nativeOnly: true, isRecovered }),
      ).rejects.toBe(boom);
      expect(file.mock.calls).toEqual([[true], [false]]);
    });

    it('a hostile `then` getter still proves no recovery', () => {
      const hostile = {
        // biome-ignore lint/suspicious/noThenProperty: a hostile thenable is the point of this case
        get then(): never {
          throw new Error('getter');
        },
      };
      const file = vi.fn();
      expect(settleThenReport(() => hostile, file, { nativeOnly: true })).toBe(hostile);
      expect(file.mock.calls).toEqual([[false]]);
    });

    it('a native promise is transparent: a rejection takes exactly the ticks of a bare rethrowing chain', async () => {
      const boom = new Error('t');
      const ticksOf = async (p: Promise<unknown>): Promise<number> => {
        let n = 0;
        let done = false;
        p.then(
          () => {
            done = true;
          },
          () => {
            done = true;
          },
        );
        while (!done) {
          await Promise.resolve();
          n++;
        }
        return n;
      };
      const bare = Promise.reject(boom);
      const expected = await ticksOf(
        bare
          .then(undefined, (e) => {
            throw e;
          })
          .catch(noopFn),
      );
      const wrapped = settleThenReport(() => Promise.reject(boom), vi.fn(), {
        nativeOnly: true,
      }) as Promise<unknown>;
      const got = await ticksOf(wrapped.catch(noopFn));
      expect(got).toBe(expected);
    });

    it('a resolved native promise is judged by the predicate', async () => {
      const file = vi.fn();
      await settleThenReport(() => Promise.resolve('no'), file, {
        nativeOnly: true,
        isRecovered: (v) => v === 'yes',
      });
      expect(file.mock.calls).toEqual([[false]]);
    });

    it('a native promise whose patched `then` returns nothing: that return value is handed on as is', () => {
      const file = vi.fn();
      const p = Promise.resolve(1);
      // biome-ignore lint/suspicious/noThenProperty: a patched native promise is the point of this case
      (p as unknown as { then: () => undefined }).then = () => undefined;
      expect(settleThenReport(() => p, file, { nativeOnly: true })).toBeUndefined();
      expect(file).not.toHaveBeenCalled();
    });

    it('a native promise whose patched `then` throws proves no recovery: files false, returns the promise', () => {
      const file = vi.fn();
      const p = Promise.resolve(1);
      // biome-ignore lint/suspicious/noThenProperty: a patched native promise is the point of this case
      (p as unknown as { then: () => never }).then = () => {
        throw new Error('patched');
      };
      expect(settleThenReport(() => p, file, { nativeOnly: true })).toBe(p);
      expect(file.mock.calls).toEqual([[false]]);
    });

    it('a native promise resolving to an object never has that value touched beyond the chain', async () => {
      let reads = 0;
      const value = {
        // biome-ignore lint/suspicious/noThenProperty: a hostile thenable is the point of this case
        get then(): undefined {
          reads++;
          return undefined;
        },
      };
      const out = settleThenReport(() => Promise.resolve(value), vi.fn(), { nativeOnly: true });
      await out;
      // exactly the reads a bare `Promise.resolve(value).then(fn)` chain plus the awaiting caller make
      const bareReads = await (async () => {
        reads = 0;
        await Promise.resolve(value).then((v) => v);
        return reads;
      })();
      reads = 0;
      await settleThenReport(() => Promise.resolve(value), vi.fn(), { nativeOnly: true });
      expect(reads).toBe(bareReads);
    });

    it('without the option a custom thenable is still called (today)', () => {
      const then = vi.fn();
      settleThenReport(
        () => ({
          then,
        }),
        vi.fn(),
      );
      expect(then).toHaveBeenCalledTimes(1);
    });
  });
});
