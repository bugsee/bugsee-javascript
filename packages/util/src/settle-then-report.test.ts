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

  it('files exactly once for a thenable that settles AND throws, or calls both callbacks', () => {
    const boom = new Error('x');
    const cases: Array<{ then: (ok: (v: unknown) => void, no: (e: unknown) => void) => void }> = [
      // biome-ignore lint/suspicious/noThenProperty: hostile thenables are the point of this case
      {
        then(ok) {
          ok(1);
          throw boom;
        },
      },
      // biome-ignore lint/suspicious/noThenProperty: hostile thenables are the point of this case
      {
        then(_ok, no) {
          try {
            no(boom);
          } catch {
            // the rethrown rejection
          }
          throw boom;
        },
      },
      // biome-ignore lint/suspicious/noThenProperty: hostile thenables are the point of this case
      {
        then(ok, no) {
          ok(1);
          try {
            no(boom);
          } catch {
            // the rethrown rejection
          }
        },
      },
    ];
    for (const thenable of cases) {
      const file = vi.fn();
      settleThenReport(() => thenable, file);
      expect(file).toHaveBeenCalledTimes(1);
    }
  });
});
