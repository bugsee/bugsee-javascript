import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OutgoingRequest } from './request-decorator';
import {
  createTraceparentDecorator,
  type PropagationTarget,
  parseTraceparent,
  type TraceContextSource,
} from './traceparent';

/** The runtime's process, structurally: only what a test listening for an unhandled rejection needs (no Node types here). */
type UnhandledHost = {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
};

/** A macrotask later, through the runtime's timer (no Node or DOM types here). */
const later = (ms: number): Promise<void> =>
  new Promise((resolve) =>
    (globalThis as unknown as { setTimeout: (fn: () => void, ms: number) => unknown }).setTimeout(
      resolve,
      ms,
    ),
  );

const TID = '0123456789abcdef0123456789abcdef'; // 32 hex (16-byte trace id)
const SID = 'aaaaaaaaaaaaaaaa'; // 16 hex (8-byte span id)

const span = (over: Partial<TraceContextSource> = {}): TraceContextSource => ({
  getTraceId: () => TID,
  getSpanId: () => SID,
  isSampled: () => true,
  ...over,
});

const req = (url: string, headers: Record<string, string> = {}): OutgoingRequest => ({
  url,
  method: 'GET',
  headers,
});

afterEach(() => vi.unstubAllGlobals());

describe('createTraceparentDecorator', () => {
  it('an invalid allowlist told to an onError that throws, or that rejects: the decorator is still built, nothing left unhandled', async () => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown): void => void unhandled.push(reason);
    const proc = (globalThis as unknown as { process: UnhandledHost }).process;
    proc.on('unhandledRejection', listen);
    try {
      let told = 0;
      // plain functions: a `vi.fn` would attach its own handlers to the promise it returns
      const sinks = [
        (): void => {
          told++;
          throw new Error('sink throws');
        },
        async (): Promise<void> => {
          told++;
          throw new Error('sink rejects');
        },
      ];
      for (const onError of sinks) {
        expect(() =>
          createTraceparentDecorator({
            getActiveSpan: () => span(),
            origin: 'https://app.test',
            allowlist: [42 as never],
            onError,
          }),
        ).not.toThrow();
      }
      await later(20);
      expect(told).toBe(2);
      expect(unhandled).toEqual([]);
    } finally {
      proc.off('unhandledRejection', listen);
    }
  });

  it('injects a W3C traceparent on a same-origin request (00-traceId-spanId-flags)', () => {
    const d = createTraceparentDecorator({
      getActiveSpan: () => span(),
      origin: 'https://app.test',
    });
    expect(d(req('https://app.test/api/x'))).toEqual({ traceparent: `00-${TID}-${SID}-01` });
  });

  it('treats a relative URL as same-origin (resolved against the app origin)', () => {
    const d = createTraceparentDecorator({
      getActiveSpan: () => span(),
      origin: 'https://app.test',
    });
    expect(d(req('/api/x'))).toEqual({ traceparent: `00-${TID}-${SID}-01` });
  });

  it('does NOT propagate cross-origin by default (no trace-topology leak)', () => {
    const d = createTraceparentDecorator({
      getActiveSpan: () => span(),
      origin: 'https://app.test',
    });
    expect(d(req('https://third-party.test/x'))).toBeUndefined();
  });

  it('propagates cross-origin to a string-allowlisted host', () => {
    const d = createTraceparentDecorator({
      getActiveSpan: () => span(),
      origin: 'https://app.test',
      allowlist: ['api.internal.test'],
    });
    expect(d(req('https://api.internal.test/x'))).toEqual({ traceparent: `00-${TID}-${SID}-01` });
    expect(d(req('https://evil.test/x'))).toBeUndefined(); // not allowlisted
  });

  it('propagates cross-origin to a RegExp-allowlisted host', () => {
    const d = createTraceparentDecorator({
      getActiveSpan: () => span(),
      origin: 'https://app.test',
      allowlist: [/\.internal\.test\//], // matched against the FULL url string
    });
    expect(d(req('https://a.internal.test/x'))).toBeDefined();
    expect(d(req('https://a.public.test/x'))).toBeUndefined();
  });

  describe('URLPattern targets', () => {
    // one corpus, asserted on every path: native instance, native init, and a stand-in global (the engines that differ)
    const corpus: Array<[string, boolean]> = [
      ['https://a.internal.test/api/users', true],
      ['https://internal.test/api/', true],
      ['https://a.internal.test/web/users', false],
      ['https://a.public.test/api/users', false],
      ['https://evilinternal.test/api/x', false], // look-alike host
      ['https://a.internal.test@evil.test/api/x', false], // credentials trick
      ['https://evil.test/?u=https://a.internal.test/api/x', false], // a substring/RegExp would match this
      ['/api/users', false], // relative: absolute-URL guard
      ['::::bad', false],
    ];
    const init = { hostname: '{*.}?internal.test', pathname: '/api/*' };
    const run = (allowlist: PropagationTarget[]): boolean[] => {
      const d = createTraceparentDecorator({
        getActiveSpan: () => span(),
        origin: 'https://app.test',
        allowlist,
        resolveOrigin: () => undefined, // nothing is same-origin: only the allowlist decides
        onError: () => undefined,
      });
      return corpus.map(([u]) => d(req(u)) !== undefined);
    };
    const expected = corpus.map(([, m]) => m);
    const nativeHas = typeof (globalThis as { URLPattern?: unknown }).URLPattern === 'function';

    it.runIf(nativeHas)('a native instance and its init object give identical results', () => {
      const Ctor = (globalThis as unknown as { URLPattern: new (i: unknown) => PropagationTarget })
        .URLPattern;
      expect(run([new Ctor(init)])).toEqual(expected);
      expect(run([init])).toEqual(expected);
    });

    it('a stand-in URLPattern global (init path) gives the same results', () => {
      class Fake {
        pathname = '/api/*';
        constructor(i?: unknown) {
          // the init must reach the constructor untouched
          if (i !== undefined && JSON.stringify(i) !== JSON.stringify(init)) {
            throw new TypeError('init changed');
          }
        }
        test(u: string): boolean {
          const m = /^https:\/\/((?:[^/?#@.]+\.)?internal\.test)(\/api\/.*)$/.exec(u);
          if (m === null) {
            if (!/^[a-z]+:/.test(u)) {
              throw new TypeError('relative');
            }
            return false;
          }
          return true;
        }
        exec(u: string): unknown {
          return this.test(u);
        }
      }
      vi.stubGlobal('URLPattern', Fake);
      expect(run([init])).toEqual(expected);
      expect(run([new Fake()])).toEqual(expected);
    });

    it('where URLPattern is absent an init object is ignored (reported), never a silent allow; other entries still work', () => {
      vi.stubGlobal('URLPattern', undefined);
      const errors: unknown[] = [];
      const d = createTraceparentDecorator({
        getActiveSpan: () => span(),
        origin: 'https://app.test',
        allowlist: [init, 'svc.test'],
        onError: (e) => errors.push(e),
      });
      expect(errors).toHaveLength(1);
      expect(String(errors[0])).toContain('URLPattern');
      expect(d(req('https://a.internal.test/api/x'))).toBeUndefined();
      expect(d(req('https://svc.test/x'))).toBeDefined();
    });

    it('an invalid init (constructor throws) is ignored and reported', () => {
      vi.stubGlobal(
        'URLPattern',
        class {
          constructor() {
            throw new TypeError('bad');
          }
        },
      );
      const errors: unknown[] = [];
      createTraceparentDecorator({
        getActiveSpan: () => span(),
        allowlist: [{ pathname: '(' }],
        onError: (e) => errors.push(e),
      });
      expect(errors).toHaveLength(1);
      expect(String(errors[0])).toContain('URLPattern init');
    });

    it('a look-alike without pathname or exec, and a non-empty array, are not URLPatterns', () => {
      vi.stubGlobal('URLPattern', undefined);
      const errors: unknown[] = [];
      const d = createTraceparentDecorator({
        getActiveSpan: () => span(),
        origin: 'https://app.test',
        resolveOrigin: () => undefined,
        allowlist: [
          { test: () => true, exec: () => null } as never,
          { test: () => true, pathname: '/' } as never, // no exec
          ['x'] as never,
        ],
        onError: (e) => errors.push(e),
      });
      expect(errors).toHaveLength(3);
      expect(d(req('https://anything.test/x'))).toBeUndefined();
    });

    it('an object with an unknown key or a non-string member is rejected, never a match-everything pattern', () => {
      const built: unknown[] = [];
      vi.stubGlobal(
        'URLPattern',
        class {
          constructor(i: unknown) {
            built.push(i);
          }
        },
      );
      const errors: unknown[] = [];
      const d = createTraceparentDecorator({
        getActiveSpan: () => span(),
        origin: 'https://app.test',
        resolveOrigin: () => undefined,
        allowlist: [
          { host: 'a.test' } as never,
          { hostname: 'a.test', extra: 'x' } as never,
          { port: 8080 as never },
        ],
        onError: (e) => errors.push(e),
      });
      expect(built).toEqual([]); // a rejected entry never reaches the constructor
      expect(errors).toHaveLength(3);
      expect(d(req('https://a.test/x'))).toBeUndefined();
    });

    it('an undefined member is rejected (never a wildcard), baseURL is valid, and a hostile accessor is reported, not thrown', () => {
      const seen: unknown[] = [];
      vi.stubGlobal(
        'URLPattern',
        class {
          pathname = '/';
          constructor(i: unknown) {
            seen.push(i);
          }
          test(): boolean {
            return true;
          }
          exec(): unknown {
            return null;
          }
        },
      );
      const errors: unknown[] = [];
      const hostile = Object.defineProperty({}, 'hostname', {
        enumerable: true,
        get() {
          throw new Error('boom');
        },
      });
      const d = createTraceparentDecorator({
        getActiveSpan: () => span(),
        origin: 'https://app.test',
        resolveOrigin: () => undefined,
        allowlist: [
          { hostname: 'a.test', pathname: undefined } as never, // unset env var: would be a wildcard
          { baseURL: 'https://a.test' },
          hostile as never,
        ],
        onError: (e) => errors.push(e),
      });
      expect(seen).toHaveLength(1);
      expect(errors).toHaveLength(2);
      expect(d(req('https://a.test/x'))).toBeDefined();
      expect(
        createTraceparentDecorator({
          getActiveSpan: () => span(),
          allowlist: [{ pathname: undefined } as never],
          onError: (e) => errors.push(e),
        }),
      ).toBeTypeOf('function');
      expect(errors).toHaveLength(3); // all-undefined is not a pattern
    });

    it('a matcher that accepts everything still never matches a relative or unparseable string', () => {
      const all = {
        test: () => true,
        exec: () => null,
        pathname: '/',
      } as unknown as PropagationTarget;
      const d = createTraceparentDecorator({
        getActiveSpan: () => span(),
        origin: 'https://app.test',
        resolveOrigin: () => undefined,
        allowlist: [all],
      });
      expect(d(req('/api/users'))).toBeUndefined();
      expect(d(req('::::bad'))).toBeUndefined();
      expect(d(req('HTTPS://a.test/x'))).toBeDefined();
    });

    it('a matcher that throws is simply no match', () => {
      const bad = {
        test: () => {
          throw new Error('boom');
        },
        exec: () => null,
        pathname: '/',
      } as unknown as PropagationTarget;
      const d = createTraceparentDecorator({
        getActiveSpan: () => span(),
        origin: 'https://app.test',
        resolveOrigin: () => undefined,
        allowlist: [bad, 'ok.test'],
      });
      expect(d(req('https://a.test/x'))).toBeUndefined();
      expect(d(req('https://ok.test/x'))).toBeDefined();
    });

    it('the absolute-URL guard needs a scheme and "://"; scheme-less, protocol-relative and mailto strings never match', () => {
      const all = {
        test: () => true,
        exec: () => null,
        pathname: '/',
      } as unknown as PropagationTarget;
      const d = createTraceparentDecorator({
        getActiveSpan: () => span(),
        origin: 'https://app.test',
        resolveOrigin: () => undefined,
        allowlist: [all],
      });
      for (const u of [
        'a.internal.test/api/x',
        '//a.internal.test/api/x',
        'mailto:a@b.test',
        'x:y',
      ]) {
        expect(d(req(u)), u).toBeUndefined();
      }
      expect(d(req('wss://a.test/x'))).toBeDefined();
    });

    it('a pattern-shaped object is only recognised with test, exec and a STRING pathname', () => {
      vi.stubGlobal('URLPattern', undefined);
      const errors: unknown[] = [];
      createTraceparentDecorator({
        getActiveSpan: () => span(),
        allowlist: [
          { exec: () => null, pathname: '/' } as never, // no test
          { test: () => true, exec: () => null, pathname: 5 } as never,
        ],
        onError: (e) => errors.push(e),
      });
      expect(errors).toHaveLength(2);
    });

    it('an empty-string member (unset env var) is rejected: {port:""} would match every host', () => {
      const built: unknown[] = [];
      vi.stubGlobal(
        'URLPattern',
        class {
          constructor(i: unknown) {
            built.push(i);
          }
        },
      );
      const errors: unknown[] = [];
      createTraceparentDecorator({
        getActiveSpan: () => span(),
        allowlist: [{ port: '' }, { hash: '' }, { hostname: 'a.test', search: '' }],
        onError: (e) => errors.push(e),
      });
      expect(built).toEqual([]);
      expect(errors).toHaveLength(3);
    });

    it('null entries are reported as invalid entries; a relative URL with "://" later never matches', () => {
      const errors: unknown[] = [];
      const all = {
        test: () => true,
        exec: () => null,
        pathname: '/',
      } as unknown as PropagationTarget;
      const d = createTraceparentDecorator({
        getActiveSpan: () => span(),
        origin: 'https://app.test',
        resolveOrigin: () => undefined,
        allowlist: [null as never, all],
        onError: (e) => errors.push(e),
      });
      expect(errors).toHaveLength(1);
      expect(String(errors[0])).toContain('non-empty string members');
      expect(d(req('/r?u=https://a.test/'))).toBeUndefined();
    });

    // a stand-in with native-like component getters and a matcher honouring `*` prefixes, `''` and literals
    const COMPS = [
      'protocol',
      'username',
      'password',
      'hostname',
      'port',
      'pathname',
      'search',
      'hash',
    ];
    const fake = (over: Record<string, string>): Record<string, unknown> => {
      const c: Record<string, string> = {
        ...Object.fromEntries(COMPS.map((k) => [k, '*'])),
        ...over,
      };
      const fit = (pat: string, v: string): boolean =>
        new RegExp(
          `^${pat
            .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
            .replace(/:[a-z]+/g, '[^/.]+')
            .replace(/\*/g, '.*')}$`,
        ).test(v);
      return {
        ...c,
        exec: () => null,
        test: (input: unknown): boolean =>
          typeof input === 'string' ||
          COMPS.every((k) =>
            fit(c[k] as string, ((input as Record<string, string>)[k] ?? '') as string),
          ),
      };
    };
    const errorsFor = (entries: unknown[]): unknown[] => {
      const errors: unknown[] = [];
      createTraceparentDecorator({
        getActiveSpan: () => span(),
        allowlist: entries as PropagationTarget[],
        onError: (e) => errors.push(e),
      });
      return errors;
    };

    it('an instance that accepts an arbitrary scheme+host+path (any spelling) is rejected; one naming a destination is kept', () => {
      const wild = [
        { pathname: '/:p' }, // shallow-only catch-alls: only the shallow probe sees them
        { hostname: ':a.:b' },
        { pathname: '/*/*' },
        { hostname: '*.*.*' },
        { protocol: 'https' },
        { protocol: 'http' },
        { protocol: 'wss' },
        { protocol: 'ws' },
        { protocol: 'https', port: '' },
        {},
        { port: '' },
        { hash: '' },
        { search: '' },
        { pathname: '/*' },
        { pathname: '/*', port: '' },
      ];
      const scoped = [
        { hostname: 'a.test' },
        { pathname: '/api/*' },
        { hostname: 'a.test', port: '' },
        { pathname: '/*', hostname: 'a.test' },
      ];
      const errors = errorsFor([...wild, ...scoped].map((o) => fake(o as Record<string, string>)));
      expect(errors).toHaveLength(wild.length);
      expect(String(errors[0])).toContain('names no destination');
    });

    it('only a strict boolean true from the probe marks a wildcard (truthy non-booleans and undefined are kept)', () => {
      const lax = (ret: unknown): unknown => ({ ...fake({}), test: () => ret });
      expect(errorsFor([lax('yes'), lax(1), lax(undefined)])).toEqual([]);
      expect(errorsFor([lax(true)])).toHaveLength(1);
    });

    it('a throwing probe is not a wildcard; a stand-in without a string hostname is not judged', () => {
      const throwing = {
        ...fake({}),
        test: () => {
          throw new Error('boom');
        },
      };
      expect(
        errorsFor([throwing, { test: () => true, exec: () => null, pathname: '/', hostname: 5 }]),
      ).toEqual([]);
    });

    it('an init dictionary that COMPILES to a match-everything pattern is rejected like the instance', () => {
      vi.stubGlobal(
        'URLPattern',
        class {
          constructor(i: Record<string, string>) {
            Object.assign(this, fake(i));
          }
        },
      );
      expect(
        errorsFor([
          { pathname: '*' },
          { hostname: '*' },
          { pathname: '/*' },
          { pathname: '/api/*' },
        ]),
      ).toHaveLength(3);
    });

    it.runIf(nativeHas)(
      'native: every catch-all spelling is rejected, destination-naming patterns are kept',
      () => {
        const Ctor = (globalThis as unknown as { URLPattern: new (i?: unknown) => unknown })
          .URLPattern;
        const wild: Array<Record<string, string> | undefined> = [
          undefined,
          { hostname: undefined as never },
          { port: '' },
          { hash: '' },
          { hostname: '*?' },
          { hostname: '{*}?' },
          { hostname: '(.*)?' },
          { hostname: '**' },
          { hostname: '(.+)' },
          { hostname: ':x(.*)' },
          { hostname: '*.*' },
          { pathname: '/*' },
          { pathname: '/**' },
          { pathname: '/*?' },
          { pathname: '*/*' },
          { pathname: '/:x(.*)' },
          { search: '**' },
          { hash: '*?' },
          { protocol: 'https' },
          { protocol: 'http{s}?' },
          { protocol: '(https?|wss?)' },
          { pathname: '/*/*' },
          { pathname: '/:p/*' },
          { pathname: '/:p' },
          { hostname: ':a.:b' },
          { hostname: '*.*.*' },
          { protocol: '*?', hostname: '*?', pathname: '/*?' },
        ];
        const scoped = [
          { pathname: '/api/*' },
          { hostname: 'a.test' },
          { hostname: '{*.}?internal.test', pathname: '/api/*' },
          { baseURL: 'https://a.test' },
        ];
        // `new URLPattern(undefined)` throws on Node 24 ("Input must be an object or a string"; Node 26 / Bun accept it): the
        // argument-less form is the portable spelling of "no init".
        const build = (i?: object) => (i === undefined ? new Ctor() : new Ctor(i));
        const errors = errorsFor([...wild, ...scoped].map((i) => build(i)));
        expect(errors).toHaveLength(wild.length);
        // the same entries as init dictionaries behave identically
        const initWild = wild.filter(
          (i): i is Record<string, string> =>
            i !== undefined && !Object.values(i).includes(undefined as never),
        );
        expect(errorsFor([...initWild, ...scoped])).toHaveLength(initWild.length);
      },
    );

    it.runIf(nativeHas)(
      'native: a kept pattern never throws out of the decorator, whatever the request URL is',
      () => {
        const Ctor = (
          globalThis as unknown as { URLPattern: new (i?: unknown) => PropagationTarget }
        ).URLPattern;
        const errors: unknown[] = [];
        const d = createTraceparentDecorator({
          getActiveSpan: () => span(),
          origin: 'https://app.test',
          resolveOrigin: () => undefined, // a relative URL is not same-origin here: only the patterns decide
          allowlist: [new Ctor({ hostname: 'a.test' }), { hostname: 'b.test' }],
          onError: (e) => errors.push(e),
        });
        expect(errors).toHaveLength(0);
        for (const url of ['/relative', '::::', '', 'https://', undefined, null, 42, {}]) {
          expect(() => d(req(url as never))).not.toThrow();
          expect(d(req(url as never))).toBeUndefined();
        }
        expect(d(req('https://a.test/x'))).toBeDefined();
        expect(d(req('https://b.test/x'))).toBeDefined();
        expect(d(req('https://c.test/x'))).toBeUndefined();
      },
    );

    it.runIf(nativeHas)(
      'native: new URLPattern() and {hostname: undefined} instances are rejected',
      () => {
        const Ctor = (
          globalThis as unknown as { URLPattern: new (i?: unknown) => PropagationTarget }
        ).URLPattern;
        const errors: unknown[] = [];
        createTraceparentDecorator({
          getActiveSpan: () => span(),
          allowlist: [
            new Ctor(),
            new Ctor({ hostname: undefined }),
            new Ctor({ hostname: 'a.test' }),
            new Ctor({ port: '' }),
            new Ctor({ hostname: 'a.test', port: '' }),
          ],
          onError: (e) => errors.push(e),
        });
        expect(errors).toHaveLength(3);
      },
    );

    it('with a throwing resolveOrigin, a non-string request URL matches no string / RegExp target and never throws', () => {
      const d = createTraceparentDecorator({
        getActiveSpan: () => span(),
        origin: 'https://app.test',
        resolveOrigin: () => {
          throw new Error('resolver');
        },
        allowlist: ['a.test', /a\.test/],
      });
      for (const url of [undefined, null, 42, {}]) {
        expect(() => d(req(url as never))).not.toThrow();
        expect(d(req(url as never))).toBeUndefined();
      }
      expect(d(req('https://a.test/x'))).toBeDefined();
    });

    it('an allowlist whose array is hostile (revoked proxy, throwing iterator) is reported and ignored, never thrown', () => {
      const revoked = Proxy.revocable([], {});
      revoked.revoke();
      const throwingIterator = ['a.test'];
      Object.defineProperty(throwingIterator, Symbol.iterator, {
        value: () => {
          throw new Error('iterator');
        },
      });
      for (const [allowlist, message] of [
        [revoked.proxy, /must be an array/],
        [throwingIterator, /could not be read/],
      ] as const) {
        const errors: unknown[] = [];
        let d: ReturnType<typeof createTraceparentDecorator> | undefined;
        expect(() => {
          d = createTraceparentDecorator({
            getActiveSpan: () => span(),
            origin: 'https://app.test',
            allowlist: allowlist as never,
            onError: (e) => errors.push(e),
          });
        }).not.toThrow();
        expect(errors).toHaveLength(1);
        expect(String(errors[0])).toMatch(message);
        expect(d?.(req('https://a.test/x'))).toBeUndefined(); // sends to nobody
      }
    });

    it('only a strict boolean true from a custom matcher counts as a match', () => {
      const truthy = {
        test: () => 'yes',
        exec: () => null,
        pathname: '/',
      } as unknown as PropagationTarget;
      const d = createTraceparentDecorator({
        getActiveSpan: () => span(),
        origin: 'https://app.test',
        resolveOrigin: () => undefined,
        allowlist: [truthy],
      });
      expect(d(req('https://a.test/x'))).toBeUndefined();
    });

    it('every URLPatternInit member is accepted when string-valued and reaches the constructor intact', () => {
      const built: unknown[] = [];
      vi.stubGlobal(
        'URLPattern',
        class {
          constructor(i: unknown) {
            built.push(i);
          }
          test(): boolean {
            return true;
          }
        },
      );
      const members = [
        'protocol',
        'username',
        'password',
        'hostname',
        'port',
        'pathname',
        'search',
        'hash',
        'baseURL',
      ];
      const errors: unknown[] = [];
      createTraceparentDecorator({
        getActiveSpan: () => span(),
        allowlist: members.map((m) => ({ [m]: 'x' }) as never),
        onError: (e) => errors.push(e),
      });
      expect(errors).toEqual([]);
      expect(built).toEqual(members.map((m) => ({ [m]: 'x' })));
    });

    it('an empty object or array entry is still rejected, and strings/RegExps keep their semantics', () => {
      const built: unknown[] = [];
      vi.stubGlobal(
        'URLPattern',
        class {
          constructor(i: unknown) {
            built.push(i);
          }
        },
      );
      const errors: unknown[] = [];
      const d = createTraceparentDecorator({
        getActiveSpan: () => span(),
        origin: 'https://app.test',
        allowlist: [{}, [] as never, 'a.test', /b\.test/g],
        onError: (e) => errors.push(e),
      });
      expect(built).toEqual([]); // a rejected entry never reaches the constructor
      expect(errors).toHaveLength(2);
      expect(d(req('https://a.test/x'))).toBeDefined();
      expect(d(req('https://b.test/x'))).toBeDefined();
      expect(d(req('https://b.test/x'))).toBeDefined(); // /g stripped: no alternation
    });
  });

  it('sets the sampled flag from the active transaction (unsampled → 00)', () => {
    const d = createTraceparentDecorator({
      getActiveSpan: () => span({ isSampled: () => false }),
      origin: 'https://app.test',
    });
    expect(d(req('https://app.test/x'))).toEqual({ traceparent: `00-${TID}-${SID}-00` });
  });

  it('defaults the flag to sampled (01) when the source has no isSampled()', () => {
    const d = createTraceparentDecorator({
      getActiveSpan: () => ({ getTraceId: () => TID, getSpanId: () => SID }),
      origin: 'https://app.test',
    });
    expect(d(req('https://app.test/x'))).toEqual({ traceparent: `00-${TID}-${SID}-01` });
  });

  it('emits nothing when there is no active trace', () => {
    const d = createTraceparentDecorator({
      getActiveSpan: () => undefined,
      origin: 'https://app.test',
    });
    expect(d(req('https://app.test/x'))).toBeUndefined();
  });

  it('does NOT override an existing traceparent (respects an upstream trace context)', () => {
    const d = createTraceparentDecorator({
      getActiveSpan: () => span(),
      origin: 'https://app.test',
    });
    expect(d(req('https://app.test/x', { TraceParent: 'existing' }))).toBeUndefined(); // case-insensitive
  });

  it('with no app origin (e.g. node), propagates ONLY to allowlisted URLs', () => {
    const sameOriginUnknown = createTraceparentDecorator({
      getActiveSpan: () => span(),
      origin: undefined,
      allowlist: ['svc.internal'],
    });
    expect(sameOriginUnknown(req('https://svc.internal/x'))).toBeDefined();
    expect(sameOriginUnknown(req('https://anything.else/x'))).toBeUndefined();
  });

  it('the default resolver treats a URL it cannot parse as cross-origin (the URL ctor throws)', () => {
    vi.stubGlobal(
      'URL',
      class {
        constructor() {
          throw new Error('parse failure');
        }
      },
    );
    // No injected resolveOrigin → the default uses the (now throwing) global URL.
    const d = createTraceparentDecorator({
      getActiveSpan: () => span(),
      origin: 'https://app.test',
    });
    expect(d(req('https://app.test/x'))).toBeUndefined(); // throws → not same-origin, not allowlisted
  });

  it('falls back to cross-origin when the global URL constructor is unavailable', () => {
    vi.stubGlobal('URL', undefined);
    const d = createTraceparentDecorator({
      getActiveSpan: () => span(),
      origin: 'https://app.test',
      allowlist: ['app.test'],
    });
    expect(d(req('https://app.test/x'))).toBeDefined(); // same-origin undeterminable → allowlist matches
    expect(d(req('https://other.test/x'))).toBeUndefined();
  });

  it('treats an unparseable URL as cross-origin (allowlist only)', () => {
    const calls: string[] = [];
    const d = createTraceparentDecorator({
      getActiveSpan: () => span(),
      origin: 'https://app.test',
      resolveOrigin: (url) => {
        calls.push(url);
        return undefined; // simulate a parse failure
      },
    });
    expect(d(req('::::bad'))).toBeUndefined(); // unparseable + not allowlisted → no propagation
    expect(calls).toContain('::::bad');
  });
});

describe('parseTraceparent (inbound W3C continuation)', () => {
  it('parses a valid sampled traceparent', () => {
    expect(parseTraceparent(`00-${TID}-${SID}-01`)).toEqual({
      traceId: TID,
      spanId: SID,
      sampled: true,
    });
  });

  it('reads the sampled flag from the low bit', () => {
    expect(parseTraceparent(`00-${TID}-${SID}-00`)?.sampled).toBe(false);
    expect(parseTraceparent(`00-${TID}-${SID}-01`)?.sampled).toBe(true);
    expect(parseTraceparent(`00-${TID}-${SID}-03`)?.sampled).toBe(true); // bit 0 set
    expect(parseTraceparent(`00-${TID}-${SID}-02`)?.sampled).toBe(false); // bit 0 clear
  });

  it('normalizes uppercase hex and surrounding whitespace', () => {
    expect(parseTraceparent(`  00-${TID.toUpperCase()}-${SID.toUpperCase()}-01 `)).toEqual({
      traceId: TID,
      spanId: SID,
      sampled: true,
    });
  });

  it('tolerates a future version with extra fields (parses the first four)', () => {
    expect(parseTraceparent(`01-${TID}-${SID}-01-extra`)).toEqual({
      traceId: TID,
      spanId: SID,
      sampled: true,
    });
  });

  it('rejects non-string / empty / malformed input', () => {
    expect(parseTraceparent(undefined)).toBeUndefined();
    expect(parseTraceparent('')).toBeUndefined();
    expect(parseTraceparent('not-a-traceparent')).toBeUndefined();
    expect(parseTraceparent(`00-${TID}-${SID}`)).toBeUndefined(); // too few fields
  });

  it('rejects the forbidden version ff', () => {
    expect(parseTraceparent(`ff-${TID}-${SID}-01`)).toBeUndefined();
  });

  it('rejects all-zero or wrong-length trace/span ids', () => {
    expect(parseTraceparent(`00-${'0'.repeat(32)}-${SID}-01`)).toBeUndefined(); // zero trace id
    expect(parseTraceparent(`00-${TID}-${'0'.repeat(16)}-01`)).toBeUndefined(); // zero span id
    expect(parseTraceparent(`00-${TID.slice(0, 31)}-${SID}-01`)).toBeUndefined(); // short trace id
    expect(parseTraceparent(`00-${TID}-${SID}a-01`)).toBeUndefined(); // long span id
    expect(parseTraceparent(`00-${TID}-${SID}-1`)).toBeUndefined(); // 1-char flags
    expect(parseTraceparent(`00-zzzz...-${SID}-01`)).toBeUndefined(); // non-hex
  });
});

describe('createTraceparentDecorator — bugsee tracestate', () => {
  it('emits a bugsee= tracestate entry alongside traceparent when a bugsee state is supplied', () => {
    const d = createTraceparentDecorator({
      getActiveSpan: () => span(),
      origin: 'https://app.test',
      getBugseeState: () => ({ record: true, sessionId: 'sess9' }),
    });
    expect(d(req('https://app.test/api/x'))).toEqual({
      traceparent: `00-${TID}-${SID}-01`,
      tracestate: 'bugsee=r1:ssess9',
    });
  });

  it('adds no tracestate when no bugsee state is supplied (back-compat) or it is empty', () => {
    const noFactory = createTraceparentDecorator({
      getActiveSpan: () => span(),
      origin: 'https://app.test',
    });
    expect(noFactory(req('https://app.test/x'))).toEqual({ traceparent: `00-${TID}-${SID}-01` });

    const emptyState = createTraceparentDecorator({
      getActiveSpan: () => span(),
      origin: 'https://app.test',
      getBugseeState: () => ({}), // encodes to '' → no tracestate
    });
    expect(emptyState(req('https://app.test/x'))).toEqual({ traceparent: `00-${TID}-${SID}-01` });
  });

  it('sets the bugsee entry on an EXISTING outgoing tracestate, preserving other vendors (front)', () => {
    const d = createTraceparentDecorator({
      getActiveSpan: () => span(),
      origin: 'https://app.test',
      getBugseeState: () => ({ record: false }),
    });
    const out = d(req('https://app.test/x', { tracestate: 'other=keep,bugsee=stale' }));
    expect(out).toEqual({
      traceparent: `00-${TID}-${SID}-01`,
      tracestate: 'bugsee=r0,other=keep', // ours refreshed + moved to front, stale dropped, other kept
    });
  });

  it('does not propagate (incl. tracestate) when an upstream traceparent is already present', () => {
    const d = createTraceparentDecorator({
      getActiveSpan: () => span(),
      origin: 'https://app.test',
      getBugseeState: () => ({ record: true, sessionId: 'x' }),
    });
    expect(d(req('https://app.test/x', { traceparent: `00-${TID}-${SID}-01` }))).toBeUndefined();
  });
});
