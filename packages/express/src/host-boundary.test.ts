import { describe, expect, it, vi } from 'vitest';
import * as mod_middleware from './middleware';
import * as mod_setup from './setup';

// WAVE 2.2 — the host-boundary contract for @bugsee/express.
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
  it('setupExpress does not throw out of server bootstrap on a hostile app', () => {
    expect(() => mod_setup.setupExpress(hostileApp(), {})).not.toThrow();
  });

  it('setupExpressErrorHandler does not throw out of server bootstrap on a hostile app', () => {
    expect(() => mod_setup.setupExpressErrorHandler(hostileApp(), {})).not.toThrow();
  });

  it('requestHandler returns usable middleware and does not throw when built', () => {
    expect(() => mod_middleware.requestHandler({})).not.toThrow();
  });

  it('errorHandler returns usable middleware and does not throw when built', () => {
    expect(() => mod_middleware.errorHandler({})).not.toThrow();
  });

  // Round 20 audit: every entry read its OPTIONS argument raw (`options.onError` first), so `null` or a revoked Proxy threw out of the
  // app's bootstrap. Read ONCE, guarded now: a hostile argument is ignored, what cannot be read is told once to the readable onError.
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
    const app = () => ({ use: vi.fn(), listen: vi.fn() });
    it.each(hostile)('%s: no entry throws; setup still installs its middleware', (_n, make) => {
      const a = app();
      expect(() => mod_setup.setupExpress(a as never, make() as never)).not.toThrow();
      expect(a.use).toHaveBeenCalled();
      const b = app();
      expect(() => mod_setup.setupExpressErrorHandler(b as never, make() as never)).not.toThrow();
      expect(b.use).toHaveBeenCalledTimes(1);
      expect(typeof mod_middleware.requestHandler(make() as never)).toBe('function');
      expect(typeof mod_middleware.errorHandler(make() as never)).toBe('function');
    });

    it.each([
      ['setupExpress', (o: never) => mod_setup.setupExpress(app() as never, o)],
      [
        'setupExpressErrorHandler',
        (o: never) => mod_setup.setupExpressErrorHandler(app() as never, o),
      ],
      ['requestHandler', (o: never) => mod_middleware.requestHandler(o)],
      ['errorHandler', (o: never) => mod_middleware.errorHandler(o)],
    ] as const)('%s with a throwing getter: that option is ignored, the readable onError is told ONCE naming it', (name, run) => {
      const onError = vi.fn();
      const options = Object.defineProperty({ onError }, 'user', {
        enumerable: true,
        get() {
          throw new Error('hostile user');
        },
      });
      run(options as never);
      expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
        `${name}: ignoring options that cannot be read: \`user\``,
      ]);
    });

    // Round 21 (item 1): the options' prototype walk had no bound, so a Proxy whose `getPrototypeOf` answers itself HUNG the app's
    // bootstrap. The trap is a tripwire (past 1 000 calls it throws, which would also end the walk): the count is asserted, not time.
    it.each([
      ['setupExpress', (o: never) => mod_setup.setupExpress(app() as never, o)],
      [
        'setupExpressErrorHandler',
        (o: never) => mod_setup.setupExpressErrorHandler(app() as never, o),
      ],
      ['requestHandler', (o: never) => mod_middleware.requestHandler(o)],
      ['errorHandler', (o: never) => mod_middleware.errorHandler(o)],
    ] as const)('%s with options whose prototype is themselves: returns after a bounded walk, onError told why', (name, run) => {
      const onError = vi.fn();
      let calls = 0;
      const options: object = new Proxy(
        { onError },
        {
          getPrototypeOf() {
            calls += 1;
            if (calls > 1_000) throw new Error('tripwire');
            return options;
          },
        },
      );
      expect(() => run(options as never)).not.toThrow();
      expect(calls).toBeLessThanOrEqual(2);
      expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
        `${name}: ignoring options whose prototype chain cannot be walked (circular, or deeper than 64 levels)`,
      ]);
    });
  });

  it('covers EVERY host-facing export — adding one without a containment test fails here', () => {
    const owned: Record<string, unknown> = { ...mod_middleware, ...mod_setup };
    const functions = Object.keys(owned).filter((n) => typeof owned[n] === 'function');
    const covered = new Set([
      'setupExpress',
      'setupExpressErrorHandler',
      'requestHandler',
      'errorHandler',
    ]);
    expect(functions.filter((n) => !covered.has(n)).sort()).toEqual([]);
  });
});
