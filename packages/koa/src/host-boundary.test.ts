import { describe, expect, it, vi } from 'vitest';
import * as mod_middleware from './middleware';
import * as mod_setup from './setup';

// WAVE 2.2 — the host-boundary contract for @bugsee/koa.
//
// The rule: every host-facing entry point is wrapped, so an SDK-internal failure never becomes
// the application's failure. Enforced here rather than re-derived, because the review found it applied where
// someone remembered and skipped where they did not — and the same file found real defects in every frontend
// adapter it was added to.
//
// The seam that matters most for a backend adapter is `setup*`: it runs at SERVER BOOTSTRAP, so a throw
// there does not cost one report, it stops the application starting at all. The app/server object it walks
// is entirely host-supplied.
//
// Two halves: CONTAINMENT (drive every entry with a hostile host object), and COMPLETENESS (enumerate the
// exported surface so a new export without a containment test fails this file by name).

/** A host app/server whose every method throws — the framework misbehaving, or a version we mis-guessed. */
const hostileApp = (): never =>
  new Proxy({} as never, {
    get() {
      return () => {
        throw new Error('host app blew up');
      };
    },
  });

describe('the host-boundary contract', () => {
  it('setupKoa does not throw out of server bootstrap on a hostile app', () => {
    expect(() => mod_setup.setupKoa(hostileApp(), {})).not.toThrow();
  });

  it('bugseeKoa returns usable middleware and does not throw when built', () => {
    expect(() => mod_middleware.bugseeKoa({})).not.toThrow();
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
    const koaCtx = () =>
      ({ headers: {}, method: 'GET', url: '/x', path: '/x', status: 200 }) as never;

    it.each(
      hostile,
    )('setupKoa with %s: no throw; the middleware is still registered', (_n, make) => {
      const app = { use: vi.fn() };
      expect(() => mod_setup.setupKoa(app, make() as never)).not.toThrow();
      expect(app.use).toHaveBeenCalledTimes(1);
      expect(typeof app.use.mock.calls[0]?.[0]).toBe('function');
    });

    it.each(
      hostile,
    )('bugseeKoa with %s: no throw; the middleware runs the next handler', async (_n, make) => {
      const next = vi.fn(async () => {});
      const mw = mod_middleware.bugseeKoa(make() as never);
      await expect(mw(koaCtx(), next)).resolves.toBeUndefined();
      expect(next).toHaveBeenCalledTimes(1);
    });

    it('setupKoa with a throwing option getter: the readable onError is told ONCE naming it', () => {
      const onError = vi.fn();
      mod_setup.setupKoa({ use: vi.fn() }, throwingUser(onError));
      expect(messages(onError)).toEqual(['setupKoa: ignoring options that cannot be read: `user`']);
    });

    it('bugseeKoa with a throwing option getter: told ONCE at build, never again per request', async () => {
      const onError = vi.fn();
      const mw = mod_middleware.bugseeKoa(throwingUser(onError));
      const next = vi.fn(async () => {});
      await mw(koaCtx(), next);
      await mw(koaCtx(), next);
      expect(next).toHaveBeenCalledTimes(2);
      expect(messages(onError)).toEqual([
        'bugseeKoa: ignoring options that cannot be read: `user`',
      ]);
    });
  });

  it('covers EVERY host-facing export — adding one without a containment test fails here', () => {
    const owned: Record<string, unknown> = { ...mod_middleware, ...mod_setup };
    const functions = Object.keys(owned).filter((n) => typeof owned[n] === 'function');
    const covered = new Set([
      'setupKoa',
      'bugseeKoa',
      'defaultShouldReport',
      'httpErrorStatus',
      'requestName',
    ]);
    expect(functions.filter((n) => !covered.has(n)).sort()).toEqual([]);
  });
});
