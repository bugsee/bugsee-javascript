import { describe, expect, it, vi } from 'vitest';
import { installBugseeClient } from './client';
import { installBugseeNitro } from './nitro';
import { installBugseeNitroEdge } from './nitro-edge';

// Round 20 audit (item 14): `installBugseeNitroEdge` DESTRUCTURED its options raw, so `null` or a revoked Proxy threw out of the Nitro
// plugin (the server's startup). Read ONCE, guarded now (`readCallerOptions`): a hostile argument is ignored (no readable token: the
// disabled client), and what of it cannot be read is told once, naming the entry, to the onError.
const revoked = (): object => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};
const HOSTILE: ReadonlyArray<readonly [string, () => unknown]> = [
  ['null', () => null],
  ['a revoked Proxy', revoked],
  [
    'an own `__proto__` that is a revoked Proxy',
    () => Object.defineProperty({}, '__proto__', { value: revoked(), enumerable: true }),
  ],
  ['a Symbol', () => Symbol('options')],
];

describe('a hostile options argument (round 20)', () => {
  it.each(
    HOSTILE,
  )('installBugseeNitroEdge with %s: never throws; the disabled client, the hook still wired', async (_n, make) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const nitroApp = { hooks: { hook: vi.fn() } };
      let client: ReturnType<typeof installBugseeNitroEdge> | undefined;
      expect(() => {
        client = installBugseeNitroEdge(nitroApp, make() as never);
      }).not.toThrow();
      expect(client?.isLaunched()).toBe(false);
      expect(nitroApp.hooks.hook).toHaveBeenCalledWith('error', expect.any(Function));
      await client?.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it('a throwing getter: ignored, told ONCE naming it; the token and launch seam it CAN read still run', () => {
    const onError = vi.fn();
    const launched = { isLaunched: () => true };
    const launch = vi.fn(() => launched as never);
    const options = Object.defineProperty(
      { appToken: 'tok', onError, launch, carrier: {} },
      'appVersion',
      {
        enumerable: true,
        get() {
          throw new Error('hostile appVersion');
        },
      },
    );
    expect(installBugseeNitroEdge({ hooks: { hook: vi.fn() } }, options as never)).toBe(launched);
    expect(launch).toHaveBeenCalledWith('tok', { onError, carrier: options.carrier });
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      'installBugseeNitroEdge: ignoring options that cannot be read: `appVersion`',
    ]);
  });
});

// Round 22 (item 1): `installBugseeNitro` and `installBugseeClient` DESTRUCTURED their options raw too.
describe('installBugseeNitro / installBugseeClient with a hostile options argument (round 22)', () => {
  /** An options CLASS: token and launch seam are #private-backed getters. */
  const classOptions = (launch: (token: string, options: object) => unknown) => {
    class Options {
      readonly #token = 'class-tok';
      readonly #launch = launch;
      get appToken(): string {
        return this.#token;
      }
      get launch() {
        return this.#launch;
      }
      get captureLogs(): boolean {
        return false;
      }
    }
    return new Options();
  };

  it.each(
    HOSTILE,
  )('installBugseeNitro with %s: never throws; the disabled client, the hooks still wired', async (_n, make) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const nitroApp = { hooks: { hook: vi.fn() } };
      let client: ReturnType<typeof installBugseeNitro> | undefined;
      expect(() => {
        client = installBugseeNitro(nitroApp, make() as never);
      }).not.toThrow();
      expect(client?.isLaunched()).toBe(false);
      expect(nitroApp.hooks.hook).toHaveBeenCalledWith('error', expect.any(Function));
      await client?.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it('installBugseeNitro with an options CLASS: its getters (token, launch seam, options) are read', () => {
    const launched = { isLaunched: () => true };
    const launch = vi.fn(() => launched);
    expect(installBugseeNitro({ hooks: { hook: vi.fn() } }, classOptions(launch) as never)).toBe(
      launched,
    );
    expect(launch).toHaveBeenCalledWith('class-tok', { captureLogs: false });
  });

  it('installBugseeClient with a revoked Proxy: resolves (never rejects) with the disabled client', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const client = await installBugseeClient({ vueApp: { config: {} } }, revoked() as never);
      expect(client.isLaunched()).toBe(false);
      await client.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it('installBugseeClient with an options CLASS: its getters (token, launch seam, options) are read', async () => {
    const client = { id: 'c' };
    const launch = vi.fn(async () => client);
    await expect(
      installBugseeClient({ vueApp: { config: {} } }, classOptions(launch) as never),
    ).resolves.toBe(client);
    expect(launch).toHaveBeenCalledWith('class-tok', { captureLogs: false });
  });
});
