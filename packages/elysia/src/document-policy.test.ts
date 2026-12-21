import { Elysia } from 'elysia';
import { describe, expect, it, vi } from 'vitest';
import { setupElysia } from './index';

// `jsProfilingDocumentPolicy` against REAL Elysia (`app.handle` runs the real request lifecycle).
function build(options: Record<string, unknown> | undefined, plugin?: (app: Elysia) => Elysia) {
  const onError = vi.fn();
  let app = new Elysia();
  setupElysia(app as never, { getClient: () => undefined, onError, ...options } as never);
  if (plugin) app = plugin(app);
  app.get('/typed', ({ set }) => {
    set.headers['content-type'] = 'text/html; charset=utf-8';
    return '<html><body>hi</body></html>';
  });
  app.get(
    '/response',
    () => new Response('<p>r</p>', { headers: { 'content-type': 'text/html' } }),
  );
  app.get('/string', () => 'plain');
  app.get('/json', () => ({ ok: true }));
  app.get(
    '/own-response',
    () =>
      new Response('<p>own</p>', {
        headers: { 'content-type': 'text/html', 'document-policy': 'force-load-at-top' },
      }),
  );
  app.get(
    '/own-off',
    () =>
      new Response('<p>own</p>', {
        headers: { 'content-type': 'text/html', 'document-policy': 'js-profiling=?0' },
      }),
  );
  app.get('/own-set', ({ set }) => {
    set.headers['content-type'] = 'text/html';
    set.headers['document-policy'] = 'force-load-at-top';
    return '<p>own</p>';
  });
  app.get(
    '/redirect',
    () =>
      new Response(null, {
        status: 302,
        headers: { location: '/typed', 'content-type': 'text/html' },
      }),
  );
  app.get('/own-set-response', ({ set }) => {
    set.headers['Document-Policy'] = 'force-load-at-top';
    return new Response('<p>own</p>', { headers: { 'content-type': 'text/html' } });
  });
  app.get('/named-redirect', ({ set }) => {
    set.status = 'Found';
    set.headers.location = '/typed';
    set.headers['content-type'] = 'text/html';
    return '<a>moved</a>';
  });
  app.get('/status-override', ({ set }) => {
    set.status = 302;
    set.headers.location = '/typed';
    return new Response('<a>moved</a>', { headers: { 'content-type': 'text/html' } });
  });
  app.get('/status-both-a', ({ set }) => {
    set.status = 404;
    set.headers.location = '/typed';
    return new Response('<a>m</a>', { status: 302, headers: { 'content-type': 'text/html' } });
  });
  app.get('/status-both-b', ({ set }) => {
    set.status = 302;
    return new Response('<p>missing</p>', {
      status: 404,
      headers: { 'content-type': 'text/html' },
    });
  });
  app.get('/custom-307', ({ status, set }) => {
    set.headers['content-type'] = 'text/html';
    set.headers.location = '/typed';
    return status(307);
  });
  app.get('/custom-status', ({ status }) =>
    status(201, new Response('<p>made</p>', { headers: { 'content-type': 'text/html' } })),
  );
  app.get('/custom-redirect', ({ status, set }) => {
    set.headers['content-type'] = 'text/html';
    return status(302, '<a>moved</a>');
  });
  app.get('/inherited-type', ({ set }) => {
    set.headers['content-type'] = 'text/html';
    return new Response(new TextEncoder().encode('<p>inherited</p>'));
  });
  app.get('/inherited-both', ({ set }) => {
    set.headers['Content-Type'] = 'text/html';
    set.headers['Document-Policy'] = 'force-load-at-top';
    return new Response(new TextEncoder().encode('<p>inherited</p>'));
  });
  app.get('/boom', () => {
    throw new Error('route failed');
  });
  return { request: (path: string) => app.handle(new Request(`http://localhost${path}`)), onError };
}

describe('@bugsee/elysia: jsProfilingDocumentPolicy on real elysia', () => {
  it('is OFF by default, and a non-boolean value stays OFF and is reported', async () => {
    expect((await build(undefined).request('/typed')).headers.has('document-policy')).toBe(false);
    const bad = build({ jsProfilingDocumentPolicy: 'true' });
    expect((await bad.request('/typed')).headers.has('document-policy')).toBe(false);
    expect(bad.onError).toHaveBeenCalledTimes(1);
  });

  it('adds the header to an HTML response set through set.headers and to a returned HTML Response', async () => {
    const { request, onError } = build({ jsProfilingDocumentPolicy: true });
    for (const path of ['/typed', '/response']) {
      const res = await request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(res.headers.get('document-policy')).toBe('js-profiling');
    }
    expect(await (await request('/typed')).text()).toBe('<html><body>hi</body></html>');
    expect(onError).not.toHaveBeenCalled();
  });

  it('leaves plain text, JSON, redirects and errors alone', async () => {
    const { request } = build({ jsProfilingDocumentPolicy: true });
    for (const path of ['/string', '/json', '/boom', '/missing']) {
      expect((await request(path)).headers.has('document-policy')).toBe(false);
    }
    for (const path of ['/status-override', '/custom-redirect', '/status-both-a', '/custom-307']) {
      const res = await request(path);
      expect(res.status, path).toBe(
        path === '/custom-307' ? 307 : path === '/status-both-a' ? 302 : 302,
      );
      expect(res.headers.has('document-policy'), path).toBe(false);
    }
    const named = await request('/named-redirect');
    expect(named.status).toBe(302);
    expect(named.headers.has('document-policy')).toBe(false);
    const redirect = await request('/redirect');
    expect(redirect.status).toBe(302);
    expect(redirect.headers.has('document-policy')).toBe(false);
  });

  it('appends to the route own Document-Policy (on a Response and in set.headers) and keeps js-profiling=?0', async () => {
    const { request } = build({ jsProfilingDocumentPolicy: true });
    expect((await request('/own-response')).headers.get('document-policy')).toBe(
      'force-load-at-top, js-profiling',
    );
    expect((await request('/own-set-response')).headers.get('document-policy')).toBe(
      'force-load-at-top, js-profiling',
    );
    const both = await request('/status-both-b');
    expect(both.status).toBe(404);
    expect(both.headers.get('document-policy')).toBe('js-profiling');
    const custom = await request('/custom-status');
    expect(custom.status).toBe(201);
    expect(custom.headers.get('document-policy')).toBe('js-profiling');
    expect((await request('/inherited-type')).headers.get('document-policy')).toBe('js-profiling');
    expect((await request('/inherited-both')).headers.get('document-policy')).toBe(
      'force-load-at-top, js-profiling',
    );
    expect((await request('/own-set')).headers.get('document-policy')).toBe(
      'force-load-at-top, js-profiling',
    );
    expect((await request('/own-off')).headers.get('document-policy')).toBe('js-profiling=?0');
  });
});

describe('@bugsee/elysia: jsProfilingDocumentPolicy edge cases (structural hook driver)', () => {
  function hook(options: Record<string, unknown>) {
    let mapResponse: ((c: unknown) => unknown) | undefined;
    const app = {
      onRequest: () => app,
      onError: () => app,
      mapResponse: (fn: (c: unknown) => unknown) => {
        mapResponse ??= fn; // the first registered is the document-policy one
        return app;
      },
    };
    setupElysia(app as never, { getClient: () => undefined, ...options } as never);
    return (c: unknown) => mapResponse?.(c);
  }
  const immutable = (status = 200) => {
    const response = new Response('<p>x</p>', {
      status,
      headers: { 'content-type': 'text/html', 'x-a': '1' },
    });
    const real = response.headers;
    Object.defineProperty(response, 'headers', {
      value: {
        get: (n: string) => real.get(n),
        set: () => {
          throw new TypeError('immutable');
        },
        [Symbol.iterator]: () => real[Symbol.iterator](),
      },
    });
    return response;
  };

  it('leaves a returned Response whose headers are immutable exactly as it is (no replacement, set.headers untouched)', () => {
    const run = hook({ jsProfilingDocumentPolicy: true });
    const set = { headers: {} as Record<string, string> };
    expect(run({ request: {}, set, response: immutable() })).toBeUndefined();
    expect(set.headers).toEqual({});
  });

  it('returns nothing for a non-HTML immutable Response, a redirect status and a context without set.headers', () => {
    const run = hook({ jsProfilingDocumentPolicy: true });
    const json = immutable();
    Object.defineProperty(json.headers, 'get', { value: () => 'application/json' });
    expect(run({ request: {}, set: {}, response: json })).toBeUndefined();
    expect(run({ request: {}, set: { status: 302 }, response: 'x' })).toBeUndefined();
    const redirect = { headers: { 'content-type': 'text/html' } };
    expect(
      run({ request: {}, set: { headers: redirect.headers, status: 302 }, response: 'x' }),
    ).toBeUndefined();
    expect(redirect.headers).toEqual({ 'content-type': 'text/html' });
    expect(run({ request: {}, set: {}, response: '<p>' })).toBeUndefined();
  });

  it('never throws out of the hook', () => {
    const run = hook({ jsProfilingDocumentPolicy: true });
    expect(() => run(null)).not.toThrow();
  });
});
