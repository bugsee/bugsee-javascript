import { getCarrierClient, openCarrierRelaunchClaim, setCarrierClient } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { launch } from './launch';

/** The runtime's process, structurally: only what a test listening for an unhandled rejection needs (no Node types here). */
type UnhandledHost = {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
};

const BAD: Array<[string, unknown]> = [
  ['undefined', undefined],
  ['an empty string', ''],
  ['a whitespace-only string', '  \t\n'],
  ['null', null],
  ['a number', 42],
  ['an object', {}],
];

describe('@bugsee/webworker launch() with a missing app token', () => {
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

  it('a bad token never replaces a live client, and a valid launch after a disabled one still works', async () => {
    const carrier = {};
    const onError = vi.fn();
    const disabled = launch(undefined as unknown as string, { carrier, onError });
    expect(disabled.isLaunched()).toBe(false);
    const live = launch('tok', { carrier, captureNetwork: false, onError });
    expect(live).not.toBe(disabled);
    expect(live.isLaunched()).toBe(true);
    expect(getCarrierClient(carrier)).toBe(live);
    onError.mockClear();
    const again = launch(undefined as unknown as string, { carrier, onError });
    expect(again).toBe(live);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/more than once/);
    await live.stop();
  });

  it('a repeat launch told to an onError that throws, or that rejects: launch never throws, nothing is left unhandled', async () => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown): void => void unhandled.push(reason);
    const proc = (globalThis as unknown as { process: UnhandledHost }).process;
    proc.on('unhandledRejection', listen);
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
        expect(launch('tok', { carrier, onError })).toBe(live);
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(told).toEqual([
        'Bugsee.launch() called more than once in this worker; the repeat call is ignored',
        'Bugsee.launch() called more than once in this worker; the repeat call is ignored',
      ]);
      expect(unhandled).toEqual([]);
    } finally {
      proc.off('unhandledRejection', listen);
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
