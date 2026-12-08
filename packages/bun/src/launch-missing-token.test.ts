import { getCarrierClient, setCarrierClient } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { launch } from './launch';

const BAD: Array<[string, unknown]> = [
  ['undefined', undefined],
  ['an empty string', ''],
  ['a whitespace-only string', '  \t\n'],
  ['null', null],
  ['a number', 42],
  ['an object', {}],
];

describe('@bugsee/bun launch() with a missing app token', () => {
  it.each(
    BAD,
  )('does not throw for %s; reports once and returns a disabled client', async (_label, token) => {
    const carrier = {};
    const onError = vi.fn();
    const client = launch(token as string, { carrier, onError });
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/app token is missing/);
    expect(client.isLaunched()).toBe(false);
    expect(getCarrierClient(carrier)).toBeUndefined();
    expect(() => client.setAttribute('k', 'v')).not.toThrow();
    await client.stop();
  });

  // Round 20 audit: the options were read RAW (`withGuardedOnError(rawOptions)`, then spread), so `null` or a revoked Proxy threw out of
  // the application's startup. They are now read ONCE, guarded: a hostile argument is ignored, what cannot be read is told once.
  it.each([
    ['null', () => null],
    [
      'a revoked Proxy',
      () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      },
    ],
    ['a Symbol', () => Symbol('options')],
  ])('a hostile options argument (%s): never throws, ignored', async (_name, make) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let client: ReturnType<typeof launch> | undefined;
      expect(() => {
        client = launch('', make() as never);
      }).not.toThrow();
      expect(client?.isLaunched()).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      await client?.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it('a throwing getter: ignored, told ONCE naming it, through the readable onError', async () => {
    const onError = vi.fn();
    const options = Object.defineProperty({ onError, carrier: {} }, 'appVersion', {
      enumerable: true,
      get() {
        throw new Error('hostile appVersion');
      },
    });
    const client = launch('', options as never);
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      'launch: ignoring options that cannot be read: `appVersion`',
      expect.stringMatching(/app token is missing/),
    ]);
    await client.stop();
  });

  it('falls back to console.warn when no onError is given', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const client = launch(undefined as unknown as string, { carrier: {} });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(client.isLaunched()).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('defers to a live client: a bad token returns it with the repeat-launch error', async () => {
    const carrier = {};
    const live = { isLaunched: () => true } as never;
    setCarrierClient(live, carrier);
    const onError = vi.fn();
    const client = launch(undefined as unknown as string, { carrier, onError });
    expect(client).toBe(live);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/more than once/);
  });
});
