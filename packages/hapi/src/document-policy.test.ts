import Hapi from '@hapi/hapi';
import { describe, expect, it, vi } from 'vitest';
import { setupHapi } from './index';

// `jsProfilingDocumentPolicy` against REAL hapi (server.inject runs the real request lifecycle and response writer).
function build(options: Record<string, unknown> | undefined) {
  const server = Hapi.server();
  const onError = vi.fn();
  setupHapi(server as never, { getClient: () => undefined, onError, ...options } as never);
  server.route({ method: 'GET', path: '/string', handler: () => '<html><body>hi</body></html>' });
  server.route({
    method: 'GET',
    path: '/typed',
    handler: (_r, h) => h.response('<p>typed</p>').type('text/html'),
  });
  server.route({
    method: 'GET',
    path: '/plain-typed',
    handler: (_r, h) => h.response('x').type('text/plain'),
  });
  server.route({ method: 'GET', path: '/empty', handler: () => '' });
  server.route({
    method: 'GET',
    path: '/empty-typed',
    handler: (_r, h) => h.response().type('text/html'),
  });
  server.route({
    method: 'GET',
    path: '/empty-buffer',
    handler: (_r, h) => h.response(Buffer.alloc(0)).type('text/html'),
  });
  server.route({
    method: 'GET',
    path: '/buffer',
    handler: (_r, h) => h.response(Buffer.from('<p>b</p>')).type('text/html'),
  });
  server.route({ method: 'GET', path: '/json', handler: () => ({ ok: true }) });
  server.route({
    method: 'GET',
    path: '/own',
    handler: (_r, h) =>
      h.response('<p>own</p>').type('text/html').header('Document-Policy', 'force-load-at-top'),
  });
  server.route({
    method: 'GET',
    path: '/own-off',
    handler: (_r, h) => h.response('<p>own</p>').header('Document-Policy', 'js-profiling=?0'),
  });
  server.route({
    method: 'GET',
    path: '/html-redirect',
    handler: (_r, h) => h.response('<a>moved</a>').type('text/html').code(302),
  });
  server.route({
    method: 'GET',
    path: '/html-204',
    handler: (_r, h) => h.response('<p>x</p>').type('text/html').code(204),
  });
  server.route({
    method: 'GET',
    path: '/html-404',
    handler: (_r, h) => h.response('<p>nope</p>').type('text/html').code(404),
  });
  server.route({ method: 'GET', path: '/redirect', handler: (_r, h) => h.redirect('/string') });
  server.route({
    method: 'GET',
    path: '/boom',
    handler: () => {
      throw new Error('route failed');
    },
  });
  return { inject: (url: string) => server.inject(url), onError };
}

describe('@bugsee/hapi: jsProfilingDocumentPolicy on real hapi', () => {
  it('is OFF by default, and a non-boolean value stays OFF and is reported', async () => {
    expect((await build(undefined).inject('/string')).headers['document-policy']).toBeUndefined();
    const bad = build({ jsProfilingDocumentPolicy: 1 });
    expect((await bad.inject('/string')).headers['document-policy']).toBeUndefined();
    expect(bad.onError).toHaveBeenCalledTimes(1);
  });

  it('adds the header to a string (default text/html) and an explicit text/html response', async () => {
    const { inject, onError } = build({ jsProfilingDocumentPolicy: true });
    for (const path of ['/string', '/typed', '/buffer']) {
      const res = await inject(path);
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.headers['document-policy']).toBe('js-profiling');
    }
    expect((await inject('/string')).payload).toBe('<html><body>hi</body></html>');
    expect(onError).not.toHaveBeenCalled();
  });

  it('leaves JSON, an explicit non-HTML type, redirects and Boom errors alone', async () => {
    const { inject } = build({ jsProfilingDocumentPolicy: true });
    for (const path of [
      '/json',
      '/empty',
      '/empty-typed',
      '/empty-buffer',
      '/plain-typed',
      '/boom',
      '/missing',
    ]) {
      expect((await inject(path)).headers['document-policy']).toBeUndefined();
    }
    for (const path of ['/html-redirect', '/html-204']) {
      expect((await inject(path)).headers['document-policy'], path).toBeUndefined();
    }
    expect((await inject('/html-404')).headers['document-policy']).toBe('js-profiling');
    const redirect = await inject('/redirect');
    expect(redirect.statusCode).toBe(302);
    expect(redirect.headers['document-policy']).toBeUndefined();
  });

  it('appends to the route own Document-Policy and keeps js-profiling=?0', async () => {
    const { inject } = build({ jsProfilingDocumentPolicy: true });
    expect((await inject('/own')).headers['document-policy']).toBe(
      'force-load-at-top, js-profiling',
    );
    expect((await inject('/own-off')).headers['document-policy']).toBe('js-profiling=?0');
  });

  it('covers a page built by an onPreResponse extension registered BEFORE setupHapi, not after it (hapi runs extensions in registration order)', async () => {
    const make = (setupFirst: boolean) => {
      const server = Hapi.server();
      const ext = () =>
        server.ext('onPreResponse', (request, h) =>
          (request.response as { isBoom?: boolean }).isBoom
            ? h.response('<h1>not found</h1>').type('text/html').code(404)
            : h.continue,
        );
      if (setupFirst)
        setupHapi(
          server as never,
          { getClient: () => undefined, jsProfilingDocumentPolicy: true } as never,
        );
      ext();
      if (!setupFirst)
        setupHapi(
          server as never,
          { getClient: () => undefined, jsProfilingDocumentPolicy: true } as never,
        );
      return server.inject('/missing');
    };
    expect((await make(false)).headers['document-policy']).toBe('js-profiling');
    expect((await make(true)).headers['document-policy']).toBeUndefined();
  });
});
