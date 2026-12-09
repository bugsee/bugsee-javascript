import { describe, expect, it, vi } from 'vitest';
import { launch as launchBrowser, relaunch as relaunchBrowser } from './launch';
import { launch as launchNode } from './node';

// Round 20 audit (item 14): the umbrella launches read their OPTIONS argument raw (`options.appStartTimeMs` on the server entry,
// `options.onError` through the browser launch), so `null` or a revoked Proxy threw out of the application's startup — and through
// them every meta-framework `registerServer`. Read ONCE, guarded now (`readCallerOptions`): a hostile argument is ignored, and what of
// it cannot be read is told once, naming the entry, to the onError that can be read.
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
/** Options whose `name` getter throws, beside readable ones. */
const throwingGetter = (name: string, readable: Record<string, unknown>): never =>
  Object.defineProperty({ ...readable }, name, {
    enumerable: true,
    get() {
      throw new Error(`hostile ${name}`);
    },
  }) as never;
const messages = (onError: { mock: { calls: unknown[][] } }): string[] =>
  onError.mock.calls.map(([e]) => String((e as Error).message));
const quietly = async (run: () => Promise<void>): Promise<void> => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await run();
  } finally {
    warn.mockRestore();
  }
};

describe('the umbrella launch() with a hostile options argument (round 20)', () => {
  it.each(
    HOSTILE,
  )('node / server entry with %s: never throws, returns the disabled client', (_n, make) =>
    quietly(async () => {
      let client: ReturnType<typeof launchNode> | undefined;
      expect(() => {
        client = launchNode('', make() as never);
      }).not.toThrow();
      expect(client?.isLaunched()).toBe(false);
      expect(typeof client?.startTransaction).toBe('function'); // still the umbrella's client
      await client?.stop();
    }));

  it.each(
    HOSTILE,
  )('browser entry with %s: resolves (never rejects) with the disabled client', (_n, make) =>
    quietly(async () => {
      const client = await launchBrowser('', make() as never);
      expect(client.isLaunched()).toBe(false);
      await client.stop();
    }));

  it.each([
    ['node', (o: never) => launchNode('', o)],
    ['browser', (o: never) => launchBrowser('', o)],
  ] as const)('%s entry with a throwing getter: ignored, told ONCE naming it, then the missing token', async (_n, run) => {
    const onError = vi.fn();
    const client = await run(throwingGetter('appStartTimeMs', { onError, carrier: {} }));
    expect(messages(onError)).toEqual([
      'launch: ignoring options that cannot be read: `appStartTimeMs`',
      expect.stringMatching(/app token is missing/),
    ]);
    await client.stop();
  });

  // The browser umbrella `relaunch(options)` read `options?.carrier` RAW, so a revoked Proxy threw SYNCHRONOUSLY out of a call whose
  // failures are otherwise a rejection.
  it.each(HOSTILE)('relaunch with %s: never throws synchronously', async (_n, make) => {
    let pending: Promise<unknown> | undefined;
    expect(() => {
      pending = relaunchBrowser(make() as never);
    }).not.toThrow();
    await expect(pending).rejects.toThrow(/before launch\(\)/);
  });

  it('relaunch with a throwing getter: ignored, its readable onError is told ONCE naming it', async () => {
    const onError = vi.fn();
    await expect(
      relaunchBrowser(throwingGetter('appVersion', { onError, carrier: {} })),
    ).rejects.toThrow(/before launch\(\)/);
    expect(messages(onError)).toEqual([
      'relaunch: ignoring options that cannot be read: `appVersion`',
    ]);
  });
});
