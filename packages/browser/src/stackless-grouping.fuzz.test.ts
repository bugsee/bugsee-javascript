import type { Client, CrashJson, ReportingRequest } from '@bugsee/core';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createUnhandledRejectionProvider,
  createWindowErrorProvider,
  type WindowEvents,
} from './detection-providers';
import { nsNotInitialized } from './firefox-exception.test-helper';

// GROUPING STABILITY. The backend signs a report on exception name + reason + the first (user) frame's trace. Whatever was thrown, the
// SAME value shape thrown twice (two page loads, two events) must give the same three, and a report must never ship `frames: []` (no top
// frame means no signature: every occurrence becomes an issue of its own). Checked over many shapes, through BOTH browser providers,
// with and without `Error.isError` on the runtime (Firefox's XPCOM `Exception` is not an Error either way).

function fakeWindow() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const win: WindowEvents = {
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
  };
  return {
    win,
    emit: (type: string, event: unknown) => {
      for (const l of listeners.get(type) ?? []) l(event as Event);
    },
  };
}

interface Signed {
  summary: string | undefined;
  name: string | undefined;
  reason: string | undefined;
  frame0: string | undefined;
  frames: number;
}

const signed = (request: ReportingRequest | undefined): Signed => {
  const crash = request?.report.crash as CrashJson | undefined;
  return {
    summary: request?.report.summary,
    name: crash?.exception.name,
    reason: crash?.exception.reason,
    frame0: crash?.exception.frames[0]?.trace,
    frames: crash?.exception.frames.length ?? 0,
  };
};

/** Report one value through `unhandledrejection` and through a window `error` event (with and without a file). */
function throughProviders(make: () => unknown, file: () => string): Signed[] {
  const w = fakeWindow();
  const requests: ReportingRequest[] = [];
  createUnhandledRejectionProvider(w.win).start({} as Client, (r) => requests.push(r));
  createWindowErrorProvider(w.win).start({} as Client, (r) => requests.push(r));
  w.emit('unhandledrejection', { reason: make(), promise: undefined });
  w.emit('error', { error: make(), message: 'Uncaught', filename: file(), lineno: 7, colno: 9 });
  w.emit('error', { error: make(), message: 'Uncaught', filename: '', lineno: 0, colno: 0 });
  return requests.map(signed);
}

const uuid = fc.uuid();
/** The same script on two loads: a fresh blob UUID or a fresh query each time (item: unstable locations). */
const loadFile = fc.oneof(
  fc.constant(() => 'https://app.test/static/app.js'),
  uuid.map(() => {
    let n = 0;
    return () => `https://app.test/page?session=${(n++).toString(36)}#/r/${n}`;
  }),
  fc.constant(() => `blob:https://app.test/${crypto.randomUUID()}`),
);

const text = fc.string({ maxLength: 40 });
/** A value shape: a factory that builds a FRESH value of the same shape on every call. */
const shapes: fc.Arbitrary<[string, () => unknown]> = fc.oneof(
  text.map((s) => ['string', () => s] as [string, () => unknown]),
  fc.integer().map((n) => ['number', () => n] as [string, () => unknown]),
  fc.constantFrom<[string, () => unknown]>(
    ['undefined', () => undefined],
    ['null', () => null],
    ['true', () => true],
    ['bigint', () => 10n],
    ['symbol', () => Symbol.for('s')],
    ['{}', () => ({})],
    ['[]', () => []],
    ['null-proto', () => Object.create(null)],
    ['Map', () => new Map([['k', 1]])],
    ['class instance', () => new (class Widget {})()],
    ['named function', () => function named() {}],
    [
      'anonymous function',
      () =>
        (
          () => () =>
            1
        )(),
    ],
    ['Event', () => new Event('error')],
    ['NS_ERROR (Firefox Exception)', () => nsNotInitialized()],
    ['NS_ERROR, native (no location)', () => nsNotInitialized({ filename: '', lineNumber: 0 })],
    ['NS_ERROR, no message', () => nsNotInitialized({ message: '' })],
    ['nameless Exception', () => nsNotInitialized({ name: '', message: '' })],
    [
      'Firefox Error, no stack, fileName',
      () => {
        const e = new Error('ff');
        e.stack = '';
        return Object.assign(e, {
          fileName: 'https://app.test/a.js?v=1',
          lineNumber: 3,
          columnNumber: 1,
        });
      },
    ],
    [
      'Error, empty message and name, no stack',
      () => {
        const e = new TypeError('');
        e.name = '';
        e.stack = '';
        return e;
      },
    ],
    [
      'hostile getters',
      () =>
        Object.defineProperties(new Error('x'), {
          name: {
            get() {
              throw new Error('h');
            },
          },
          message: {
            get() {
              throw new Error('h');
            },
          },
        }),
    ],
  ),
  text.map(
    (m) =>
      [
        'Error with a header-only stack',
        () => {
          const e = new Error(m);
          e.stack = `Error: ${m}`;
          return e;
        },
      ] as [string, () => unknown],
  ),
  fc
    .record({ code: text, n: fc.integer() })
    .map((o) => ['object with fields', () => ({ ...o })] as [string, () => unknown]),
);

describe.each([
  ['with Error.isError', true],
  ['without Error.isError', false],
])('stackless grouping (%s)', (_label, hasIsError) => {
  const E = Error as unknown as { isError?: unknown };
  const saved = E.isError;
  beforeEach(() => {
    if (hasIsError) E.isError = (v: unknown) => v instanceof Error;
    else delete E.isError;
  });
  afterEach(() => {
    if (saved === undefined) delete E.isError;
    else E.isError = saved;
  });

  it('the same value shape reported twice gives the same summary, name, reason and frame 0', () => {
    fc.assert(
      fc.property(shapes, loadFile, ([, make], file) => {
        const first = throughProviders(make, file);
        const second = throughProviders(make, file);
        expect(first).toHaveLength(3);
        expect(second).toEqual(first);
      }),
      { numRuns: 300 },
    );
  });

  it('never ships frames: [] and never an empty summary', () => {
    fc.assert(
      fc.property(shapes, loadFile, ([label, make], file) => {
        for (const report of throughProviders(make, file)) {
          expect(report.frames, label).toBeGreaterThan(0);
          expect(typeof report.summary === 'string' && report.summary !== '', label).toBe(true);
          // `{}` / `[]` serialised from an OBJECT say nothing: never the reason, the marker or the end of the summary. Text the
          // application WROTE (a thrown string, an Error's message) is reported as written, even when it reads `{}`.
          if (label === 'string' || label === 'Error with a header-only stack') continue;
          for (const empty of ['{}', '[]']) {
            expect(report.reason, label).not.toBe(empty);
            expect(report.frame0, label).not.toBe(`at ${empty} (<unknown>)`);
            expect(report.summary?.endsWith(`: ${empty}`), label).toBe(false);
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  it('text the application WROTE is reported as written, even `{}` (found by the property above, seed 1225752692)', () => {
    const headerOnly = () => {
      const e = new Error('{}');
      e.stack = 'Error: {}';
      return e;
    };
    const [rejection] = throughProviders(headerOnly, () => '');
    expect(rejection).toMatchObject({ reason: '{}', frame0: 'at {} (<unknown>)', frames: 1 });
    const [thrown] = throughProviders(
      () => '[]',
      () => '',
    );
    expect(thrown?.reason).toBe('[]');
    // …while an OBJECT that serialises to `{}` says nothing: its class labels it.
    const [object] = throughProviders(
      () => ({}),
      () => '',
    );
    expect(object?.reason).not.toBe('{}');
  });

  it('a Firefox NS_ERROR is named and located by its own fields (query-free trace), never by its toString', () => {
    const [rejection] = throughProviders(
      () => nsNotInitialized(),
      () => '',
    );
    expect(rejection).toEqual({
      summary: 'Component not initialized',
      name: 'NS_ERROR_NOT_INITIALIZED',
      reason: 'Component not initialized',
      frame0: 'at <anonymous> (https://cdn.vendor.test/widget.js:12:7)',
      frames: 1,
    });
  });

  it('a nameless Exception without a message or location: class + nsresult, the same every time', () => {
    const make = () => nsNotInitialized({ name: '', message: '', filename: '', lineNumber: 0 });
    const [rejection] = throughProviders(make, () => '');
    expect(rejection).toMatchObject({
      summary: 'Exception 0xc1f30001',
      name: 'Exception 0xc1f30001',
      frame0: 'at Exception 0xc1f30001 (<unknown>)',
    });
  });
});
