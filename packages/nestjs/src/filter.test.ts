import type { Bugsee, RequestContextStore } from '@bugsee/node';
import type { ArgumentsHost } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BugseeExceptionCaptured, BugseeExceptionFilter } from './filter';
import type { NestHttpRequest } from './shared';

const fakeStore = (): RequestContextStore & { setAttribute: ReturnType<typeof vi.fn> } =>
  ({
    getCurrent: vi.fn(),
    run: vi.fn(),
    enterWith: vi.fn(),
    setAttribute: vi.fn(),
    setTrace: vi.fn(),
  }) as unknown as RequestContextStore & { setAttribute: ReturnType<typeof vi.fn> };

const fakeClient = (opts: {
  store?: RequestContextStore;
  logException?: ReturnType<typeof vi.fn>;
}): Bugsee =>
  ({
    getServiceProvider: () => ({ getImmediate: () => opts.store ?? undefined }),
    ext: () => {
      throw new Error('no ext');
    },
    logException: opts.logException ?? vi.fn(() => Promise.resolve()),
  }) as unknown as Bugsee;

const host = (req: NestHttpRequest): ArgumentsHost =>
  ({
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
  }) as unknown as ArgumentsHost;

const req = (over: Partial<NestHttpRequest> = {}): NestHttpRequest => ({
  method: 'GET',
  url: '/u',
  headers: {},
  ...over,
});

describe('BugseeExceptionFilter', () => {
  // Stub the real BaseExceptionFilter.catch so the unit test does not need a running Nest http adapter;
  // the real super.catch delegation (response preservation) is proven by the integration test.
  let superCatch: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    superCatch = vi
      .spyOn(BaseExceptionFilter.prototype, 'catch')
      .mockImplementation(() => undefined) as ReturnType<typeof vi.spyOn>;
  });
  afterEach(() => {
    superCatch.mockRestore();
  });

  it('reports the exception (mechanism http-error) then DELEGATES to super.catch', () => {
    const logException = vi.fn(() => Promise.resolve());
    const filter = new BugseeExceptionFilter({ getClient: () => fakeClient({ logException }) });
    const err = new Error('boom');
    const h = host(req());
    filter.catch(err, h);
    expect(logException).toHaveBeenCalledWith(err, {
      mechanism: 'http-error',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
    expect(superCatch).toHaveBeenCalledWith(err, h); // Nest still formats the response
  });

  it('skips reporting an HttpException by default but still delegates', () => {
    const logException = vi.fn(() => Promise.resolve());
    const filter = new BugseeExceptionFilter({ getClient: () => fakeClient({ logException }) });
    const httpErr = { getStatus: () => 403 };
    filter.catch(httpErr, host(req()));
    expect(logException).not.toHaveBeenCalled();
    expect(superCatch).toHaveBeenCalledTimes(1);
  });

  it('delegates (and does not report) when no client is launched', () => {
    const filter = new BugseeExceptionFilter({ getClient: () => undefined });
    filter.catch(new Error('boom'), host(req()));
    expect(superCatch).toHaveBeenCalledTimes(1);
  });

  it('delegates even when getClient throws (reporting never replaces Nest handling)', () => {
    const filter = new BugseeExceptionFilter({
      getClient: () => {
        throw new Error('resolve failed');
      },
    });
    const err = new Error('boom');
    const h = host(req());
    expect(() => filter.catch(err, h)).not.toThrow();
    expect(superCatch).toHaveBeenCalledWith(err, h);
  });

  it('stamps http.route from the matched route before reporting', () => {
    const store = fakeStore();
    const filter = new BugseeExceptionFilter({ getClient: () => fakeClient({ store }) });
    filter.catch(new Error('boom'), host(req({ route: { path: '/users/:id' } })));
    expect(store.setAttribute).toHaveBeenCalledWith('http.route', '/users/:id');
  });

  it('honors a custom shouldReport', () => {
    const logException = vi.fn(() => Promise.resolve());
    const filter = new BugseeExceptionFilter({
      getClient: () => fakeClient({ logException }),
      shouldReport: () => true,
    });
    const httpErr = { getStatus: () => 500 };
    filter.catch(httpErr, host(req()));
    expect(logException).toHaveBeenCalledWith(
      httpErr,
      expect.objectContaining({ mechanism: 'http-error', detected: true, unhandled: true }),
    );
  });

  it('dedups against a shared reported set', () => {
    const logException = vi.fn(() => Promise.resolve());
    const reported = new WeakSet<object>();
    const filter = new BugseeExceptionFilter(
      { getClient: () => fakeClient({ logException }) },
      reported,
    );
    const err = new Error('boom');
    filter.catch(err, host(req()));
    filter.catch(err, host(req()));
    expect(logException).toHaveBeenCalledTimes(1);
    expect(superCatch).toHaveBeenCalledTimes(2); // delegation happens BOTH times
  });

  it('defaults to the carrier client when constructed with no options', () => {
    const filter = new BugseeExceptionFilter();
    expect(() => filter.catch(new Error('boom'), host(req()))).not.toThrow();
    expect(superCatch).toHaveBeenCalledTimes(1);
  });
});

describe('BugseeExceptionCaptured (decorator escape hatch)', () => {
  it('wraps a filter catch: calls the original, returns its value, files HANDLED (the filter returned)', () => {
    const logException = vi.fn(() => Promise.resolve());
    const original = vi.fn(() => 'original-return');
    const descriptor: PropertyDescriptor = { value: original };
    BugseeExceptionCaptured({ getClient: () => fakeClient({ logException }) })(
      {},
      'catch',
      descriptor,
    );
    const err = new Error('boom');
    const h = host(req());
    const ret = (descriptor.value as (e: unknown, host: ArgumentsHost) => unknown).call(
      null,
      err,
      h,
    );
    expect(logException).toHaveBeenCalledWith(err, {
      mechanism: 'http-error',
      detected: true,
      callSiteStack: expect.any(String),
    });
    expect(original).toHaveBeenCalledWith(err, h);
    expect(ret).toBe('original-return');
  });

  // The app's own filter is a recovery path the decorator can SEE (#689): the verdict is filed after it settles.
  const decorate = (
    original: (...args: never[]) => unknown,
    logException: ReturnType<typeof vi.fn>,
    over: { shouldReport?: (e: unknown) => boolean } = {},
  ) => {
    const descriptor: PropertyDescriptor = { value: original };
    BugseeExceptionCaptured({ getClient: () => fakeClient({ logException }), ...over })(
      {},
      'catch',
      descriptor,
    );
    return descriptor.value as (e: unknown, host: ArgumentsHost) => unknown;
  };
  const optionsOf = (logException: ReturnType<typeof vi.fn>, call = 0) =>
    logException.mock.calls[call]?.[1] as { unhandled?: boolean; mechanism: string };

  it('files UNHANDLED when the app filter throws, and rethrows that same error (one report)', () => {
    const logException = vi.fn((_e?: unknown, _o?: unknown) => Promise.resolve());
    const filterError = new Error('filter broke');
    const wrapped = decorate(() => {
      throw filterError;
    }, logException);
    const err = new Error('boom');
    expect(() => wrapped(err, host(req()))).toThrow(filterError);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(err);
    expect(optionsOf(logException)).toMatchObject({ mechanism: 'http-error', unhandled: true });
  });

  it('files HANDLED only AFTER an async app filter resolves, and returns its resolved value', async () => {
    const logException = vi.fn((_e?: unknown, _o?: unknown) => Promise.resolve());
    let release: (v: string) => void = () => {};
    const wrapped = decorate(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
      logException,
    );
    const result = wrapped(new Error('boom'), host(req())) as Promise<string>;
    expect(logException).not.toHaveBeenCalled(); // the app has not recovered yet
    release('done');
    await expect(result).resolves.toBe('done');
    expect(logException).toHaveBeenCalledTimes(1);
    expect('unhandled' in optionsOf(logException)).toBe(false);
  });

  it('files UNHANDLED when an async app filter rejects, and propagates that rejection', async () => {
    const logException = vi.fn((_e?: unknown, _o?: unknown) => Promise.resolve());
    const filterError = new Error('async filter broke');
    const wrapped = decorate(() => Promise.reject(filterError), logException);
    await expect(wrapped(new Error('boom'), host(req())) as Promise<unknown>).rejects.toBe(
      filterError,
    );
    expect(logException).toHaveBeenCalledTimes(1);
    expect(optionsOf(logException).unhandled).toBe(true);
  });

  it('keeps the hook call site across the async wait (a thrown string has no stack of its own)', async () => {
    const logException = vi.fn((_e?: unknown, _o?: unknown) => Promise.resolve());
    const wrapped = decorate(async () => {
      await Promise.resolve();
    }, logException);
    function nestExceptionsHandler(): Promise<unknown> {
      return wrapped('thrown string', host(req())) as Promise<unknown>;
    }
    await nestExceptionsHandler();
    const stack = (logException.mock.calls[0]?.[1] as { callSiteStack?: string }).callSiteStack;
    expect(stack).toContain('nestExceptionsHandler');
    expect(stack).not.toContain('bugseeCapturedCatch');
  });

  it('files UNHANDLED for a hostile `then` getter, and for a `then` that throws when called', () => {
    const logException = vi.fn((_e?: unknown, _o?: unknown) => Promise.resolve());
    const hostile = Object.defineProperty({}, 'then', {
      get(): never {
        throw new Error('getter');
      },
    });
    const wrapped = decorate(() => hostile, logException);
    expect(wrapped(new Error('a'), host(req()))).toBe(hostile);
    const throwing = Object.defineProperty({}, 'then', {
      value: () => {
        throw new Error('then');
      },
    });
    const wrapped2 = decorate(() => throwing, logException);
    expect(wrapped2(new Error('b'), host(req()))).toBe(throwing);
    expect(optionsOf(logException, 0).unhandled).toBe(true);
    expect(optionsOf(logException, 1).unhandled).toBe(true);
  });

  it('treats a non-callable `then` as a plain return value (handled)', () => {
    const logException = vi.fn((_e?: unknown, _o?: unknown) => Promise.resolve());
    const wrapped = decorate(() => Object.defineProperty({}, 'then', { value: 1 }), logException);
    wrapped(new Error('a'), host(req()));
    expect('unhandled' in optionsOf(logException)).toBe(false);
  });

  it('keeps the shouldReport filter: a skipped 4xx files nothing even after the filter settles', async () => {
    const logException = vi.fn((_e?: unknown, _o?: unknown) => Promise.resolve());
    const wrapped = decorate(async () => {}, logException, { shouldReport: () => false });
    await wrapped(new Error('boom'), host(req()));
    expect(logException).not.toHaveBeenCalled();
  });

  it('calls the original even when no client is launched', () => {
    const original = vi.fn(() => 'r');
    const descriptor: PropertyDescriptor = { value: original };
    BugseeExceptionCaptured({ getClient: () => undefined })({}, 'catch', descriptor);
    (descriptor.value as (e: unknown, host: ArgumentsHost) => unknown).call(
      null,
      new Error('x'),
      host(req()),
    );
    expect(original).toHaveBeenCalledTimes(1);
  });

  it('swallows a reporting failure and still calls the original', () => {
    const original = vi.fn(() => 'r');
    const descriptor: PropertyDescriptor = { value: original };
    BugseeExceptionCaptured({
      getClient: () => {
        throw new Error('resolve failed');
      },
    })({}, 'catch', descriptor);
    expect(() =>
      (descriptor.value as (e: unknown, host: ArgumentsHost) => unknown).call(
        null,
        new Error('x'),
        host(req()),
      ),
    ).not.toThrow();
    expect(original).toHaveBeenCalledTimes(1);
  });

  it('defaults options when called with none', () => {
    const original = vi.fn(() => 'r');
    const descriptor: PropertyDescriptor = { value: original };
    BugseeExceptionCaptured()({}, 'catch', descriptor);
    (descriptor.value as (e: unknown, host: ArgumentsHost) => unknown).call(
      null,
      new Error('x'),
      host(req()),
    );
    expect(original).toHaveBeenCalledTimes(1);
  });
});
