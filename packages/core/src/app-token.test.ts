import { describe, expect, it, vi } from 'vitest';
import { createDisabledClientForMissingToken, isValidAppToken } from './app-token';
import {
  getCarrierClient,
  openCarrierRelaunchClaim,
  runOwnRelaunchLaunch,
  setCarrierClient,
} from './carrier';

describe('isValidAppToken', () => {
  it('accepts a non-empty string', () => {
    expect(isValidAppToken('abc')).toBe(true);
    expect(isValidAppToken(' a ')).toBe(true);
    expect(isValidAppToken('your_app_token_2')).toBe(true);
    expect(isValidAppToken('YOUR_APP_TOKEN_2')).toBe(true);
    expect(isValidAppToken('xYOUR_APP_TOKEN')).toBe(true);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty', ''],
    ['whitespace', ' \t\n '],
    ['number', 42],
    ['object', {}],
    ['boolean', true],
    ['the docs placeholder', 'YOUR_APP_TOKEN'],
    ['the placeholder with padding', '  YOUR_APP_TOKEN\n'],
  ])('rejects %s', (_name, value) => {
    expect(isValidAppToken(value)).toBe(false);
  });
});

describe('createDisabledClientForMissingToken', () => {
  it('returns undefined and reports nothing for a valid token', () => {
    const onError = vi.fn();
    expect(createDisabledClientForMissingToken('tok', { onError })).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });

  it('returns an inert client and reports ONE clear error through onError', () => {
    const onError = vi.fn();
    const client = createDisabledClientForMissingToken(undefined, { onError, carrier: {} });
    expect(client).toBeDefined();
    expect(onError).toHaveBeenCalledTimes(1);
    const error = onError.mock.calls[0]?.[0] as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(
      'Bugsee: the app token is missing (expected a non-empty string, got undefined); the SDK is disabled.',
    );
  });

  it('names the received value kind', () => {
    const onError = vi.fn();
    createDisabledClientForMissingToken(42, { onError });
    expect((onError.mock.calls[0]?.[0] as Error).message).toContain('got number');
    createDisabledClientForMissingToken('', { onError });
    expect((onError.mock.calls[1]?.[0] as Error).message).toContain('got an empty string');
    createDisabledClientForMissingToken('  ', { onError });
    expect((onError.mock.calls[2]?.[0] as Error).message).toContain('got a whitespace-only string');
    createDisabledClientForMissingToken(null, { onError });
    expect((onError.mock.calls[3]?.[0] as Error).message).toContain('got null');
    createDisabledClientForMissingToken(' YOUR_APP_TOKEN ', { onError });
    expect((onError.mock.calls[4]?.[0] as Error).message).toBe(
      'Bugsee: the app token is missing (expected a real app token, got the YOUR_APP_TOKEN placeholder); the SDK is disabled.',
    );
  });

  it('falls back to console.warn when no onError is given', () => {
    const warn = vi
      .spyOn((globalThis as unknown as { console: { warn: (m: string) => void } }).console, 'warn')
      .mockImplementation(() => {});
    try {
      createDisabledClientForMissingToken('', {});
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('app token is missing');
    } finally {
      warn.mockRestore();
    }
  });

  it('never throws when the host onError throws', () => {
    expect(() =>
      createDisabledClientForMissingToken(undefined, {
        onError: () => {
          throw new Error('sink');
        },
      }),
    ).not.toThrow();
  });

  it('the client is not launched, claims no carrier slot, and its calls do not throw', async () => {
    const carrier = {};
    const client = createDisabledClientForMissingToken(undefined, { onError: () => {}, carrier });
    if (client === undefined) throw new Error('expected a client');
    client.launch();
    expect(client.isLaunched()).toBe(false);
    expect(getCarrierClient(carrier)).toBeUndefined();
    expect(() => client.setAttribute('k', 'v')).not.toThrow();
    expect(() => client.logException(new Error('x'))).not.toThrow();
    await expect(client.stop()).resolves.toBeDefined();
  });

  it('defers to the live client: a bad token while a client owns the carrier is left to the repeat-launch path', () => {
    const carrier = {};
    setCarrierClient({} as never, carrier);
    const onError = vi.fn();
    expect(createDisabledClientForMissingToken(undefined, { onError, carrier })).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });

  it('defers to a relaunch in progress only when there is a client to hand back (sync platforms), or when the platform asks to wait (#326)', () => {
    const carrier = {};
    const onError = vi.fn();
    const { claim, release } = openCarrierRelaunchClaim(carrier);
    // no client to hand back: a sync platform must not defer (it would build with the bad token, or throw hashing it)
    expect(createDisabledClientForMissingToken(undefined, { onError, carrier })).toBeDefined();
    onError.mockClear();
    // a platform that waits for the relaunch (async) and re-judges the token afterwards defers to any claim
    expect(
      createDisabledClientForMissingToken(
        undefined,
        { onError, carrier },
        { waitsForRelaunch: true },
      ),
    ).toBeUndefined();
    claim.previous = {};
    expect(createDisabledClientForMissingToken(undefined, { onError, carrier })).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
    // the relaunch's OWN launch is not deferred to
    expect(
      runOwnRelaunchLaunch(
        carrier,
        () =>
          createDisabledClientForMissingToken(
            undefined,
            { onError, carrier },
            { waitsForRelaunch: true },
          ),
        claim,
      ),
    ).toBeDefined();
    release();
    expect(createDisabledClientForMissingToken(undefined, { onError, carrier })).toBeDefined(); // over: disabled again
  });

  it('never throws when console.warn itself throws', () => {
    const c = (globalThis as unknown as { console: { warn: (m: string) => void } }).console;
    const warn = vi.spyOn(c, 'warn').mockImplementation(() => {
      throw new Error('broken console');
    });
    try {
      expect(() => createDisabledClientForMissingToken(undefined, {})).not.toThrow();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
