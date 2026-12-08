import { describe, expect, it, vi } from 'vitest';
import { launch } from './launch';
import { createLazyLauncher, resolveConfig } from './launch-config';

describe('cloudflare launch() with a missing app token', () => {
  it('launch() reports once and returns a disabled client', async () => {
    const carrier = {};
    const onError = vi.fn();
    const client = launch(undefined as unknown as string, { carrier, onError });
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/app token is missing/);
    expect(client.isLaunched()).toBe(false);
    await client.stop();
  });

  it.each([
    ['a callback returning undefined (unset secret)', () => (_env: unknown) => undefined],
    ['a static undefined', () => undefined],
    ['a static null', () => null],
  ])('resolveConfig does not throw for %s', (_label, make) => {
    const config = make() as never;
    expect(() => resolveConfig(config, {})).not.toThrow();
    expect(resolveConfig(config, {}).options).toEqual({});
    expect(resolveConfig(config, {}).appToken ?? undefined).toBeUndefined();
  });

  // Round 20 audit: the Cloudflare launch read its options RAW (`withGuardedOnError(rawOptions)` reads `onError`, then a spread), and
  // the lazy launcher destructured the config RAW: `null` / a revoked Proxy threw out of startup, or out of the Worker's FIRST request.
  // Both now read ONCE, guarded: a hostile value is ignored, what cannot be read is told once to its own `onError`.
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
  ])('launch() with hostile options (%s): never throws, ignored', async (_label, make) => {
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

  it('launch() with a throwing getter: ignored, told ONCE naming it, through the readable onError', async () => {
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

  it.each([
    ['a revoked Proxy config', () => revoked()],
    ['a callback returning a revoked Proxy', () => (_env: unknown) => revoked()],
  ])('resolveConfig / the lazy launcher with %s: never throw', async (_label, make) => {
    const config = make() as never;
    expect(() => resolveConfig(config, {})).not.toThrow();
    expect(resolveConfig(config, {}).options).toEqual({});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const client = createLazyLauncher(config)({});
      expect(client.isLaunched()).toBe(false); // no readable token: the missing-token client
      await client.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it('resolveConfig with a throwing getter: that option is left out, the config onError is told ONCE naming it', () => {
    const onError = vi.fn();
    const config = Object.defineProperty({ appToken: 'tok', onError }, 'appVersion', {
      enumerable: true,
      get() {
        throw new Error('hostile appVersion');
      },
    });
    expect(resolveConfig(config as never, {})).toEqual({ appToken: 'tok', options: { onError } });
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      'withBugsee: ignoring options that cannot be read: `appVersion`',
    ]);
  });

  it('resolveConfig reads a config whose token is a class getter (a plain read would)', () => {
    class Config {
      readonly #token = 'tok';
      readonly endpoint = 'e';
      get appToken(): string {
        return this.#token;
      }
    }
    expect(resolveConfig(new Config() as never, {})).toEqual({
      appToken: 'tok',
      options: { endpoint: 'e' },
    });
  });

  it('resolveConfig still splits an options object and a string token', () => {
    expect(resolveConfig('tok', {})).toEqual({ appToken: 'tok', options: {} });
    expect(resolveConfig({ appToken: 'tok', endpoint: 'e' }, {})).toEqual({
      appToken: 'tok',
      options: { endpoint: 'e' },
    });
  });

  it('the lazy launcher does not throw for an unset secret and caches the disabled client', () => {
    const launcher = createLazyLauncher(((_env: unknown) => undefined) as never);
    const first = launcher({});
    expect(first.isLaunched()).toBe(false);
    expect(launcher({})).toBe(first);
  });
});
