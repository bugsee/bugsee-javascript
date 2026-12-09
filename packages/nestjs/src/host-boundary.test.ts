import { describe, expect, it, vi } from 'vitest';
import * as mod_filter from './filter';
import * as mod_interceptor from './interceptor';
import * as mod_middleware from './middleware';
import * as mod_setup from './setup';

// WAVE 2.2 — the host-boundary contract for @bugsee/nestjs.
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
  it('setupNest does not throw out of server bootstrap on a hostile app', () => {
    expect(() => mod_setup.setupNest(hostileApp(), {})).not.toThrow();
  });

  it('createBugseeMiddleware returns usable middleware and does not throw when built', () => {
    expect(() => mod_middleware.createBugseeMiddleware({})).not.toThrow();
  });

  // Round 20 audit: every entry read its OPTIONS argument raw (`options.onError` / `options.getClient` first), so `null` or a
  // revoked Proxy threw out of the app's bootstrap (or out of the DI container building the interceptor / filter). Read ONCE,
  // guarded now: a hostile argument is ignored, what cannot be read is told once to the readable onError.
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
    const nestApp = () => ({
      use: vi.fn(),
      useGlobalInterceptors: vi.fn(),
      useGlobalFilters: vi.fn(),
      getHttpAdapter: vi.fn(),
    });

    it.each(
      hostile,
    )('setupNest with %s: no throw; middleware + interceptor still installed', (_n, make) => {
      const app = nestApp();
      expect(() => mod_setup.setupNest(app as never, make() as never)).not.toThrow();
      expect(app.use).toHaveBeenCalledTimes(1);
      expect(app.useGlobalInterceptors).toHaveBeenCalledTimes(1);
      expect(app.useGlobalInterceptors.mock.calls[0]?.[0]).toBeInstanceOf(
        mod_interceptor.BugseeInterceptor,
      );
    });

    it.each(
      hostile,
    )('createBugseeMiddleware with %s: no throw; the middleware calls next', (_n, make) => {
      const next = vi.fn();
      const mw = mod_middleware.createBugseeMiddleware(make() as never);
      mw({} as never, {} as never, next);
      expect(next).toHaveBeenCalledTimes(1);
    });

    it.each(
      hostile,
    )('BugseeExceptionCaptured with %s: no throw; the decorated catch still runs', (_n, make) => {
      const original = vi.fn(() => 'handled');
      const descriptor = mod_filter.BugseeExceptionCaptured(make() as never)({}, 'catch', {
        value: original,
      } as never) as PropertyDescriptor;
      const host = { switchToHttp: () => ({ getRequest: () => ({}) }) };
      expect((descriptor.value as (e: unknown, h: unknown) => unknown)(new Error('x'), host)).toBe(
        'handled',
      );
      expect(original).toHaveBeenCalledTimes(1);
    });

    it.each(
      hostile,
    )('new BugseeInterceptor / BugseeExceptionFilter with %s: no throw', (_n, make) => {
      expect(new mod_interceptor.BugseeInterceptor(make() as never)).toBeInstanceOf(
        mod_interceptor.BugseeInterceptor,
      );
      expect(new mod_filter.BugseeExceptionFilter(make() as never)).toBeInstanceOf(
        mod_filter.BugseeExceptionFilter,
      );
    });

    it.each([
      ['setupNest', (o: never) => mod_setup.setupNest(nestApp() as never, o)],
      [
        'createBugseeMiddleware',
        (o: never) => mod_middleware.createBugseeMiddleware(o)({} as never, {} as never, () => {}),
      ],
      ['BugseeExceptionCaptured', (o: never) => mod_filter.BugseeExceptionCaptured(o)],
      ['BugseeInterceptor', (o: never) => new mod_interceptor.BugseeInterceptor(o)],
      ['BugseeExceptionFilter', (o: never) => new mod_filter.BugseeExceptionFilter(o)],
    ] as const)('%s with a throwing option getter: the readable onError is told ONCE naming it', (name, run) => {
      const onError = vi.fn();
      run(throwingUser(onError));
      expect(messages(onError)).toEqual([
        `${name}: ignoring options that cannot be read: \`user\``,
      ]);
    });
  });

  it('covers EVERY host-facing export — adding one without a containment test fails here', () => {
    const owned: Record<string, unknown> = { ...mod_middleware, ...mod_setup };
    const functions = Object.keys(owned).filter((n) => typeof owned[n] === 'function');
    const covered = new Set(['setupNest', 'createBugseeMiddleware']);
    expect(functions.filter((n) => !covered.has(n)).sort()).toEqual([]);
  });
});
