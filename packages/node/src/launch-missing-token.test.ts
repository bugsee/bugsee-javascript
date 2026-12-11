import {
  BugseeStatus,
  getCarrierClient,
  getCarrierStatus,
  openCarrierRelaunchClaim,
  setCarrierClient,
} from '@bugsee/core';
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

describe('@bugsee/node launch() with a missing app token', () => {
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
    expect(getCarrierStatus(carrier)).not.toBe(BugseeStatus.Launching);
    expect(getCarrierStatus(carrier)).not.toBe(BugseeStatus.Launched);
    expect(() => client.setAttribute('k', 'v')).not.toThrow();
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

  // launch() runs at the application's startup: the application's own onError throwing, or rejecting, must not break it.
  it('an onError that throws, or that rejects: launch never throws, and no rejection is left unhandled', async () => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', listen);
    try {
      const told: string[] = [];
      // plain functions: a `vi.fn` would attach its own handlers to the promise it returns
      const sinks = [
        (e: unknown): void => {
          told.push((e as Error).message);
          throw new Error('sink throws');
        },
        async (e: unknown): Promise<void> => {
          told.push((e as Error).message);
          throw new Error('sink rejects');
        },
      ];
      for (const onError of sinks) {
        const carrier = {};
        const live = { isLaunched: () => true } as never;
        setCarrierClient(live, carrier);
        expect(launch('token', { carrier, onError })).toBe(live); // the repeat-launch diagnostic
        const disabled = launch('', { carrier: {}, onError }); // the missing-token diagnostic
        expect(disabled.isLaunched()).toBe(false);
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(told.map((m) => /more than once|app token is missing/.exec(m)?.[0])).toEqual([
        'more than once',
        'app token is missing',
        'more than once',
        'app token is missing',
      ]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listen);
    }
  });
});

describe('a missing app token while a relaunch owns an empty slot (#326)', () => {
  it('with no client to hand back the guard does not defer: still the disabled client, never a TypeError or a real client', () => {
    const carrier = {};
    const { release } = openCarrierRelaunchClaim(carrier); // open, nothing was running: no `previous`
    const onError = vi.fn();
    const client = launch(undefined as unknown as string, { carrier, onError });
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/app token is missing/);
    expect(client.isLaunched()).toBe(false);
    expect(getCarrierClient(carrier)).toBeUndefined();
    release();
  });
});
