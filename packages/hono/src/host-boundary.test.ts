import { describe, expect, it, vi } from 'vitest';
import * as middlewareMod from './middleware';
import { bugseeHono } from './middleware';
import * as setupMod from './setup';

// Hono's `compose` catches whatever a
// middleware throws, assigns it to `c.error` and routes it to `app.onError` — so an SDK fault was laundered
// into an APPLICATION error and returned to the client as 500. Measured against real Hono 4.12.25.
const ctx = (over: Record<string, unknown> = {}) =>
  ({
    req: { header: () => undefined, method: 'GET', path: '/x', routePath: '/x' },
    res: { status: 200 },
    ...over,
  }) as never;

describe('bugseeHono never turns an SDK fault into the response', () => {
  it('runs the next handler when the app-supplied `user` extractor throws', async () => {
    // Needs no SDK bug at all: `(c) => c.req.header('authorization').split(' ')[1]` throws a TypeError on
    // every unauthenticated request, and that used to become a 500.
    const next = vi.fn(async () => {});
    const onError = vi.fn();
    const mw = bugseeHono({
      getClient: () => undefined,
      onError,
      user: () => {
        throw new TypeError('cannot read split of undefined');
      },
    });
    await expect(mw(ctx(), next)).resolves.toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalled();
  });

  it('runs the next handler when reading the request throws', async () => {
    const next = vi.fn(async () => {});
    const mw = bugseeHono({ getClient: () => undefined });
    const hostile = ctx({
      req: {
        get header(): never {
          throw new Error('hostile req');
        },
      },
    });
    await expect(mw(hostile, next)).resolves.toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('does not replace the app’s outcome when the finally-body work throws', async () => {
    const next = vi.fn(async () => {});
    const onError = vi.fn();
    const mw = bugseeHono({ getClient: () => undefined, onError });
    // Defined lazily: spreading an object literal that carries a getter would invoke it while BUILDING the
    // fixture, so the throw would never reach the middleware and the test would prove nothing.
    const c = ctx({ req: { header: () => undefined, method: 'GET', path: '/x' } });
    Object.defineProperty(c, 'res', {
      get(): never {
        throw new Error('hostile res');
      },
    });
    await expect(mw(c, next)).resolves.toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('still propagates the APPLICATION’s own error from next()', async () => {
    const appError = new Error('APP-ERROR');
    const mw = bugseeHono({ getClient: () => undefined });
    const next = vi.fn(async () => {
      throw appError;
    });
    await expect(mw(ctx(), next)).rejects.toThrow(appError);
    expect(next).toHaveBeenCalledTimes(1);
  });
});

// WAVE 2.2 — the enforcement half. The tests above cover the per-request middleware; nothing covered
// BOOTSTRAP, where a throw stops the app starting rather than costing one report.
describe('the host-boundary contract', () => {
  const hostileApp = (): never =>
    new Proxy({} as never, {
      get() {
        return () => {
          throw new Error('host app blew up');
        };
      },
    });

  it('setupHono does not throw out of server bootstrap on a hostile app', () => {
    expect(() => setupMod.setupHono(hostileApp(), {})).not.toThrow();
  });

  it('bugseeHono returns usable middleware and does not throw when built', () => {
    expect(() => middlewareMod.bugseeHono({})).not.toThrow();
  });

  // Round 20 audit: both entries read their OPTIONS argument raw (`options.onError` / `options.getClient` first), so `null`
  // or a revoked Proxy threw out of the app's bootstrap. Read ONCE, guarded now: a hostile argument is ignored, what cannot
  // be read is told once to the readable onError.
  describe('a hostile options argument (round 20)', () => {
    const revoked = (): object => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return proxy;
    };
    const hostile: ReadonlyArray<readonly [string, () => unknown]> = [
      ['null', () => null],
      ['a revoked Proxy', revoked],
      [
        'an own `__proto__` that is a revoked Proxy',
        () => Object.defineProperty({}, '__proto__', { value: revoked(), enumerable: true }),
      ],
      ['a Symbol', () => Symbol('options')],
    ];
    const throwingUser = (onError: () => void): never =>
      Object.defineProperty({ onError, getClient: () => undefined }, 'user', {
        enumerable: true,
        get() {
          throw new Error('hostile user');
        },
      }) as never;
    const messages = (onError: ReturnType<typeof vi.fn>): string[] =>
      onError.mock.calls.map(([e]) => String((e as Error).message));

    it.each(
      hostile,
    )('setupHono with %s: no throw; the middleware is still registered', (_n, make) => {
      const app = { use: vi.fn() };
      expect(() => setupMod.setupHono(app, make() as never)).not.toThrow();
      expect(app.use).toHaveBeenCalledTimes(1);
      expect(typeof app.use.mock.calls[0]?.[0]).toBe('function');
    });

    it.each(
      hostile,
    )('bugseeHono with %s: no throw; the middleware runs the next handler', async (_n, make) => {
      const next = vi.fn(async () => {});
      const mw = middlewareMod.bugseeHono(make() as never);
      await expect(mw(ctx(), next)).resolves.toBeUndefined();
      expect(next).toHaveBeenCalledTimes(1);
    });

    it('setupHono with a throwing option getter: the readable onError is told ONCE naming it', () => {
      const onError = vi.fn();
      setupMod.setupHono({ use: vi.fn() }, throwingUser(onError));
      expect(messages(onError)).toEqual([
        'setupHono: ignoring options that cannot be read: `user`',
      ]);
    });

    it('bugseeHono with a throwing option getter: told ONCE at build, never again per request', async () => {
      const onError = vi.fn();
      const mw = middlewareMod.bugseeHono(throwingUser(onError));
      const next = vi.fn(async () => {});
      await mw(ctx(), next);
      await mw(ctx(), next);
      expect(next).toHaveBeenCalledTimes(2);
      expect(messages(onError)).toEqual([
        'bugseeHono: ignoring options that cannot be read: `user`',
      ]);
    });
  });

  it('covers EVERY host-facing export — adding one without a containment test fails here', () => {
    const owned: Record<string, unknown> = { ...middlewareMod, ...setupMod };
    const functions = Object.keys(owned).filter((n) => typeof owned[n] === 'function');
    const covered = new Set(['setupHono', 'bugseeHono', 'defaultShouldReport', 'requestName']);
    expect(functions.filter((n) => !covered.has(n)).sort()).toEqual([]);
  });
});
