import { BugseeStatus, getCarrierClient, getCarrierStatus } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { launch, relaunch } from './launch';

const BAD: Array<[string, unknown]> = [
  ['undefined', undefined],
  ['an empty string', ''],
  ['a whitespace-only string', '  \t\n'],
  ['null', null],
  ['a number', 42],
  ['an object', {}],
];

describe('@bugsee/browser launch() with a missing app token', () => {
  it.each(
    BAD,
  )('does not throw for %s; reports once and returns a disabled client', async (_label, token) => {
    const carrier = {};
    const onError = vi.fn();
    const client = await launch(token as string, { carrier, onError });
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/app token is missing/);
    expect(client.isLaunched()).toBe(false);
    expect(getCarrierClient(carrier)).toBeUndefined();
    expect(getCarrierStatus(carrier)).not.toBe(BugseeStatus.Launching);
    expect(getCarrierStatus(carrier)).not.toBe(BugseeStatus.Launched);
    expect(() => client.setAttribute('k', 'v')).not.toThrow();
    await expect(client.showReportDialog()).resolves.toBeNull();
    await client.stop();
  });

  it('falls back to console.warn when no onError is given', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const client = await launch(undefined as unknown as string, { carrier: {} });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(client.isLaunched()).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  // Round 20 audit (item 14): the browser launch read its options RAW (`withGuardedOnError(rawOptions)` reads `onError` first), so
  // `null` or a revoked Proxy REJECTED the application's startup. Read ONCE, guarded now, like the node / edge / worker launches.
  const revoked = (): object => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  };
  it.each([
    ['null', () => null],
    ['a revoked Proxy', revoked],
    [
      'an own `__proto__` that is a revoked Proxy',
      () => Object.defineProperty({}, '__proto__', { value: revoked(), enumerable: true }),
    ],
    ['a Symbol', () => Symbol('options')],
  ])('hostile options (%s): resolves with the disabled client, never rejects', async (_label, make) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const client = await launch('', make() as never);
      expect(client.isLaunched()).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1); // the missing token, and nothing else
      await client.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ['null', () => null],
    ['a revoked Proxy', revoked],
  ])('relaunch with %s: never throws synchronously (a failure is the rejection)', async (_label, make) => {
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

  it('a throwing option getter: ignored, told ONCE naming it, through the readable onError', async () => {
    const onError = vi.fn();
    const options = Object.defineProperty({ onError, carrier: {} }, 'appVersion', {
      enumerable: true,
      get() {
        throw new Error('hostile appVersion');
      },
    });
    const client = await launch('', options as never);
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      'launch: ignoring options that cannot be read: `appVersion`',
      expect.stringMatching(/app token is missing/),
    ]);
    await client.stop();
  });
});
