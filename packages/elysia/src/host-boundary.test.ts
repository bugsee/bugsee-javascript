import { describe, expect, it, vi } from 'vitest';
import * as mod_hooks from './hooks';

// WAVE 2.2 — the host-boundary contract for @bugsee/elysia.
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

// Round 20 audit: the entry read its OPTIONS argument raw (`options.onError` first), so `null` or a revoked Proxy threw out
// of the app's bootstrap. Read ONCE, guarded now: a hostile argument is ignored, what cannot be read is told once to the
// readable onError.
const revokedProxy = (): object => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};
const HOSTILE_OPTIONS: ReadonlyArray<readonly [string, () => unknown]> = [
  ['null', () => null],
  ['a revoked Proxy', revokedProxy],
  [
    'an own `__proto__` that is a revoked Proxy',
    () => Object.defineProperty({}, '__proto__', { value: revokedProxy(), enumerable: true }),
  ],
  ['a Symbol', () => Symbol('options')],
];
const elysiaStub = () => ({ onRequest: vi.fn(), onError: vi.fn(), mapResponse: vi.fn() });

describe('the host-boundary contract', () => {
  it('setupElysia does not throw out of server bootstrap on a hostile app', () => {
    expect(() => mod_hooks.setupElysia(hostileApp(), {})).not.toThrow();
  });

  it.each(
    HOSTILE_OPTIONS,
  )('setupElysia with %s as options: no throw; the hooks are still installed', (_n, make) => {
    const app = elysiaStub();
    expect(() => mod_hooks.setupElysia(app as never, make() as never)).not.toThrow();
    expect(app.onRequest).toHaveBeenCalled();
    expect(app.onError).toHaveBeenCalled();
  });

  it('setupElysia with a throwing option getter: that option is ignored, the readable onError is told ONCE naming it', () => {
    const onError = vi.fn();
    const options = Object.defineProperty({ onError }, 'user', {
      enumerable: true,
      get() {
        throw new Error('hostile user');
      },
    });
    mod_hooks.setupElysia(elysiaStub() as never, options as never);
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      'setupElysia: ignoring options that cannot be read: `user`',
    ]);
  });

  it('covers EVERY host-facing export — adding one without a containment test fails here', () => {
    const owned: Record<string, unknown> = { ...mod_hooks };
    const functions = Object.keys(owned).filter((n) => typeof owned[n] === 'function');
    const covered = new Set(['setupElysia', 'codeToStatus', 'isElysiaServerError', 'requestName']);
    expect(functions.filter((n) => !covered.has(n)).sort()).toEqual([]);
  });
});
