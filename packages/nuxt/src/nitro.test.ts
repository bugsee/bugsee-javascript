import { type NitroEventLike, renderAttribution } from '@bugsee/adapter-kit';
import { setCarrierClient } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Stub the shared kit's traceMetaTag so we control what render:html injects; keep reportServerError REAL
// (the error-path tests assert on the client directly through it).
const { traceMetaTag } = vi.hoisted(() => ({
  traceMetaTag: vi.fn<(options?: { getClient?: () => unknown }) => string>(() => ''),
}));
vi.mock('@bugsee/adapter-kit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@bugsee/adapter-kit')>()),
  traceMetaTag,
}));

import {
  installBugseeNitro,
  type NitroAppLike,
  type NitroRenderHtmlContext,
  type NitroRenderResponse,
} from './nitro';

/** A fake Nitro app that captures the registered `error` + `render:html` hook handlers. */
function fakeNitro() {
  let errorHandler: ((error: unknown, context?: unknown) => void) | undefined;
  let renderHandler: ((html: NitroRenderHtmlContext) => void) | undefined;
  let responseHandler:
    | ((response: NitroRenderResponse, context?: { event?: NitroEventLike }) => void)
    | undefined;
  const nitroApp: NitroAppLike = {
    hooks: {
      hook(event, handler) {
        if (event === 'error') errorHandler = handler as typeof errorHandler;
        if (event === 'render:html') renderHandler = handler as typeof renderHandler;
        if (event === 'render:response') responseHandler = handler as typeof responseHandler;
      },
    },
  };
  return {
    nitroApp,
    fireError: (e: unknown, ctx?: unknown) => errorHandler?.(e, ctx),
    hasRenderHook: () => renderHandler !== undefined,
    fireRender: (html: NitroRenderHtmlContext) => renderHandler?.(html),
    hasResponseHook: () => responseHandler !== undefined,
    fireResponse: (response: NitroRenderResponse, context?: { event?: NitroEventLike }) =>
      responseHandler?.(response, context),
  };
}

function fakeClient() {
  return {
    event: vi.fn<(name: string, params?: Record<string, unknown>) => void>(),
    logException: vi.fn(async () => ({ ok: true }) as const),
  };
}

const NAME = 'nuxt.request-error';

/** The attribution text of the first `logException` call. */
const descriptionOf = (client: ReturnType<typeof fakeClient>): string =>
  (client.logException.mock.calls[0] as unknown as [unknown, { extraDescription: string }])[1]
    .extraDescription;

describe('installBugseeNitro: handled by provenance (#689)', () => {
  it.each([
    [['request'], true],
    [['request', 'response'], true],
    [['response'], true],
    [['unhandledRejection'], true],
    [['uncaughtException'], true],
    [['ssr', 'error-page'], true],
    [['plugin'], true],
    [undefined, true], // Nitro 3 tags nothing for h3's request error: cannot be told from an app's own captureError
    [[], true],
    [['ssr', 'async-data'], false], // surfaced to the app through asyncData.error
    [['cache'], false], // Nitro logs it and carries on
  ] as const)('tags %j files unhandled=%s', (tags, unhandled) => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitro(nitroApp, { appToken: 'tok', launch: () => client as never });
    fireError(new Error('x'), tags === undefined ? undefined : { tags: [...tags] });
    const options = (client.logException.mock.calls[0] as unknown as [unknown, unknown])[1] as {
      mechanism?: string;
      unhandled?: boolean;
    };
    expect(options.mechanism).toBe('http-error');
    expect('unhandled' in options).toBe(unhandled);
    expect(options.unhandled === true).toBe(unhandled);
  });
});

describe('installBugseeNitro', () => {
  // `relaunch()` stops the launched client and starts another; the hooks installed ONCE at server start
  // must follow it, never keep reporting into the stopped one.
  it('reports and injects trace meta through the CURRENT carrier client after a relaunch', () => {
    const carrier = {};
    const first = fakeClient();
    const second = fakeClient();
    const { nitroApp, fireError, fireRender } = fakeNitro();
    installBugseeNitro(nitroApp, {
      appToken: 'tok',
      carrier,
      launch: () => {
        setCarrierClient(first, carrier);
        return first as never;
      },
    });
    setCarrierClient(second, carrier); // what relaunch() does

    fireError(new Error('after relaunch'), { event: { method: 'GET', path: '/x' } });
    expect(second.logException).toHaveBeenCalledTimes(1);
    expect(descriptionOf(second)).toBe(renderAttribution(NAME, { method: 'GET', path: '/x' }));
    expect(second.event).not.toHaveBeenCalled();
    expect(first.logException).not.toHaveBeenCalled();

    traceMetaTag.mockImplementation((o) =>
      (o?.getClient?.() as unknown) === second ? '<meta c2>' : '<meta c1>',
    );
    const html = { head: [] as string[] };
    fireRender(html);
    expect(html.head).toEqual(['<meta c2>']);
  });

  it('falls back to the launched client while the carrier slot is empty', () => {
    const carrier = {};
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitro(nitroApp, { appToken: 'tok', carrier, launch: () => client as never });
    fireError(new Error('x'));
    expect(client.logException).toHaveBeenCalledTimes(1);
  });

  afterEach(() => {
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
    traceMetaTag.mockReset();
    traceMetaTag.mockReturnValue('');
  });

  it('launches the node SDK with the appToken + forwarded options, returns the client', () => {
    const client = fakeClient();
    const launch = vi.fn(() => client as never);
    const { nitroApp } = fakeNitro();

    const result = installBugseeNitro(nitroApp, {
      appToken: 'tok',
      captureNetwork: false,
      launch,
    });

    expect(launch).toHaveBeenCalledWith('tok', { captureNetwork: false }); // appToken + launch opts, no appToken/launch leaked
    expect(result).toBe(client);
  });

  it('reports a server error (5xx / non-H3) via the Nitro error hook, with route attribution', () => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitro(nitroApp, { appToken: 'tok', launch: () => client as never });

    const err = new Error('nitro boom');
    fireError(err, { event: { method: 'POST', path: '/api/x' }, tags: ['request'] });

    expect(client.logException).toHaveBeenCalledWith(
      err,
      expect.objectContaining({ mechanism: 'http-error', detected: true, unhandled: true }),
    );
    expect(descriptionOf(client)).toBe(
      renderAttribution(NAME, { method: 'POST', path: '/api/x', tags: ['request'] }),
    );
    // the attribution rides the report: never written to the application-owned events.user stream
    expect(client.event).not.toHaveBeenCalled();
  });

  it('never writes the request query (or a fragment / userinfo) into the report description', () => {
    const canary = 'secret-canary-4f9a';
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitro(nitroApp, { appToken: 'tok', launch: () => client as never });
    fireError(new Error('boom'), {
      event: { method: 'GET', path: `/api/boom?token=${canary}&foo=bar#f=${canary}` },
    });
    const description = descriptionOf(client);
    expect(description).not.toContain(canary);
    expect(description).toContain('path: /api/boom');
  });

  // Round 22: the hook read `error.statusCode` and the context's event / tags as arguments, before reportServerError's own guard: a
  // throwing getter threw out of Nitro's `error` hook (the hooks after it skipped). It reports with what it can read.
  it('an unreadable error / context never throws out of the hook: the error is reported', () => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitro(nitroApp, { appToken: 'tok', launch: () => client as never });
    const err = Object.defineProperty(new Error('hostile'), 'statusCode', {
      get() {
        throw new Error('statusCode getter');
      },
    });
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    expect(() => fireError(err, { event: revocable.proxy, tags: ['request'] })).not.toThrow();
    // compared by identity: a deep-equality matcher would read the throwing getter itself
    expect(client.logException).toHaveBeenCalledTimes(1);
    const [reported, opts] = client.logException.mock.calls[0] as unknown as [
      unknown,
      { mechanism?: string; unhandled?: boolean },
    ];
    expect(reported === err).toBe(true);
    expect(opts.mechanism).toBe('http-error');
    expect(opts.unhandled).toBe(true);
  });

  it('does NOT report an expected H3 client error (statusCode < 500, e.g. 404/422)', () => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitro(nitroApp, { appToken: 'tok', launch: () => client as never });

    fireError({ statusCode: 404, message: 'Not Found' });
    fireError({ statusCode: 422, message: 'Unprocessable' });

    expect(client.logException).not.toHaveBeenCalled();
    expect(client.event).not.toHaveBeenCalled();
  });

  it('DOES report a 5xx H3 error (statusCode >= 500 is a real crash)', () => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitro(nitroApp, { appToken: 'tok', launch: () => client as never });

    fireError({ statusCode: 500, message: 'boom' });
    expect(client.logException).toHaveBeenCalledTimes(1);
  });

  it('reports with minimal attribution when the error context is absent', () => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitro(nitroApp, { appToken: 'tok', launch: () => client as never });

    fireError(new Error('x')); // no context
    // The bare header, no `key:` line: a `{ method: undefined, ... }` bag must not reach the report as
    // `method: undefined` text.
    expect(descriptionOf(client)).toBe(renderAttribution(NAME));
    expect(descriptionOf(client)).not.toContain('\n');
    expect(client.logException).toHaveBeenCalledTimes(1);
  });

  // Nitro's `error` hook is fired from several places, and only the request path carries an H3 event: an
  // `unhandledRejection`/`plugin`-tagged error arrives with a context that has NO `event` at all. A throw
  // here would replace the app's error with ours inside Nitro's own error handling.
  it('reports when the context carries tags but NO h3 event (unhandledRejection path)', () => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitro(nitroApp, { appToken: 'tok', launch: () => client as never });

    const err = new Error('rejected');
    expect(() => fireError(err, { tags: ['unhandledRejection'] })).not.toThrow();

    expect(client.logException).toHaveBeenCalledWith(
      err,
      expect.objectContaining({ mechanism: 'http-error', detected: true, unhandled: true }),
    );
    expect(descriptionOf(client)).toBe(renderAttribution(NAME, { tags: ['unhandledRejection'] }));
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'plain string failure'],
    ['a number', 42],
  ])('reports a non-object thrown value (%s) without throwing', (_label, thrown) => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitro(nitroApp, { appToken: 'tok', launch: () => client as never });

    // The H3-status probe must tolerate anything Nitro hands it — `null?.statusCode` is the whole point of
    // the optional chain.
    expect(() => fireError(thrown, { tags: ['request'] })).not.toThrow();
    expect(client.logException).toHaveBeenCalledWith(
      thrown,
      expect.objectContaining({
        mechanism: 'http-error',
        detected: true,
        unhandled: true,
        callSiteStack: expect.any(String),
      }),
    );
  });

  it('omits `tags` entirely when Nitro passes an EMPTY tag list', () => {
    const client = fakeClient();
    const { nitroApp, fireError } = fakeNitro();
    installBugseeNitro(nitroApp, { appToken: 'tok', launch: () => client as never });

    fireError(new Error('x'), { event: { method: 'GET', path: '/' }, tags: [] });

    // An empty `tags: []` is noise on the report — the guard exists to keep it off the wire.
    expect(descriptionOf(client)).toBe(renderAttribution(NAME, { method: 'GET', path: '/' }));
    expect(descriptionOf(client)).not.toContain('tags');
  });

  it('injects the trace <meta> into the SSR <head> (render:html), reading the launched client', () => {
    const client = fakeClient();
    const { nitroApp, fireRender } = fakeNitro();
    traceMetaTag.mockReturnValue('<meta name="traceparent" content="00-t-s-01">');
    installBugseeNitro(nitroApp, { appToken: 'tok', launch: () => client as never });

    const html: NitroRenderHtmlContext = { head: ['<title>x</title>'] };
    fireRender(html);

    expect(html.head).toContain('<meta name="traceparent" content="00-t-s-01">');
    // reads the trace through the launched client (so the tag is THIS instance's active request trace)
    const getClient = traceMetaTag.mock.calls[0]?.[0]?.getClient;
    expect(getClient?.()).toBe(client);
  });

  it('injects NOTHING when no server trace is active (traceMetaTag → "")', () => {
    const { nitroApp, fireRender } = fakeNitro();
    traceMetaTag.mockReturnValue('');
    installBugseeNitro(nitroApp, { appToken: 'tok', launch: () => fakeClient() as never });

    const html: NitroRenderHtmlContext = { head: [] };
    fireRender(html);

    expect(html.head).toEqual([]); // no empty/garbage tag pushed
  });

  it('never breaks SSR rendering if the head injection throws (best-effort)', () => {
    const { nitroApp, fireRender } = fakeNitro();
    traceMetaTag.mockReturnValue('<meta name="traceparent" content="00-t-s-01">');
    installBugseeNitro(nitroApp, { appToken: 'tok', launch: () => fakeClient() as never });

    // A non-conformant host whose head.push throws must not break the render.
    const hostileHtml = {
      head: {
        push() {
          throw new Error('frozen head');
        },
      },
    } as unknown as NitroRenderHtmlContext;
    expect(() => fireRender(hostileHtml)).not.toThrow();
  });

  it('does NOT register the render:html hook when injectTraceMeta is false', () => {
    const { nitroApp, hasRenderHook } = fakeNitro();
    installBugseeNitro(nitroApp, {
      appToken: 'tok',
      injectTraceMeta: false,
      launch: () => fakeClient() as never,
    });
    expect(hasRenderHook()).toBe(false);
  });

  // truthiness meant `'false'` and `1` kept injecting the trace id into every SSR page while `null`/`0`
  // turned it off silently. It emits ids into the HTML, so an invalid value is OFF and reported.
  it.each([
    ['false', '"false"'],
    ['true', '"true"'],
    [1, '1'],
    [0, '0'],
    [null, 'null'],
    ['', '""'],
    [{}, '[object Object]'],
  ])('an invalid injectTraceMeta %j registers NO render:html hook and is reported', (value, text) => {
    const { nitroApp, hasRenderHook } = fakeNitro();
    const onError = vi.fn();
    installBugseeNitro(nitroApp, {
      appToken: 'tok',
      injectTraceMeta: value as never,
      onError,
      launch: () => fakeClient() as never,
    });
    expect(hasRenderHook()).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    const message = (onError.mock.calls[0]?.[0] as Error).message;
    expect(message).toContain('injectTraceMeta');
    expect(message).toContain('OFF');
    expect(message).toContain(`got ${text}`);
  });

  it.each([
    [undefined],
    [true],
  ])('injectTraceMeta %j registers the hook and reports nothing', (value) => {
    const { nitroApp, hasRenderHook } = fakeNitro();
    const onError = vi.fn();
    installBugseeNitro(nitroApp, {
      appToken: 'tok',
      ...(value === undefined ? {} : { injectTraceMeta: value }),
      onError,
      launch: () => fakeClient() as never,
    });
    expect(hasRenderHook()).toBe(true);
    expect(onError).not.toHaveBeenCalled();
  });

  it('an explicit false is silent, and a rethrowing onError cannot break installing the hooks', () => {
    const quiet = vi.fn();
    installBugseeNitro(fakeNitro().nitroApp, {
      appToken: 'tok',
      injectTraceMeta: false,
      onError: quiet,
      launch: () => fakeClient() as never,
    });
    expect(quiet).not.toHaveBeenCalled();
    const { nitroApp } = fakeNitro();
    expect(() =>
      installBugseeNitro(nitroApp, {
        appToken: 'tok',
        injectTraceMeta: 'no' as never,
        onError: () => {
          throw new Error('the host sink rethrows');
        },
        launch: () => fakeClient() as never,
      }),
    ).not.toThrow();
  });
});

describe('installBugseeNitro: jsProfilingDocumentPolicy (Document-Policy: js-profiling)', () => {
  const install = (value: unknown, onError = vi.fn()) => {
    const nitro = fakeNitro();
    installBugseeNitro(nitro.nitroApp, {
      appToken: 'tok',
      ...(value === undefined ? {} : { jsProfilingDocumentPolicy: value as never }),
      onError,
      launch: () => fakeClient() as never,
    });
    return { ...nitro, onError };
  };

  it('is OFF by default: no render:response hook', () => {
    const { hasResponseHook, onError } = install(undefined);
    expect(hasResponseHook()).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it('false registers no hook and reports nothing', () => {
    const { hasResponseHook, onError } = install(false);
    expect(hasResponseHook()).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it('adds the header to an HTML response', () => {
    const { fireResponse, onError } = install(true);
    const response = {
      headers: { 'content-type': 'text/html;charset=utf-8' } as Record<string, string>,
    };
    fireResponse(response);
    expect(response.headers['Document-Policy']).toBe('js-profiling');
    expect(onError).not.toHaveBeenCalled();
  });

  it('appends to an existing Document-Policy instead of overwriting it', () => {
    const { fireResponse } = install(true);
    const response = {
      headers: { 'content-type': 'text/html', 'document-policy': 'force-load-at-top' } as Record<
        string,
        string
      >,
    };
    fireResponse(response);
    expect(response.headers['document-policy']).toBe('force-load-at-top, js-profiling');
    expect(Object.keys(response.headers)).toHaveLength(2);
  });

  it('keeps a Document-Policy set earlier on the event (route rules / middleware) when the record lacks it', () => {
    const { fireResponse } = install(true);
    const response = { headers: { 'content-type': 'text/html' } as Record<string, string> };
    fireResponse(response, {
      event: { node: { res: { getHeader: () => 'force-load-at-top' } } },
    });
    expect(response.headers['Document-Policy']).toBe('force-load-at-top, js-profiling');
  });

  it('leaves a non-HTML response alone', () => {
    const { fireResponse } = install(true);
    const response = { headers: { 'content-type': 'application/json' } as Record<string, string> };
    fireResponse(response);
    expect(response.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('survives a response without headers', () => {
    const { fireResponse } = install(true);
    expect(() => fireResponse(undefined as never)).not.toThrow();
  });

  it.each([
    ['true', '"true"'],
    [1, '1'],
    [0, '0'],
    [null, 'null'],
    ['', '""'],
  ])('an invalid value %j stays OFF and is reported', (value, text) => {
    const { hasResponseHook, onError } = install(value);
    expect(hasResponseHook()).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    const message = (onError.mock.calls[0]?.[0] as Error).message;
    expect(message).toContain('jsProfilingDocumentPolicy');
    expect(message).toContain('OFF');
    expect(message).toContain(`got ${text}`);
  });
});
