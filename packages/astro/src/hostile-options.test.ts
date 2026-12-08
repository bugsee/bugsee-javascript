import { describe, expect, it, vi } from 'vitest';
import { createEdgeMiddleware, registerServerEdge } from './edge';

// Round 20 audit (item 14): `registerServerEdge` DESTRUCTURED its options raw and `createEdgeMiddleware` read `options.getClient` raw,
// so `null` or a revoked Proxy threw out of the app's startup / out of building the middleware. Read ONCE, guarded now
// (`readCallerOptions`): a hostile argument is ignored, and what of it cannot be read is told once, naming the entry, to the onError.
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
  )('registerServerEdge with %s: never throws, returns the disabled client', async (_n, make) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let client: ReturnType<typeof registerServerEdge> | undefined;
      expect(() => {
        client = registerServerEdge('', make() as never);
      }).not.toThrow();
      expect(client?.isLaunched()).toBe(false);
      await client?.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it('registerServerEdge with a throwing getter: ignored, told ONCE naming it; the launch seam it CAN read still runs', () => {
    const onError = vi.fn();
    const launched = { isLaunched: () => true };
    const launch = vi.fn(() => launched as never);
    const options = Object.defineProperty({ onError, launch, carrier: {} }, 'appVersion', {
      enumerable: true,
      get() {
        throw new Error('hostile appVersion');
      },
    });
    expect(registerServerEdge('tok', options as never)).toBe(launched);
    expect(launch).toHaveBeenCalledWith('tok', { onError, carrier: options.carrier });
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      'registerServerEdge: ignoring options that cannot be read: `appVersion`',
    ]);
  });

  it.each(
    HOSTILE,
  )('createEdgeMiddleware with %s: builds the middleware, which runs next()', async (_n, make) => {
    let middleware: ReturnType<typeof createEdgeMiddleware> | undefined;
    expect(() => {
      middleware = createEdgeMiddleware(make() as never);
    }).not.toThrow();
    const response = new Response('ok');
    await expect(
      middleware?.({ request: new Request('http://x/') } as never, async () => response),
    ).resolves.toBe(response);
  });
});
