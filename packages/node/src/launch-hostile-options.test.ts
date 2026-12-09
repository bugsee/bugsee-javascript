import { afterEach, describe, expect, it, vi } from 'vitest';
import { launch, relaunch } from './launch';

// Round 20 audit: node's `launch` read its options argument RAW (`withGuardedOnError(rawOptions)` reads `onError` first), so `null` or a
// revoked Proxy threw synchronously out of the application's startup — the hole round 19 closed for the web-adapter, webworker,
// vercel-edge and electron entries but not here. The options are now read ONCE, guarded (`readCallerOptions`): a hostile argument is
// ignored (the launch goes on with its defaults), and what of it cannot be read is told to its own `onError`, once.
//
// Driven through the MISSING-TOKEN path so a hostile argument (which yields no seams) never launches a real client in a unit test: the
// options are read before the token is checked, which is exactly where the throw was.

const revoked = (): object => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};

const HOSTILE: ReadonlyArray<readonly [string, () => unknown]> = [
  ['null', () => null],
  ['a revoked Proxy', revoked],
  [
    'an object whose every trap throws',
    () =>
      new Proxy(
        {},
        {
          get() {
            throw new Error('get');
          },
          ownKeys() {
            throw new Error('ownKeys');
          },
          getPrototypeOf() {
            throw new Error('getPrototypeOf');
          },
        },
      ),
  ],
  [
    'an own `__proto__` that is a revoked Proxy',
    () => Object.defineProperty({}, '__proto__', { value: revoked(), enumerable: true }),
  ],
  ['a Symbol', () => Symbol('options')],
  ['a number', () => 42],
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('@bugsee/node launch() with a hostile options argument (round 20)', () => {
  it.each(HOSTILE)('%s: never throws; the options are ignored', async (_name, make) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let client: ReturnType<typeof launch> | undefined;
    expect(() => {
      client = launch('', make() as never);
    }).not.toThrow();
    expect(client?.isLaunched()).toBe(false); // the missing token, reported through the default sink
    expect(warn).toHaveBeenCalledTimes(1);
    await client?.stop();
  });

  it('a throwing getter: that option is ignored, onError is told ONCE naming it, the rest applies', async () => {
    const onError = vi.fn();
    const carrier = {};
    const options = Object.defineProperty({ onError, carrier }, 'appVersion', {
      enumerable: true,
      get() {
        throw new Error('hostile appVersion');
      },
    });
    const client = launch('', options as never);
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      'launch: ignoring options that cannot be read: `appVersion`',
      expect.stringMatching(/app token is missing/), // the readable onError is the one used
    ]);
    await client.stop();
  });

  // `relaunch(options)` read `options?.carrier` RAW, so a revoked Proxy threw SYNCHRONOUSLY out of a call whose failures are otherwise a
  // rejection. Read once, guarded: a hostile argument is no options (and, with no earlier launch, the documented rejection).
  it.each(HOSTILE)('relaunch with %s: never throws synchronously', async (_name, make) => {
    let pending: Promise<unknown> | undefined;
    expect(() => {
      pending = relaunch(make() as never);
    }).not.toThrow();
    await expect(pending).rejects.toThrow(/before launch\(\)/);
  });

  it('relaunch with a throwing getter: ignored, its readable onError is told ONCE naming it', async () => {
    const onError = vi.fn();
    const options = Object.defineProperty({ onError, carrier: {} }, 'appVersion', {
      enumerable: true,
      get() {
        throw new Error('hostile appVersion');
      },
    });
    await expect(relaunch(options as never)).rejects.toThrow(/before launch\(\)/);
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      'relaunch: ignoring options that cannot be read: `appVersion`',
    ]);
  });

  it("an options CLASS instance: its #private-backed onError is read (a plain read's answer)", async () => {
    const onError = vi.fn();
    class Config {
      readonly #onError = onError;
      get onError(): (error: unknown) => void {
        return this.#onError;
      }
    }
    const client = launch('', new Config() as never);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/app token is missing/);
    await client.stop();
  });
});

// Round 21 (item 1): the options' prototype walk had no bound, so a Proxy whose `getPrototypeOf` answers itself (or a fresh Proxy per level)
// HUNG launch() forever. Each trap is a tripwire (it throws past 1 000 calls, which would also end the walk): the trap count is what is
// asserted, never the wall clock.
describe('@bugsee/node launch() with options whose prototype chain never ends (round 21)', () => {
  const TRIPWIRE = 1_000;
  const circular = (target: object, counter: { calls: number }): object => {
    const proxy: object = new Proxy(target, {
      getPrototypeOf() {
        counter.calls += 1;
        if (counter.calls > TRIPWIRE) throw new Error('tripwire');
        return proxy;
      },
    });
    return proxy;
  };

  it('a Proxy whose prototype is itself: launch returns, the options are ignored, their readable onError is told why', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onError = vi.fn();
    const counter = { calls: 0 };
    const client = launch('', circular({ onError }, counter) as never);
    expect(counter.calls).toBeLessThanOrEqual(2);
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      'launch: ignoring options whose prototype chain cannot be walked (circular, or deeper than 64 levels)',
    ]);
    // the options were ignored: the missing token goes to the DEFAULT sink, not to the onError of options that were not used
    expect(warn).toHaveBeenCalledTimes(1);
    expect(client.isLaunched()).toBe(false);
    await client.stop();
  });

  it('a fresh Proxy per level: launch returns after a bounded walk', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let calls = 0;
    const make = (): object =>
      new Proxy(
        {},
        {
          getPrototypeOf() {
            calls += 1;
            if (calls > TRIPWIRE) throw new Error('tripwire');
            return make();
          },
        },
      );
    const client = launch('', make() as never);
    expect(calls).toBeLessThanOrEqual(65);
    await client.stop();
  });

  it('relaunch with such options never hangs either (rejects: nothing was launched)', async () => {
    const counter = { calls: 0 };
    await expect(relaunch(circular({}, counter) as never)).rejects.toThrow(/before launch\(\)/);
    expect(counter.calls).toBeLessThanOrEqual(2);
  });
});

// Round 21 (item 6b): an options class's onError METHOD was copied onto the plain options and called detached, so a method using
// `this.#field` threw (inside the guarded sink: the diagnostic was silently lost). It is bound to the application's object.
describe('@bugsee/node launch() with an options class whose onError is a METHOD (round 21)', () => {
  it('the method runs with the options instance as `this` (#private and public fields)', async () => {
    const seen: string[] = [];
    class Config {
      readonly #seen = seen;
      readonly prefix = 'app:';
      onError(error: unknown): void {
        this.#seen.push(`${this.prefix}${String((error as Error).message)}`);
      }
    }
    const client = launch('', new Config() as never);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^app:.*app token is missing/);
    await client.stop();
  });
});
