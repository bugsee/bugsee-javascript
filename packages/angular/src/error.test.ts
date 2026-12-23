import type { Bugsee } from '@bugsee/browser';
import { BUGSEE_SDK_VERSION } from '@bugsee/core';
import { ObjectAssign } from '@bugsee/util';
import { unlocatedRejectionLine } from '@bugsee/web-adapter';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BugseeErrorHandler, createAngularErrorHandler, reportAngularError } from './error';

function fakeClient() {
  const logException = vi.fn(
    (
      _error: unknown,
      _options?: { mechanism?: string; unhandled?: boolean },
    ): Promise<{ ok: true }> => Promise.resolve({ ok: true }),
  );
  return { client: { logException } as unknown as Bugsee, logException };
}

afterEach(() => {
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

describe('reportAngularError', () => {
  it('reports the error as UNHANDLED (the window-error classification) with the `angular.error_handler` mechanism', () => {
    const { client, logException } = fakeClient();
    const err = new Error('boom');
    reportAngularError(err, { getClient: () => client });
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(err);
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('angular.error_handler');
    expect(logException.mock.calls[0]?.[1]?.unhandled).toBe(true);
  });

  it('an ErrorHandler is ALWAYS unhandled: a `handled` option cannot make it handled', () => {
    const { client, logException } = fakeClient();
    reportAngularError(new Error('boom'), { getClient: () => client, handled: true } as never);
    expect(logException.mock.calls[0]?.[1]?.unhandled).toBe(true);
  });

  it('a handler built with a delegate (the default ErrorHandler) is still unhandled', () => {
    const { client, logException } = fakeClient();
    const handler = createAngularErrorHandler({
      getClient: () => client,
      delegate: { handleError: () => {} },
      observeZoneRejections: false,
    });
    handler.handleError(new Error('boom'));
    expect(logException.mock.calls[0]?.[1]).toMatchObject({
      mechanism: 'angular.error_handler',
      unhandled: true,
    });
  });

  it('unwraps Angular`s wrapper to report the ORIGINAL error (error.ngOriginalError)', () => {
    const { client, logException } = fakeClient();
    const original = new Error('the real cause');
    const wrapped = Object.assign(new Error('wrapped'), { ngOriginalError: original });
    reportAngularError(wrapped, { getClient: () => client });
    expect(logException.mock.calls[0]?.[0]).toBe(original); // the unwrapped original is reported
  });

  it('reports the error as-is when there is no ngOriginalError (incl. a non-object thrown value)', () => {
    const { client, logException } = fakeClient();
    reportAngularError('a string error', { getClient: () => client });
    expect(logException.mock.calls[0]?.[0]).toBe('a string error');
  });

  it('treats a null/undefined ngOriginalError as absent (reports the wrapper itself)', () => {
    const { client, logException } = fakeClient();
    const wrapped = Object.assign(new Error('wrapped'), { ngOriginalError: null });
    reportAngularError(wrapped, { getClient: () => client });
    expect(logException.mock.calls[0]?.[0]).toBe(wrapped);

    // …and the UNDEFINED half the name promises but the body never checked. Angular's wrapper carries the
    // key with an undefined value whenever it wrapped nothing; without the `wrapped !== undefined` guard
    // the adapter reports `undefined` — an issue with no error at all — instead of the wrapper.
    const { client: c2, logException: log2 } = fakeClient();
    const wrappedUndefined = Object.assign(new Error('wrapped'), { ngOriginalError: undefined });
    expect('ngOriginalError' in wrappedUndefined).toBe(true); // the key IS present, the value is not
    reportAngularError(wrappedUndefined, { getClient: () => c2 });
    expect(log2.mock.calls[0]?.[0]).toBe(wrappedUndefined);
  });

  it('reports a null / undefined thrown value as-is (Angular forwards whatever was thrown)', () => {
    // `handleError` receives the raw thrown value, and `throw null` / `throw undefined` are legal JS that
    // real code (and minified third-party bundles) produce. `originalError` probes the value for Angular's
    // wrapper BEFORE the report and outside `reportError`'s guard, so dropping either half of the
    // `error !== null && typeof error === 'object'` precondition throws a TypeError straight out of the
    // public `reportAngularError` — replacing a reported error with a crash in the reporter.
    for (const thrown of [null, undefined]) {
      const { client, logException } = fakeClient();
      expect(() => reportAngularError(thrown, { getClient: () => client })).not.toThrow();
      expect(logException).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[0]).toBe(thrown);
    }
  });

  it('reports primitive thrown values as-is (`in` on a primitive would throw)', () => {
    for (const thrown of [0, '', false, Symbol('s'), 123n]) {
      const { client, logException } = fakeClient();
      expect(() => reportAngularError(thrown, { getClient: () => client })).not.toThrow();
      expect(logException.mock.calls[0]?.[0]).toBe(thrown);
    }
  });

  it('applies a mechanism override', () => {
    const { client, logException } = fakeClient();
    reportAngularError(new Error('x'), { getClient: () => client, mechanism: 'programmatic' });
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('programmatic');
  });

  it('is a no-op when no client is resolvable', () => {
    expect(() => reportAngularError(new Error('x'), { getClient: () => undefined })).not.toThrow();
  });

  it('falls back to the carrier client when no getClient is injected', () => {
    const { client, logException } = fakeClient();
    (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__ = { [BUGSEE_SDK_VERSION]: { client } };
    reportAngularError(new Error('via-carrier'));
    expect(logException).toHaveBeenCalledTimes(1);
  });
});

describe('createAngularErrorHandler', () => {
  it('handleError reports the error and then DELEGATES to a chained handler (e.g. the default ErrorHandler)', () => {
    const { client, logException } = fakeClient();
    const delegate = { handleError: vi.fn() };
    const handler = createAngularErrorHandler({ getClient: () => client, delegate });
    const err = new Error('boom');
    handler.handleError(err);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(delegate.handleError).toHaveBeenCalledWith(err); // the default handler still runs (console etc.)
  });

  it('works with no delegate (reports only)', () => {
    const { client, logException } = fakeClient();
    const handler = createAngularErrorHandler({ getClient: () => client });
    expect(() => handler.handleError(new Error('x'))).not.toThrow();
    expect(logException).toHaveBeenCalledTimes(1);
  });
});

describe('BugseeErrorHandler', () => {
  it('is a parameterless ErrorHandler (useClass) that reports via the carrier client', () => {
    const { client, logException } = fakeClient();
    (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__ = { [BUGSEE_SDK_VERSION]: { client } };
    const handler = new BugseeErrorHandler(); // Angular: { provide: ErrorHandler, useClass: BugseeErrorHandler }
    handler.handleError(new Error('boom'));
    expect(logException).toHaveBeenCalledTimes(1);
  });
});

describe('zone.js rejections (outside the Angular zone)', () => {
  const SLOT = '__zone_symbol__unhandledPromiseRejectionHandler';
  // A browser: the observer installs nothing on a server (no window/document).
  beforeEach(() => {
    ObjectAssign(globalThis, { window: {}, document: {} });
  });
  afterEach(() => {
    delete (globalThis as { Zone?: unknown }).Zone;
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { document?: unknown }).document;
  });

  it('createAngularErrorHandler installs the zone rejection observer by default (one report per swallowed rejection)', () => {
    const zone: Record<string, unknown> = {};
    (globalThis as { Zone?: unknown }).Zone = zone;
    const { client, logException } = fakeClient();
    createAngularErrorHandler({ getClient: () => client });
    const error = new Error('outside NgZone');
    (zone[SLOT] as (e: unknown) => void)(error);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(error);
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('unhandledrejection');
  });

  it('`observeZoneRejections: false` leaves zone.js alone', () => {
    const zone: Record<string, unknown> = {};
    (globalThis as { Zone?: unknown }).Zone = zone;
    createAngularErrorHandler({ observeZoneRejections: false });
    expect(zone[SLOT]).toBeUndefined();
  });

  it('BugseeErrorHandler (the documented one-liner) installs it too', () => {
    const zone: Record<string, unknown> = {};
    (globalThis as { Zone?: unknown }).Zone = zone;
    new BugseeErrorHandler();
    expect(typeof zone[SLOT]).toBe('function');
  });

  it('ngOnDestroy releases this handler`s observer (the factory form and the class form), once', () => {
    const SLOT_ = '__zone_symbol__unhandledPromiseRejectionHandler';
    const zone: Record<string, unknown> = {};
    (globalThis as { Zone?: unknown }).Zone = zone;
    const { client, logException } = fakeClient();
    const handler = createAngularErrorHandler({ getClient: () => client });
    const other = createAngularErrorHandler({ getClient: () => client });
    handler.ngOnDestroy();
    handler.ngOnDestroy(); // idempotent: must not release the other handler's ownership
    expect(typeof zone[SLOT_]).toBe('function');
    (zone[SLOT_] as (e: unknown) => void)('still observed');
    expect(logException).toHaveBeenCalledTimes(1);
    other.ngOnDestroy();
    expect(SLOT_ in zone).toBe(false);

    const instance = new BugseeErrorHandler();
    expect(typeof zone[SLOT_]).toBe('function');
    instance.ngOnDestroy();
    expect(SLOT_ in zone).toBe(false);
  });

  it('ngOnDestroy of a handler that never installed (opted out) is a no-op', () => {
    const handler = createAngularErrorHandler({ observeZoneRejections: false });
    expect(() => handler.ngOnDestroy()).not.toThrow();
  });

  it('a throwing observer install never breaks building the handler', () => {
    (globalThis as { Zone?: unknown }).Zone = new Proxy(
      {},
      {
        get() {
          throw new Error('hostile Zone');
        },
        set() {
          throw new Error('hostile Zone');
        },
      },
    );
    const onError = vi.fn();
    expect(() => createAngularErrorHandler({ onError })).not.toThrow();
    expect(onError).toHaveBeenCalled();
  });
});

// zone.js 0.15/0.16 wrapping mode: an unhandled rejection INSIDE NgZone is thrown into the zone as this Error, so Angular hands it to
// `ErrorHandler`. It is a rejection (same path as one outside the zone), not a sync error.
const zoneWrapper = (rejection: unknown): Error =>
  Object.assign(new Error('Uncaught (in promise): boom'), {
    rejection,
    promise: Promise.resolve(),
    zone: {},
    task: {},
  });

describe('reportAngularError: an in-NgZone unhandled rejection (zone.js wrapper)', () => {
  it('is reported as the `unhandledrejection` mechanism with the REJECTION value, not the wrapper', () => {
    const { client, logException } = fakeClient();
    const reason = new Error('rejected in zone');
    reportAngularError(zoneWrapper(reason), { getClient: () => client });
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(reason);
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('unhandledrejection');
    // handled-ness is the client's `reportUnhandledRejectionsAsHandled` option: the adapter sets no flag
    expect(logException.mock.calls[0]?.[1]?.unhandled).toBeUndefined();
  });

  it('a primitive reason takes the unlocated-rejection path', () => {
    const { client, logException } = fakeClient();
    reportAngularError(zoneWrapper('a string'), { getClient: () => client });
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('unhandledrejection');
    expect(logException.mock.calls[0]?.[0]).toBe('a string');
    const options = logException.mock.calls[0]?.[1] as {
      extraDescription?: string;
      labels?: string[];
    };
    expect(options.extraDescription).toBe(unlocatedRejectionLine('a string')); // the structural "cannot be named" line
    expect(options.labels?.length).toBeGreaterThan(0);
  });

  it('a caller `mechanism` is ignored on the rejection path: the wrapper IS an unhandledrejection', () => {
    const { client, logException } = fakeClient();
    reportAngularError(zoneWrapper(new Error('r')), {
      getClient: () => client,
      mechanism: 'react.error_boundary',
    } as never);
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('unhandledrejection');
  });

  it('a sync error with only some of the wrapper fields stays `angular.error_handler`, unhandled', () => {
    const { client, logException } = fakeClient();
    const partial = Object.assign(new Error('x'), { rejection: 1, promise: 2 });
    reportAngularError(partial, { getClient: () => client });
    expect(logException.mock.calls[0]?.[1]).toMatchObject({
      mechanism: 'angular.error_handler',
      unhandled: true,
    });
  });

  it('a hostile wrapper probe never throws and falls back to the sync classification', () => {
    const { client, logException } = fakeClient();
    const onError = vi.fn();
    const hostile = new Proxy(new Error('h'), {
      has() {
        throw new Error('trap');
      },
    });
    expect(() => reportAngularError(hostile, { getClient: () => client, onError })).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(2); // the unwrap probe AND the wrapper probe each contain the trap
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('angular.error_handler');
  });

  it('a failing report of the rejection is contained and goes to onError, not out of the export', () => {
    const onError = vi.fn();
    const reason = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('trap');
        },
        get() {
          throw new Error('trap');
        },
      },
    );
    expect(() =>
      reportAngularError(zoneWrapper(reason), {
        getClient: () => {
          throw new Error('no client');
        },
        onError,
      }),
    ).not.toThrow();
    expect(onError).toHaveBeenCalled();
  });

  it('a wrapper whose `rejection` getter throws is NOT lost: it falls back to the sync classification', () => {
    const { client, logException } = fakeClient();
    const onError = vi.fn();
    const hostile = Object.assign(new Error('Uncaught (in promise): x'), {
      promise: 1,
      zone: 1,
      task: 1,
    });
    Object.defineProperty(hostile, 'rejection', {
      get() {
        throw new Error('getter');
      },
    });
    reportAngularError(hostile, { getClient: () => client, onError });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(hostile);
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('angular.error_handler');
  });

  it('keeps the caller`s displayContext and extraDescription on the rejection path', () => {
    const { client, logException } = fakeClient();
    const displayContext = new Error('context');
    reportAngularError(zoneWrapper('plain string'), {
      getClient: () => client,
      extraDescription: 'while loading',
      displayContext,
    });
    const options = logException.mock.calls[0]?.[1] as {
      displayContext?: Error;
      extraDescription?: string;
    };
    expect(options.displayContext).toBe(displayContext);
    expect(options.extraDescription).toMatch(/^while loading\n/);
    expect(options.extraDescription).toBe(
      `while loading\n${unlocatedRejectionLine('plain string')}`,
    );
  });

  it('a located (Error) rejection keeps only the caller`s own description', () => {
    const { client, logException } = fakeClient();
    reportAngularError(zoneWrapper(new Error('r')), {
      getClient: () => client,
      extraDescription: 'while loading',
    });
    expect(logException.mock.calls[0]?.[1]).toMatchObject({ extraDescription: 'while loading' });
  });

  it('through the handler: reported as a rejection and the delegate still runs', () => {
    const { client, logException } = fakeClient();
    const delegate = { handleError: vi.fn() };
    const handler = createAngularErrorHandler({
      getClient: () => client,
      delegate,
      observeZoneRejections: false,
    });
    const wrapper = zoneWrapper(new Error('r'));
    handler.handleError(wrapper);
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('unhandledrejection');
    expect(delegate.handleError).toHaveBeenCalledWith(wrapper);
  });
});
