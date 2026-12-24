import { renderAttribution } from '@bugsee/adapter-kit';
import { type BugseeClient, setCarrierClient } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type AstroMiddlewareContext,
  createBugseeMiddleware,
  injectTraceIntoResponse,
  withJsProfilingDocumentPolicy,
} from './middleware';

function fakeClient() {
  return {
    event: vi.fn<(name: string, params?: Record<string, unknown>) => void>(),
    logException: vi.fn(async () => ({ ok: true }) as const),
    // getServiceProvider is read by traceMetaTag → return a provider yielding an active trace.
    getServiceProvider: vi.fn(() => ({
      getImmediate: () => ({
        getCurrent: () => ({
          contextId: 'c1',
          trace: {
            traceId: '0af7651916cd43dd8448eb211c80319c',
            spanId: 'b7ad6b7169203331',
            sampled: true,
          },
        }),
      }),
    })),
  } as unknown as BugseeClient & {
    event: ReturnType<typeof vi.fn>;
    logException: ReturnType<typeof vi.fn>;
  };
}

const NAME = 'astro.request-error';

/** The attribution text of the first `logException` call. */
const descriptionOf = (client: BugseeClient & { logException: ReturnType<typeof vi.fn> }): string =>
  (client.logException.mock.calls[0] as [unknown, { extraDescription: string }])[1]
    .extraDescription;

function ctx(over: Partial<AstroMiddlewareContext> = {}): AstroMiddlewareContext {
  return {
    request: new Request('https://x.test/users/42?token=secret', { method: 'POST' }),
    ...over,
  };
}

const htmlResponse = (body: string) =>
  new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });

describe('createBugseeMiddleware — error capture', () => {
  afterEach(() => setCarrierClient(undefined));

  // Round 22: the options were read raw on every request.
  it('a revoked Proxy is no options: the error is reported to the carrier client and rethrown, an HTML response passes', async () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const client = fakeClient();
    setCarrierClient(client);
    const mw = createBugseeMiddleware(proxy as never);
    const err = new Error('route');
    await expect(
      mw(ctx(), async () => {
        throw err;
      }),
    ).rejects.toBe(err);
    expect(client.logException).toHaveBeenCalledWith(err, expect.anything());
    const response = await mw(ctx(), async () => htmlResponse('<head></head>'));
    expect(await response.text()).toContain('traceparent');
  });

  it('an options CLASS: its #private-backed getClient getter is read with the instance', async () => {
    const client = fakeClient();
    class Options {
      readonly #client = client;
      get getClient() {
        return () => this.#client;
      }
    }
    const err = new Error('route');
    await expect(
      createBugseeMiddleware(new Options() as never)(ctx(), async () => {
        throw err;
      }),
    ).rejects.toBe(err);
    expect(client.logException).toHaveBeenCalledWith(err, expect.anything());
  });

  it('reports a thrown route error (method + query-stripped path), then RETHROWS', async () => {
    const client = fakeClient();
    const err = new Error('astro boom');
    const next = vi.fn(async () => {
      throw err;
    });
    const mw = createBugseeMiddleware({ getClient: () => client });

    await expect(mw(ctx(), next)).rejects.toBe(err); // rethrown so Astro renders its error page
    expect(client.logException).toHaveBeenCalledWith(
      err,
      expect.objectContaining({ mechanism: 'http-error', unhandled: true }), // never handled (#697), never a crash type
    );
    expect(descriptionOf(client)).toBe(
      renderAttribution(NAME, { method: 'POST', path: '/users/42' }), // NO ?token=secret
    );
    expect(descriptionOf(client)).not.toContain('secret');
    // the attribution rides the report: never written to the application-owned events.user stream
    expect(client.event).not.toHaveBeenCalled();
  });

  it('does not report on a successful response', async () => {
    const client = fakeClient();
    const next = vi.fn(async () => htmlResponse('<html><head></head><body>ok</body></html>'));
    await createBugseeMiddleware({ getClient: () => client })(ctx(), next);
    expect(client.logException).not.toHaveBeenCalled();
  });

  it('reports defensively (carrier client, unparseable url, no method → empty attribution)', async () => {
    const client = fakeClient();
    setCarrierClient(client); // exercises the no-getClient (carrier) path in the error branch
    const err = new Error('x');
    const badContext = { request: { url: 'not-a-url' } as unknown as Request };
    await expect(
      createBugseeMiddleware()(badContext, async () => {
        throw err;
      }),
    ).rejects.toBe(err);
    expect(client.logException).toHaveBeenCalledWith(
      err,
      expect.objectContaining({ mechanism: 'http-error' }),
    );
    // safePath caught, no method/path: the bare header, no `key:` line
    expect(descriptionOf(client)).toBe(renderAttribution(NAME));
    expect(descriptionOf(client)).not.toContain('\n');
  });

  // Astro's `APIContext` is Astro's to shape, and `order: 'pre'` puts this middleware ahead of everything —
  // including whatever a future Astro version, an adapter, or another `pre` middleware hands down. If the
  // attribution read throws, Bugsee has replaced the app's error (which Astro would have rendered an error
  // page for) with its own TypeError. The report must still go out, too — attribution is decoration.
  it.each([
    ['a context with no request at all', {}],
    ['a null context', null],
    ['an undefined context', undefined],
  ])('still reports, and never throws its own error, for %s', async (_label, context) => {
    const client = fakeClient();
    const err = new Error('route boom');
    await expect(
      createBugseeMiddleware({ getClient: () => client })(context as never, async () => {
        throw err;
      }),
    ).rejects.toBe(err); // the APP's error, unchanged
    expect(client.logException).toHaveBeenCalledWith(
      err,
      expect.objectContaining({ mechanism: 'http-error' }),
    );
    expect(descriptionOf(client)).toBe(renderAttribution(NAME));
    expect(descriptionOf(client)).not.toContain('\n');
  });
});

describe('createBugseeMiddleware — trace injection', () => {
  afterEach(() => setCarrierClient(undefined));

  it('splices the trace <meta> before </head> in an HTML response (drops the stale content-length)', async () => {
    const client = fakeClient();
    // The original carries a content-length; after the rewrite the body length changed, so it MUST be dropped.
    const next = vi.fn(
      async () =>
        new Response('<html><head><title>x</title></head><body>hi</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html', 'content-length': '55' },
        }),
    );
    const res = await createBugseeMiddleware({ getClient: () => client })(ctx(), next);

    const body = await res.text();
    expect(body).toBe(
      '<html><head><title>x</title><meta name="traceparent" content="00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"></head><body>hi</body></html>',
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('content-length')).toBeNull(); // stale length dropped after rewrite
  });

  it('leaves a non-HTML response untouched (same object, body not consumed)', async () => {
    const client = fakeClient();
    const json = new Response('{"a":1}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    const res = await createBugseeMiddleware({ getClient: () => client })(
      ctx(),
      vi.fn(async () => json),
    );
    expect(res).toBe(json); // untouched
    expect(await res.text()).toBe('{"a":1}');
  });

  it('leaves a response with NO content-type header untouched (nullish content-type)', async () => {
    const client = fakeClient();
    // Two traps this test used to fall into, both of which made it pass vacuously:
    //  1. status 204 exits at the null-body guard BEFORE the content-type is ever read;
    //  2. a STRING body makes the fetch spec set `content-type: text/plain;charset=UTF-8` for you.
    // A byte body at status 200 is the only combination that actually reaches `.get(…) ?? ''` with null.
    const res = new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    expect(res.headers.get('content-type')).toBeNull(); // the premise of this test, asserted
    const out = await createBugseeMiddleware({ getClient: () => client })(
      ctx(),
      vi.fn(async () => res),
    );
    expect(out).toBe(res);
    expect(new Uint8Array(await out.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3])); // body intact
  });

  it('leaves an HTML response untouched when no trace is active', async () => {
    const client = fakeClient();
    (client.getServiceProvider as ReturnType<typeof vi.fn>).mockReturnValue({
      getImmediate: () => ({ getCurrent: () => undefined }),
    });
    const html = htmlResponse('<html><head></head></html>');
    const res = await createBugseeMiddleware({ getClient: () => client })(
      ctx(),
      vi.fn(async () => html),
    );
    expect(res).toBe(html); // not reconstructed — original returned
  });

  it('leaves an HTML response without </head> untouched even with a trace', async () => {
    const client = fakeClient();
    // Carries a content-length so "untouched" is checked, not just "the same text". The body has already
    // been read at this point so the response must be RECONSTRUCTED — but reconstructed IDENTICALLY: nothing
    // was injected, so dropping the content-length (as the injecting path must) would be a lie about a body
    // that never changed.
    const html = new Response('<div>no head</div>', {
      status: 201,
      statusText: 'Created',
      headers: { 'content-type': 'text/html', 'content-length': '18', 'x-custom': 'keep' },
    });
    const res = await createBugseeMiddleware({ getClient: () => client })(
      ctx(),
      vi.fn(async () => html),
    );
    expect(await res.text()).toBe('<div>no head</div>');
    expect(res.status).toBe(201);
    expect(res.statusText).toBe('Created');
    expect(res.headers.get('content-length')).toBe('18');
    expect(res.headers.get('x-custom')).toBe('keep');
  });

  it('defaults to the carrier client', async () => {
    const client = fakeClient();
    setCarrierClient(client);
    const next = vi.fn(async () => htmlResponse('<head></head>'));
    const res = await createBugseeMiddleware()(ctx(), next);
    expect(await res.text()).toBe(
      '<head><meta name="traceparent" content="00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"></head>',
    );
  });
});

// WAVE 4.5 — a cached page must not become a 500 because Bugsee is installed.
//
// `injectTraceIntoResponse` reconstructs the response to insert the trace <meta>. The fetch spec forbids a
// body on a NULL-BODY status (101/204/205/304), so `new Response('', { status: 304 })` throws TypeError —
// measured, not assumed. A 304 legally echoes the cached entity's `Content-Type: text/html`, so an ordinary
// conditional GET reached the reconstruct, threw out of the middleware, and Astro rendered its 500 page.
// The browser's cached-page path is about as hot as a route gets.
describe('null-body responses survive trace injection', () => {
  // A client whose context provider reports an ACTIVE trace, so `traceMetaTag` really produces a tag.
  // Without this every case takes the `tag === ''` early return and the whole block passes vacuously —
  // which is exactly what my first fixture did, caught by the 200 canary below.
  const traced = {
    getClient: () => ({
      getServiceProvider: () => ({
        getImmediate: () => ({
          getCurrent: () => ({
            trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: true },
          }),
        }),
      }),
    }),
  };

  it.each([204, 205, 304])('returns a %d untouched instead of throwing', async (status) => {
    const response = new Response(null, {
      status,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
    const out = await injectTraceIntoResponse(response, traced as never);
    expect(out.status).toBe(status);
  });

  it('still injects into a 200 HTML response — the guard must not disable injection', async () => {
    const response = new Response('<html><head></head><body>hi</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
    const out = await injectTraceIntoResponse(response, traced as never);
    expect(await out.text()).toContain('<meta');
  });
});

describe('createBugseeMiddleware — jsProfilingDocumentPolicy (Document-Policy: js-profiling)', () => {
  afterEach(() => setCarrierClient(undefined));
  const run = (option: unknown, response: Response) =>
    createBugseeMiddleware(
      option === undefined ? {} : ({ jsProfilingDocumentPolicy: option } as never),
    )(ctx(), async () => response);

  it('is OFF by default', async () => {
    expect(
      (await run(undefined, htmlResponse('<html></html>'))).headers.has('document-policy'),
    ).toBe(false);
  });

  it.each([
    [false],
    ['true'],
    [1],
    [null],
    [''],
  ])('%j stays OFF (only boolean true turns it on)', async (value) => {
    expect((await run(value, htmlResponse('<html></html>'))).headers.has('document-policy')).toBe(
      false,
    );
  });

  it('adds the header to an HTML response and keeps the body', async () => {
    const res = await run(true, htmlResponse('<html><head></head>ok</html>'));
    expect(res.headers.get('document-policy')).toBe('js-profiling');
    expect(await res.text()).toBe('<html><head></head>ok</html>');
  });

  it('also adds it to a trace-injected response (the rebuilt response keeps it)', async () => {
    setCarrierClient(fakeClient());
    const res = await run(true, htmlResponse('<html><head></head></html>'));
    expect(await res.text()).toContain('<meta name="traceparent"');
    expect(res.headers.get('document-policy')).toBe('js-profiling');
  });

  it('appends to an existing Document-Policy and keeps an existing js-profiling member', async () => {
    const own = new Response('x', {
      headers: { 'content-type': 'text/html', 'document-policy': 'force-load-at-top' },
    });
    expect((await run(true, own)).headers.get('document-policy')).toBe(
      'force-load-at-top, js-profiling',
    );
    const off = new Response('x', {
      headers: { 'content-type': 'text/html', 'document-policy': 'js-profiling=?0' },
    });
    expect((await run(true, off)).headers.get('document-policy')).toBe('js-profiling=?0');
  });

  it('leaves JSON, a redirect and a null-body response alone', async () => {
    const json = new Response('{}', { headers: { 'content-type': 'application/json' } });
    expect((await run(true, json)).headers.has('document-policy')).toBe(false);
    const redirect = new Response(null, { status: 302, headers: { location: '/x' } });
    expect((await run(true, redirect)).headers.has('document-policy')).toBe(false);
    const notModified = new Response(null, {
      status: 304,
      headers: { 'content-type': 'text/html' },
    });
    expect((await run(true, notModified)).status).toBe(304);
  });

  it('leaves a redirect alone even when it carries an HTML Content-Type', async () => {
    const redirect = new Response('<a href="/x">moved</a>', {
      status: 302,
      headers: { 'content-type': 'text/html', location: '/x' },
    });
    expect((await run(true, redirect)).headers.has('document-policy')).toBe(false);
    expect(withJsProfilingDocumentPolicy(htmlResponse('x')).headers.has('document-policy')).toBe(
      true,
    );
    const direct = new Response('x', { status: 301, headers: { 'content-type': 'text/html' } });
    expect(withJsProfilingDocumentPolicy(direct).headers.has('document-policy')).toBe(false);
  });

  it('a thrown route error is still reported and rethrown with the option on', async () => {
    const client = fakeClient();
    setCarrierClient(client);
    const boom = new Error('x');
    await expect(
      createBugseeMiddleware({ jsProfilingDocumentPolicy: true })(ctx(), async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(client.logException).toHaveBeenCalledTimes(1);
  });
});

describe('withJsProfilingDocumentPolicy', () => {
  it('returns the SAME response when its headers are mutable', () => {
    const res = htmlResponse('x');
    expect(withJsProfilingDocumentPolicy(res)).toBe(res);
    expect(res.headers.get('document-policy')).toBe('js-profiling');
  });

  it('copies a response with immutable headers (a proxied fetch result) and sets the header on the copy', async () => {
    const frozen = new Response('<p>hi</p>', {
      status: 201,
      statusText: 'Created',
      headers: { 'content-type': 'text/html', 'x-a': '1' },
    });
    Object.defineProperty(frozen, 'headers', {
      value: {
        get: (n: string) =>
          frozen.headers && new Headers({ 'content-type': 'text/html', 'x-a': '1' }).get(n),
        set: () => {
          throw new TypeError('immutable');
        },
        [Symbol.iterator]: () =>
          new Headers({ 'content-type': 'text/html', 'x-a': '1' })[Symbol.iterator](),
      },
    });
    const out = withJsProfilingDocumentPolicy(frozen);
    expect(out).not.toBe(frozen);
    expect(out.status).toBe(201);
    expect(out.statusText).toBe('Created');
    expect(out.headers.get('x-a')).toBe('1');
    expect(out.headers.get('document-policy')).toBe('js-profiling');
  });

  it('returns the original when even the copy cannot be built', () => {
    const res = new Response('x', { headers: { 'content-type': 'text/html' } });
    Object.defineProperty(res, 'headers', {
      get: () => ({
        get: () => 'text/html',
        set: () => {
          throw new TypeError('x');
        },
      }),
    });
    expect(withJsProfilingDocumentPolicy(res)).toBe(res);
  });

  it('never throws on a non-response', () => {
    expect(withJsProfilingDocumentPolicy(null as never)).toBeNull();
  });
});
