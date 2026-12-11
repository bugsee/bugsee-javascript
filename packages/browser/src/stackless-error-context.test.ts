import { buildCrashJson } from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import { nsNotInitialized } from './firefox-exception.test-helper';
import { parseStack } from './stack';
import {
  createStacklessFrameEnricher,
  describeStacklessContext,
  detectModuleLoadFailure,
  engineLocationFrame,
  IMPORT_FRAME_FUNCTION,
  INFERRED_IMPORT_FRAME_FUNCTION,
  type StacklessEnv,
  stacklessFrames,
  UNKNOWN_MODULE,
} from './stackless-error-context';

const ORIGIN = 'https://app.example.com';

function entry(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    initiatorType: 'script',
    startTime: 0,
    responseEnd: 900,
    transferSize: 500,
    encodedBodySize: 300,
    decodedBodySize: 900,
    ...overrides,
  };
}

const FAILED = { transferSize: 0, encodedBodySize: 0, decodedBodySize: 0 };

function env(entries: Record<string, unknown>[], extra: Partial<StacklessEnv> = {}): StacklessEnv {
  return {
    performance: { getEntriesByType: () => entries, now: () => 1000 },
    location: {
      href: `${ORIGIN}/#/apps/9?x=1`,
      origin: ORIGIN,
      pathname: '/',
      hash: '#/apps/9?x=1',
    },
    navigator: { onLine: true },
    ...extra,
  };
}

const safari = () => new TypeError('Importing a module script failed.');

describe('detectModuleLoadFailure', () => {
  it('is undefined for an ordinary error', () => {
    expect(detectModuleLoadFailure(new Error('boom'), env([]))).toBeUndefined();
    expect(detectModuleLoadFailure('Importing a module script failed.', env([]))).toBeUndefined();
    expect(detectModuleLoadFailure(null, env([]))).toBeUndefined();
  });

  it('reads the module from Chrome and Firefox messages', () => {
    const chrome = new TypeError(
      `Failed to fetch dynamically imported module: ${ORIGIN}/chunk-AAA.js?token=secret`,
    );
    const firefox = new TypeError(
      `error loading dynamically imported module: ${ORIGIN}/chunk-BBB.js`,
    );
    expect(detectModuleLoadFailure(chrome, env([]))?.failedUrl).toContain(`${ORIGIN}/chunk-AAA.js`);
    expect(detectModuleLoadFailure(chrome, env([]))?.failedUrl).not.toContain('secret');
    expect(detectModuleLoadFailure(chrome, env([]))?.source).toBe('message');
    expect(detectModuleLoadFailure(firefox, env([]))?.failedUrl).toBe(`${ORIGIN}/chunk-BBB.js`);
  });

  it("infers Safari's nameless failure from the newest zero-size same-origin script", () => {
    const entries = [
      entry(`${ORIGIN}/main.js`),
      entry(`${ORIGIN}/chunk-OLD.js`, FAILED),
      entry(`${ORIGIN}/chunk-LAZY.js`, FAILED),
    ];
    const failure = detectModuleLoadFailure(safari(), env(entries));
    expect(failure?.failedUrl).toBe(`${ORIGIN}/chunk-LAZY.js`);
    expect(failure?.source).toBe('timing');
    expect(failure?.recentScripts).toEqual([`${ORIGIN}/main.js`]);
  });

  it('does not blame a cross-origin script, whose sizes are zero without Timing-Allow-Origin', () => {
    const failure = detectModuleLoadFailure(
      safari(),
      env([entry('https://cdn.other.com/lib.js', FAILED)]),
    );
    expect(failure?.failedUrl).toBeUndefined();
  });

  it('trusts responseStatus over sizes, for any origin', () => {
    const failure = detectModuleLoadFailure(
      safari(),
      env([entry('https://cdn.other.com/lib.js', { responseStatus: 404 })]),
    );
    expect(failure?.failedUrl).toBe('https://cdn.other.com/lib.js');
    const ok = detectModuleLoadFailure(
      safari(),
      env([entry(`${ORIGIN}/ok.js`, { ...FAILED, responseStatus: 200 })]),
    );
    expect(ok?.failedUrl).toBeUndefined();
    expect(ok?.recentScripts).toEqual([`${ORIGIN}/ok.js`]);
  });

  it('ignores a stale failed entry', () => {
    const failure = detectModuleLoadFailure(
      safari(),
      env([entry(`${ORIGIN}/old.js`, { ...FAILED, responseEnd: 1 })], {
        performance: {
          getEntriesByType: () => [entry(`${ORIGIN}/old.js`, { ...FAILED, responseEnd: 1 })],
          now: () => 600_000,
        },
      }),
    );
    expect(failure?.failedUrl).toBeUndefined();
  });

  it('survives a performance API that throws', () => {
    const throwing: StacklessEnv = {
      performance: {
        getEntriesByType: () => {
          throw new Error('nope');
        },
        now: () => {
          throw new Error('nope');
        },
      },
    };
    expect(detectModuleLoadFailure(safari(), throwing)).toEqual({ recentScripts: [] });
  });
});

describe('stacklessFrames', () => {
  it('marks a frame whose module was inferred from resource timing, so a guess is not shown as fact', () => {
    const frames = stacklessFrames(safari(), env([entry(`${ORIGIN}/chunk-LAZY.js`, FAILED)]));
    expect(frames).toEqual([
      { function: INFERRED_IMPORT_FRAME_FUNCTION, file: `${ORIGIN}/chunk-LAZY.js` },
    ]);
    expect(INFERRED_IMPORT_FRAME_FUNCTION).not.toBe(IMPORT_FRAME_FUNCTION);
  });

  it('keeps the plain frame function when the message itself names the module', () => {
    const named = new TypeError(
      `Failed to fetch dynamically imported module: ${ORIGIN}/chunk-NAMED.js`,
    );
    expect(stacklessFrames(named, env([entry(`${ORIGIN}/other.js`, FAILED)]))).toEqual([
      { function: IMPORT_FRAME_FUNCTION, file: `${ORIGIN}/chunk-NAMED.js` },
    ]);
  });

  it('uses one fixed placeholder when the module is unknown, so occurrences group', () => {
    expect(stacklessFrames(safari(), env([]))).toEqual([
      { function: IMPORT_FRAME_FUNCTION, file: UNKNOWN_MODULE },
    ]);
  });

  it("turns JavaScriptCore's sourceURL/line/column into a frame", () => {
    const error = Object.assign(new SyntaxError('Unexpected token'), {
      sourceURL: `${ORIGIN}/chunks/x.js`,
      line: 3,
      column: 9,
    });
    expect(engineLocationFrame(error)).toMatchObject({
      file: `${ORIGIN}/chunks/x.js`,
      line: 3,
      column: 9,
    });
    expect(stacklessFrames(error, env([]))).toHaveLength(1);
  });

  it('adds nothing for an ordinary stackless error', () => {
    expect(stacklessFrames(new Error('x'), env([]))).toEqual([]);
  });

  it("uses Firefox's own fileName / lineNumber / columnNumber of an Error", () => {
    const error = Object.assign(new Error('x'), {
      fileName: `${ORIGIN}/chunks/y.js?v=2`,
      lineNumber: 40,
      columnNumber: 3,
    });
    expect(engineLocationFrame(error)).toEqual({
      file: `${ORIGIN}/chunks/y.js?v=2`,
      line: 40,
      column: 3,
    });
    expect(stacklessFrames(error, env([]))).toHaveLength(1);
  });

  it("uses a Firefox XPCOM Exception's filename / lineNumber / columnNumber (prototype accessors)", () => {
    expect(engineLocationFrame(nsNotInitialized())).toEqual({
      file: 'https://cdn.vendor.test/widget.js?v=93',
      line: 12,
      column: 7,
    });
    expect(engineLocationFrame(nsNotInitialized({ columnNumber: undefined }))).toEqual({
      file: 'https://cdn.vendor.test/widget.js?v=93',
      line: 12,
      column: 0,
    });
  });

  it('JavaScriptCore fields win over the Firefox ones; an absent line or an empty file is no location', () => {
    const both = Object.assign(new Error('x'), {
      sourceURL: `${ORIGIN}/jsc.js`,
      line: 1,
      fileName: `${ORIGIN}/ff.js`,
      lineNumber: 2,
    });
    expect(engineLocationFrame(both)?.file).toBe(`${ORIGIN}/jsc.js`);
    // Firefox reports `''` / 0 for an exception raised by native code: that names nothing.
    expect(engineLocationFrame(nsNotInitialized({ filename: '', lineNumber: 0 }))).toBeUndefined();
    expect(engineLocationFrame(nsNotInitialized({ lineNumber: 0 }))).toBeUndefined();
    expect(engineLocationFrame(nsNotInitialized({ filename: '', lineNumber: 5 }))).toBeUndefined();
    // An empty `fileName` does not hide a usable `filename`.
    const err = (fields: Record<string, unknown>) => Object.assign(new Error('x'), fields);
    expect(
      engineLocationFrame(err({ fileName: '', filename: `${ORIGIN}/b.js`, lineNumber: 5 })),
    ).toEqual({ file: `${ORIGIN}/b.js`, line: 5 });
    expect(
      engineLocationFrame(err({ fileName: `${ORIGIN}/a.js`, lineNumber: '3' })),
    ).toBeUndefined();
    expect(
      engineLocationFrame(err({ fileName: `${ORIGIN}/a.js`, lineNumber: Number.NaN })),
    ).toBeUndefined();
    expect(
      engineLocationFrame(err({ fileName: `${ORIGIN}/a.js`, lineNumber: 3, columnNumber: '9' })),
    ).toEqual({ file: `${ORIGIN}/a.js`, line: 3 });
  });

  describe('only an ENGINE error carries an engine location: never an application object that merely has those fields', () => {
    it('a plain object with Firefox-named fields (an app row, a parsed file record) is no location', () => {
      const row = {
        message: 'bad row',
        fileName: 'secret-customers.csv',
        lineNumber: 3,
        columnNumber: 1,
      };
      expect(engineLocationFrame(row)).toBeUndefined();
      expect(engineLocationFrame({ filename: 'payroll-2026.xlsx', lineNumber: 7 })).toBeUndefined();
      expect(stacklessFrames(row, env([]))).toEqual([]);
    });

    it('a plain object with JavaScriptCore-named fields is no location either', () => {
      expect(engineLocationFrame({ sourceURL: 'secret.csv', line: 3, column: 1 })).toBeUndefined();
    });

    it('an application class instance (not an Error) is no location; nor is an error-LIKE plain object', () => {
      class Row {
        fileName = 'secret-customers.csv';
        lineNumber = 3;
      }
      expect(engineLocationFrame(new Row())).toBeUndefined();
      // `message` + `stack` strings make a value error-LIKE for summaries, but it is still not the engine's error.
      expect(
        engineLocationFrame({ message: 'm', stack: '', fileName: 'secret.csv', lineNumber: 2 }),
      ).toBeUndefined();
    });

    it('a DOMException carries one (the engine raised it)', () => {
      const dom = Object.assign(new DOMException('denied', 'NotAllowedError'), {
        fileName: `${ORIGIN}/d.js`,
        lineNumber: 4,
      });
      expect(engineLocationFrame(dom)).toEqual({ file: `${ORIGIN}/d.js`, line: 4 });
    });

    it('an Error subclass and an Error of another realm carry one', () => {
      class AppError extends Error {}
      const sub = Object.assign(new AppError('x'), { fileName: `${ORIGIN}/s.js`, lineNumber: 1 });
      expect(engineLocationFrame(sub)).toEqual({ file: `${ORIGIN}/s.js`, line: 1 });
      // Another realm: not `instanceof Error` here, but tagged `[object Error]` by its engine (no `Symbol.toStringTag` of its own).
      // (stood in for by a native Error detached from this realm's prototype: same engine tag, not `instanceof Error`)
      const foreign = Object.assign(Object.setPrototypeOf(new Error('x'), null) as object, {
        fileName: `${ORIGIN}/f.js`,
        lineNumber: 2,
      });
      expect(foreign instanceof Error).toBe(false);
      expect(engineLocationFrame(foreign)).toEqual({ file: `${ORIGIN}/f.js`, line: 2 });
    });

    it.each([
      'Error',
      'DOMException',
      'Exception',
    ])('an application object that only SAYS %s (its own Symbol.toStringTag) is no location', (tag) => {
      const spoof = {
        [Symbol.toStringTag]: tag,
        message: 'bad row',
        fileName: 'payroll-2026.xlsx',
        filename: 'payroll-2026.xlsx',
        lineNumber: 12,
        sourceURL: 'payroll-2026.xlsx',
        line: 12,
      };
      expect(Object.prototype.toString.call(spoof)).toBe(`[object ${tag}]`);
      expect(engineLocationFrame(spoof)).toBeUndefined();
      expect(stacklessFrames(spoof, env([]))).toEqual([]);
    });
  });

  it.each([
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])('a JavaScriptCore line of %s is no location (native code answers 0)', (line) => {
    const error = Object.assign(new Error('x'), { sourceURL: `${ORIGIN}/jsc.js`, line, column: 1 });
    expect(engineLocationFrame(error)).toBeUndefined();
  });

  it.each([
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])('a column of %s is left out, the line kept', (column) => {
    const jsc = Object.assign(new Error('x'), { sourceURL: `${ORIGIN}/jsc.js`, line: 3, column });
    expect(engineLocationFrame(jsc)).toEqual({ file: `${ORIGIN}/jsc.js`, line: 3 });
    const ff = Object.assign(new Error('x'), {
      fileName: `${ORIGIN}/ff.js`,
      lineNumber: 4,
      columnNumber: column,
    });
    expect(engineLocationFrame(ff)).toEqual({ file: `${ORIGIN}/ff.js`, line: 4 });
  });

  it('a revoked proxy (its tag cannot be read) is no location, never a throw', () => {
    const { proxy, revoke } = Proxy.revocable(new Error('x'), {});
    revoke();
    expect(engineLocationFrame(proxy)).toBeUndefined();
  });

  it('a throwing location getter yields no frame, never a throw', () => {
    const hostile = Object.defineProperty(new Error('x'), 'fileName', {
      get() {
        throw new Error('hostile');
      },
    });
    expect(stacklessFrames(hostile, env([]))).toEqual([]);
  });
});

describe('createStacklessFrameEnricher', () => {
  const enrich = createStacklessFrameEnricher(env([entry(`${ORIGIN}/chunk-LAZY.js`, FAILED)]));

  it('leaves a real stack alone', () => {
    const real = [{ file: 'a.js', line: 1, column: 1 }];
    expect(enrich(safari(), real)).toBe(real);
  });

  it('fills an empty stack', () => {
    expect(enrich(safari(), [])).toHaveLength(1);
  });

  it('keeps an empty stack empty when there is nothing to add', () => {
    const empty: never[] = [];
    expect(enrich(new Error('x'), empty)).toBe(empty);
  });
});

describe('describeStacklessContext', () => {
  it('names the module, page, connectivity and recent scripts', () => {
    const text = describeStacklessContext(
      safari(),
      env([entry(`${ORIGIN}/main.js`), entry(`${ORIGIN}/chunk-LAZY.js`, FAILED)], {
        navigator: { onLine: false },
      }),
    );
    expect(text).toBe(
      [
        `Failed module: ${ORIGIN}/chunk-LAZY.js (inferred from resource timing)`,
        `Page: ${ORIGIN}/#/apps/9`,
        'Online: false',
        'Recently loaded scripts (newest last):',
        `  ${ORIGIN}/main.js`,
      ].join('\n'),
    );
  });

  it('says so when the browser did not name the module', () => {
    expect(describeStacklessContext(safari(), env([]))).toContain(
      'Failed module: unknown (the browser did not name it)',
    );
  });

  it('is undefined for anything that is not a failed import', () => {
    expect(describeStacklessContext(new Error('x'), env([]))).toBeUndefined();
  });
});

describe('hostile inputs never throw', () => {
  const hostile = (): unknown =>
    Object.defineProperty({}, 'message', {
      get() {
        throw new Error('getter');
      },
    });

  it('treats a same-origin responseStatus 0 as a failed fetch, a cross-origin one as unknown (an opaque success reports it too)', () => {
    const same = detectModuleLoadFailure(
      safari(),
      env([entry(`${ORIGIN}/lazy.js`, { responseStatus: 0, transferSize: 10 })]),
    );
    expect(same?.failedUrl).toBe(`${ORIGIN}/lazy.js`);
    const cross = detectModuleLoadFailure(
      safari(),
      env([entry('https://cdn.other.com/lib.js', { responseStatus: 0 })]),
    );
    expect(cross?.failedUrl).toBeUndefined();
    expect(cross?.recentScripts).toEqual(['https://cdn.other.com/lib.js']);
  });

  it('still trusts an explicit 4xx from another origin', () => {
    const failure = detectModuleLoadFailure(
      safari(),
      env([entry('https://cdn.other.com/gone.js', { responseStatus: 404 })]),
    );
    expect(failure?.failedUrl).toBe('https://cdn.other.com/gone.js');
  });

  it('names the failure that ended last, not the request that started last', () => {
    const failure = detectModuleLoadFailure(
      safari(),
      env([
        entry(`${ORIGIN}/a.js`, { ...FAILED, startTime: 0, responseEnd: 990 }),
        entry(`${ORIGIN}/b.js`, { ...FAILED, startTime: 100, responseEnd: 200 }),
      ]),
    );
    expect(failure?.failedUrl).toBe(`${ORIGIN}/a.js`);
  });

  it('does not name a failure older than ten seconds', () => {
    const failure = detectModuleLoadFailure(
      safari(),
      env([entry(`${ORIGIN}/old.js`, { ...FAILED, responseEnd: 1 })], {
        performance: {
          getEntriesByType: () => [entry(`${ORIGIN}/old.js`, { ...FAILED, responseEnd: 1 })],
          now: () => 20_000,
        },
      }),
    );
    expect(failure?.failedUrl).toBeUndefined();
  });

  it('keeps a hash route but never a fragment that carries a credential', () => {
    const at = (hash: string) =>
      describeStacklessContext(
        safari(),
        env([], {
          location: { href: '', origin: ORIGIN, pathname: '/auth/callback', hash },
        }),
      );
    expect(at('#/apps/9')).toContain(`Page: ${ORIGIN}/auth/callback#/apps/9`);
    const leaked = at('#access_token=eyJSECRET&refresh_token=r&token_type=bearer');
    expect(leaked).toContain(`Page: ${ORIGIN}/auth/callback`);
    expect(leaked).not.toContain('SECRET');
    expect(leaked).not.toContain('access_token');
  });

  it('redacts a `;key=` / `;code=` matrix parameter in the page path', () => {
    const out = describeStacklessContext(
      safari(),
      env([], {
        location: {
          href: '',
          origin: ORIGIN,
          pathname: '/app;key=SECRET1;code=SECRET2/x',
          hash: '',
        },
      }),
    );
    expect(out).toContain(`Page: ${ORIGIN}/app;key=%3Credacted%3E;code=%3Credacted%3E/x`);
    expect(out).not.toContain('SECRET');
  });

  it('survives global getters that throw while the environment is acquired', () => {
    const keys = ['performance', 'location', 'navigator'] as const;
    const saved = keys.map((k) => Object.getOwnPropertyDescriptor(globalThis, k));
    try {
      for (const k of keys) {
        Object.defineProperty(globalThis, k, {
          configurable: true,
          get() {
            throw new Error('hostile');
          },
        });
      }
      expect(() => stacklessFrames(safari())).not.toThrow();
      expect(describeStacklessContext(safari())).toContain('Failed module: unknown');
    } finally {
      keys.forEach((k, i) => {
        const descriptor = saved[i];
        if (descriptor === undefined) Reflect.deleteProperty(globalThis, k);
        else Object.defineProperty(globalThis, k, descriptor);
      });
    }
  });

  it('survives a message getter that throws', () => {
    expect(stacklessFrames(hostile(), env([]))).toEqual([]);
    expect(describeStacklessContext(hostile(), env([]))).toBeUndefined();
  });

  it('leaves the page out when location cannot be read', () => {
    const location = Object.defineProperty({ href: '', origin: ORIGIN, pathname: '/' }, 'hash', {
      get() {
        throw new Error('getter');
      },
    }) as StacklessEnv['location'];
    const text = describeStacklessContext(safari(), env([], { location }));
    expect(text).toContain('Failed module: unknown');
    expect(text).not.toContain('Page:');
  });
});

describe("the application's own data never becomes a frame (the whole crash.json)", () => {
  const crashOf = (value: unknown) =>
    JSON.stringify(
      buildCrashJson(value, {
        parseStack,
        handled: false,
        enrichFrames: createStacklessFrameEnricher(env([])),
      }),
    );

  it('a rejected plain object with fileName / lineNumber: no file of it anywhere in the report', () => {
    const json = crashOf({ message: 'bad row', fileName: 'secret-customers.csv', lineNumber: 7 });
    expect(json).not.toContain('secret-customers');
  });

  it('a cause that is an application object (not an Error): its fields never become a cause frame', () => {
    const wrap = new Error('wrap', { cause: { fileName: 'payroll-2026.xlsx', lineNumber: 7 } });
    expect(crashOf(wrap)).not.toContain('payroll');
  });

  it('a stackless engine Error with fileName is still located by it', () => {
    const error = Object.assign(new Error('x'), {
      fileName: `${ORIGIN}/ff.js`,
      lineNumber: 3,
      columnNumber: 5,
    });
    error.stack = '';
    expect(crashOf(error)).toContain(`${ORIGIN}/ff.js:3:5`);
  });

  it('a location with a line and no column keeps its line in the trace (the worker signs on it)', () => {
    const error = Object.assign(new Error('x'), { fileName: `${ORIGIN}/ff.js`, lineNumber: 3 });
    error.stack = '';
    const trace = (
      buildCrashJson(error, {
        parseStack,
        handled: false,
        enrichFrames: createStacklessFrameEnricher(env([])),
      }).exception.frames ?? []
    ).map((frame) => frame.trace);
    expect(trace).toEqual([`at <anonymous> (${ORIGIN}/ff.js:3)`]);
  });
});
