import { renderAttribution } from '@bugsee/adapter-kit';
import { type BugseeClient, setCarrierClient } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHandleServerError,
  handleError,
  handleErrorWithBugsee,
  type SvelteKitServerErrorInput,
} from './handle-error';

function fakeClient() {
  return {
    event: vi.fn<(name: string, params?: Record<string, unknown>) => void>(),
    logException: vi.fn(async () => ({ ok: true }) as const),
  } as unknown as BugseeClient & {
    event: ReturnType<typeof vi.fn>;
    logException: ReturnType<typeof vi.fn>;
  };
}

const NAME = 'sveltekit.server-error';

/** The attribution text of the first `logException` call. */
const descriptionOf = (client: BugseeClient & { logException: ReturnType<typeof vi.fn> }): string =>
  (client.logException.mock.calls[0] as [unknown, { extraDescription: string }])[1]
    .extraDescription;

function input(over: Partial<SvelteKitServerErrorInput> = {}): SvelteKitServerErrorInput {
  return {
    error: new Error('sk boom'),
    event: {
      route: { id: '/users/[id]' },
      request: { method: 'GET' },
      url: { pathname: '/users/42' },
    },
    status: 500,
    message: 'Internal Error',
    ...over,
  };
}

describe('createHandleServerError', () => {
  afterEach(() => setCarrierClient(undefined));

  // Round 22: `options.getClient` was read raw on every error.
  it.each([
    ['createHandleServerError', (o: never) => createHandleServerError(o)],
    ['handleErrorWithBugsee', (o: never) => handleErrorWithBugsee(undefined, o)],
  ] as const)('%s with a revoked Proxy: no options, the error still reaches the carrier client', (_n, build) => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const client = fakeClient();
    setCarrierClient(client);
    const error = new Error('sk boom');
    build(proxy as never)(input({ error }));
    expect(client.logException).toHaveBeenCalledWith(error, expect.anything());
  });

  it.each([
    ['createHandleServerError', (o: never) => createHandleServerError(o)],
    ['handleErrorWithBugsee', (o: never) => handleErrorWithBugsee(undefined, o)],
  ] as const)('%s with an options CLASS: its #private-backed getClient method is read bound', (_n, build) => {
    const client = fakeClient();
    class Options {
      readonly #client = client;
      getClient() {
        return this.#client;
      }
    }
    const error = new Error('sk boom');
    build(new Options() as never)(input({ error }));
    expect(client.logException).toHaveBeenCalledWith(error, expect.anything());
  });

  it('reports a 5xx server error with route/method/path attribution + http-error mechanism', () => {
    const client = fakeClient();
    const err = new Error('loader blew up');
    createHandleServerError({ getClient: () => client })(input({ error: err }));

    expect(client.logException).toHaveBeenCalledWith(
      err,
      expect.objectContaining({ mechanism: 'http-error' }),
    );
    expect(descriptionOf(client)).toBe(
      renderAttribution(NAME, { method: 'GET', path: '/users/42', routeId: '/users/[id]' }),
    );
    // the attribution rides the report: never written to the application-owned events.user stream
    expect(client.event).not.toHaveBeenCalled();
  });

  it('does NOT report an expected <500 error (e.g. a 404 not-found)', () => {
    const client = fakeClient();
    createHandleServerError({ getClient: () => client })(input({ status: 404 }));
    expect(client.logException).not.toHaveBeenCalled();
    expect(client.event).not.toHaveBeenCalled();
  });

  it('reports when status is absent (an unexpected throw with no status)', () => {
    const client = fakeClient();
    createHandleServerError({ getClient: () => client })(input({ status: undefined }));
    expect(client.logException).toHaveBeenCalledTimes(1);
  });

  it('omits attribution fields that are absent (no event)', () => {
    const client = fakeClient();
    createHandleServerError({ getClient: () => client })({ error: new Error('x'), status: 500 });
    // The rendered text must be the bare header: no `key:` line at all, so a present-but-undefined
    // attribute (which would render as `method: undefined`) cannot slip through.
    expect(descriptionOf(client)).toBe(renderAttribution(NAME));
    expect(descriptionOf(client)).not.toContain('\n');
    expect(client.logException).toHaveBeenCalledTimes(1);
  });

  it('STILL reports when the event has no route / request / url sub-objects', () => {
    const client = fakeClient();
    const err = new Error('x');
    // A partial `event` must cost the ATTRIBUTION, never the report — the adapter may not swallow an error
    // the app would otherwise see reported.
    createHandleServerError({ getClient: () => client })({ error: err, event: {}, status: 500 });
    expect(client.logException).toHaveBeenCalledWith(
      err,
      expect.objectContaining({ mechanism: 'http-error' }),
    );
    expect(descriptionOf(client)).toBe(renderAttribution(NAME));
    expect(descriptionOf(client)).not.toContain('\n');
  });

  it('omits routeId when SvelteKit reports no matched route (route.id === null)', () => {
    const client = fakeClient();
    const err = new Error('x');
    createHandleServerError({ getClient: () => client })(
      input({ error: err, event: { route: { id: null }, request: { method: 'GET' } } }),
    );
    expect(descriptionOf(client)).not.toContain('routeId'); // a null route id must not be stamped as attribution
    expect(descriptionOf(client)).toContain('  method: GET');
    expect(client.logException).toHaveBeenCalledWith(
      err,
      expect.objectContaining({ mechanism: 'http-error' }),
    );
  });

  it('omits an EMPTY routeId (no attribution is better than blank attribution)', () => {
    const client = fakeClient();
    createHandleServerError({ getClient: () => client })(
      input({ event: { route: { id: '' }, url: { pathname: '/x' } } }),
    );
    expect(descriptionOf(client)).not.toContain('routeId');
    expect(descriptionOf(client)).toContain('  path: /x');
  });

  it('reports when `status` is present but NOT a number (the <500 skip is number-only)', () => {
    // A non-numeric status must not be compared against 500 — `'404' < 500` and `null < 500` are both
    // true by coercion, which would silently drop a real crash.
    for (const status of ['404', null] as unknown as number[]) {
      const client = fakeClient();
      createHandleServerError({ getClient: () => client })(input({ status }));
      expect(client.logException).toHaveBeenCalledTimes(1);
    }
  });

  it('defaults to the carrier client when no getClient is given', () => {
    const client = fakeClient();
    setCarrierClient(client);
    handleError(input());
    expect(client.logException).toHaveBeenCalledTimes(1);
  });

  it('never throws out of the hook (defensive) + returns undefined', () => {
    const hostile = {
      event: () => {
        throw new Error('boom');
      },
      logException: () => {
        throw new Error('report failed');
      },
    } as unknown as BugseeClient;
    expect(createHandleServerError({ getClient: () => hostile })(input())).toBeUndefined();
  });
});

describe('handleErrorWithBugsee', () => {
  afterEach(() => setCarrierClient(undefined));

  it('reports, then delegates to the app handler and forwards its return (App.Error shape)', () => {
    const client = fakeClient();
    const appHandler = vi.fn(() => ({ message: 'custom' }));
    const result = handleErrorWithBugsee(appHandler, { getClient: () => client })(input());

    expect(client.logException).toHaveBeenCalledTimes(1);
    expect(appHandler).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ message: 'custom' });
  });

  describe('classification by the app handler (#697): handled iff it recovered', () => {
    const optsOf = (client: ReturnType<typeof fakeClient>) =>
      (client.logException.mock.calls[0] as unknown as [unknown, Record<string, unknown>])[1];

    it('createHandleServerError (no app handler to wrap): UNHANDLED, http-error, never a crash type', () => {
      const client = fakeClient();
      createHandleServerError({ getClient: () => client })(input());
      expect(optsOf(client)).toMatchObject({ mechanism: 'http-error', unhandled: true });
    });

    it('no app handler: UNHANDLED', () => {
      const client = fakeClient();
      handleErrorWithBugsee(undefined, { getClient: () => client })(input());
      expect(optsOf(client)).toMatchObject({ mechanism: 'http-error', unhandled: true });
    });

    it('an app handler that returns: HANDLED (no `unhandled` key), filed AFTER the handler ran', () => {
      const client = fakeClient();
      const order: string[] = [];
      client.logException.mockImplementation(async () => {
        order.push('report');
        return { ok: true } as const;
      });
      handleErrorWithBugsee(
        () => {
          order.push('handler');
          return { message: 'x' };
        },
        { getClient: () => client },
      )(input());
      expect(order).toEqual(['handler', 'report']);
      expect('unhandled' in optsOf(client)).toBe(false);
    });

    it('an app handler that throws: UNHANDLED, and the same error is rethrown to SvelteKit', () => {
      const client = fakeClient();
      const boom = new Error('handler failed');
      expect(() =>
        handleErrorWithBugsee(
          () => {
            throw boom;
          },
          { getClient: () => client },
        )(input()),
      ).toThrow(boom);
      expect(client.logException).toHaveBeenCalledTimes(1);
      expect(optsOf(client).unhandled).toBe(true);
    });

    it('an async app handler: nothing filed until it resolves, then HANDLED; the promise is forwarded', async () => {
      const client = fakeClient();
      const out = handleErrorWithBugsee(() => Promise.resolve({ message: 'async' }), {
        getClient: () => client,
      })(input()) as Promise<unknown>;
      expect(client.logException).not.toHaveBeenCalled();
      await expect(out).resolves.toEqual({ message: 'async' });
      expect(client.logException).toHaveBeenCalledTimes(1);
      expect('unhandled' in optsOf(client)).toBe(false);
    });

    it('an async app handler that rejects: UNHANDLED, rejection forwarded; the call-site stack was taken at the hook', async () => {
      const client = fakeClient();
      const boom = new Error('async failed');
      function frameworkHook(): Promise<unknown> {
        return handleErrorWithBugsee(() => Promise.reject(boom), { getClient: () => client })(
          input(),
        ) as Promise<unknown>;
      }
      await expect(frameworkHook()).rejects.toBe(boom);
      expect(optsOf(client).unhandled).toBe(true);
      expect(String(optsOf(client).callSiteStack)).toContain('frameworkHook');
    });

    it('a <500 error is delegated but never reported, whatever the handler does', async () => {
      const client = fakeClient();
      const handler = vi.fn(() => Promise.resolve(1));
      const out = await handleErrorWithBugsee(handler, { getClient: () => client })(
        input({ status: 404 }),
      );
      expect(handler).toHaveBeenCalledTimes(1);
      expect(out).toBe(1);
      expect(client.logException).not.toHaveBeenCalled();
    });
  });

  it('reports even when there is no app handler (returns undefined)', () => {
    const client = fakeClient();
    expect(handleErrorWithBugsee(undefined, { getClient: () => client })(input())).toBeUndefined();
    expect(client.logException).toHaveBeenCalledTimes(1);
  });

  it('reports the error and route read BEFORE the app handler ran, even if that handler mutates its input', () => {
    const client = fakeClient();
    const original = new Error('original');
    const i = input({ error: original, status: 500 });
    const out = handleErrorWithBugsee(
      (inp) => {
        inp.error = new Error('replaced');
        inp.status = 404; // would skip the report if re-read afterwards
        inp.event = {
          route: { id: '/changed' },
          request: { method: 'POST' },
          url: { pathname: '/changed' },
        };
        return { message: 'ok' };
      },
      { getClient: () => client },
    )(i);
    expect(out).toEqual({ message: 'ok' });
    expect(client.logException).toHaveBeenCalledTimes(1);
    expect((client.logException.mock.calls[0] as unknown[])[0]).toBe(original);
    expect(descriptionOf(client)).toBe(
      renderAttribution(NAME, { method: 'GET', path: '/users/42', routeId: '/users/[id]' }),
    );
  });

  it('an unreadable input (throwing getter) is not reported and never disrupts the app handler', () => {
    const client = fakeClient();
    const hostile = {
      get error(): never {
        throw new Error('getter');
      },
    } as unknown as SvelteKitServerErrorInput;
    const appHandler = vi.fn(() => ({ message: 'still rendered' }));
    expect(handleErrorWithBugsee(appHandler, { getClient: () => client })(hostile)).toEqual({
      message: 'still rendered',
    });
    expect(client.logException).not.toHaveBeenCalled();
  });

  it('Kit 3: reads `input.error` ONCE, so the status is classified from the very value that is reported', () => {
    const client = fakeClient();
    let reads = 0;
    const first = { status: 500, message: 'first' };
    const i = {
      kind: 'app',
      get error() {
        reads++;
        return reads === 1 ? first : { status: 404, message: 'later' };
      },
    } as unknown as SvelteKitServerErrorInput;
    handleErrorWithBugsee(() => undefined, { getClient: () => client })(i);
    expect(reads).toBe(1);
    expect(client.logException).toHaveBeenCalledTimes(1);
    expect((client.logException.mock.calls[0] as unknown[])[0]).toBe(first);
  });

  it('a 4xx decided BEFORE the app handler stays skipped even if the handler rewrites the status to 500', () => {
    const client = fakeClient();
    const i = input({ status: 404 });
    handleErrorWithBugsee(
      (inp) => {
        inp.status = 500;
        return undefined;
      },
      { getClient: () => client },
    )(i);
    expect(client.logException).not.toHaveBeenCalled();
  });

  it('delegates to the app handler even for a skipped <500 error (does not report it)', () => {
    const client = fakeClient();
    const appHandler = vi.fn(() => ({ message: 'nf' }));
    const result = handleErrorWithBugsee(appHandler, { getClient: () => client })(
      input({ status: 404 }),
    );
    expect(client.logException).not.toHaveBeenCalled();
    expect(result).toEqual({ message: 'nf' });
  });
  it("Kit 3: forwards an app handler's `{ message, status }` return verbatim and gates only on the INPUT (not the returned) status", () => {
    const client = fakeClient();
    const returned = { message: 'down for maintenance', status: 503 };
    const appHandler = vi.fn((_i: SvelteKitServerErrorInput) => returned);
    const wired = handleErrorWithBugsee(appHandler, { getClient: () => client });

    const unexpected = input(); // input status 500 -> reported, even if the app maps it to 404 below
    const mapTo404 = handleErrorWithBugsee(() => ({ message: 'nf', status: 404 }), {
      getClient: () => client,
    });
    expect(mapTo404(unexpected)).toEqual({ message: 'nf', status: 404 });
    expect(client.logException).toHaveBeenCalledTimes(1);

    const result = wired(unexpected);
    expect(result).toBe(returned); // same object — no cloning, no status rewriting
    expect(appHandler).toHaveBeenCalledWith(unexpected);
    expect(client.logException).toHaveBeenCalledTimes(2);
  });
  it('Kit 3 input shape: skips <500 app/framework/validation errors, reports 5xx and unknown', () => {
    const client = fakeClient();
    const run = (i: SvelteKitServerErrorInput) =>
      createHandleServerError({ getClient: () => client })(i);
    const base = {
      event: { route: { id: '/x' }, request: { method: 'GET' }, url: { pathname: '/x' } },
    };
    run({ ...base, kind: 'framework', error: { status: 404, message: 'Not Found' } });
    run({ ...base, kind: 'app', error: { status: 403, message: 'no' } });
    run({ ...base, kind: 'validation', error: { status: 400, message: 'Bad Request' } });
    expect(client.logException).not.toHaveBeenCalled();
    run({ ...base, kind: 'app', error: { status: 503, message: 'down' } });
    expect(client.logException).toHaveBeenCalledTimes(1);
    // unknown: a thrown value's own `status` is NOT trusted (Kit treats it as a 500)
    run({ ...base, kind: 'unknown', error: Object.assign(new Error('x'), { status: 404 }) });
    expect(client.logException).toHaveBeenCalledTimes(2);
    // malformed non-unknown body without a numeric status -> report
    run({ ...base, kind: 'app', error: null });
    expect(client.logException).toHaveBeenCalledTimes(3);
  });
  it('Kit 3: never reads the deprecated top-level `status`/`message` getters (they warn in dev)', () => {
    const client = fakeClient();
    const getter = vi.fn(() => 500);
    const kit3 = { kind: 'framework', error: { status: 404, message: 'Not Found' }, event: {} };
    for (const key of ['status', 'message']) Object.defineProperty(kit3, key, { get: getter });
    createHandleServerError({ getClient: () => client })(kit3 as SvelteKitServerErrorInput);
    handleErrorWithBugsee(undefined, { getClient: () => client })({
      ...kit3,
      kind: 'unknown',
      error: new Error('x'),
    } as SvelteKitServerErrorInput);
    expect(getter).not.toHaveBeenCalled();
    expect(client.logException).toHaveBeenCalledTimes(1); // only the unknown one
  });

  it("Kit 3 forwarding: an app handler's `{ status }` return is passed through untouched", () => {
    const client = fakeClient();
    const returned = { status: 503 };
    const result = handleErrorWithBugsee(() => returned, { getClient: () => client })({
      kind: 'unknown',
      error: new Error('x'),
      event: {},
    });
    expect(result).toBe(returned);
    expect(client.logException).toHaveBeenCalledTimes(1);
  });
});
