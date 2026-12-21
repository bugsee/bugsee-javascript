import { createServer } from 'node:http';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupFastify } from './index';

// `jsProfilingDocumentPolicy` against REAL Fastify over real HTTP.
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

/** A real HTTP upstream: a `fetch()` of it yields a Response whose headers are immutable. */
async function upstream(): Promise<string> {
  const server = createServer((req, res) => {
    const headers: Record<string, string> = { 'content-type': 'text/html' };
    if (req.url === '/own') headers['document-policy'] = 'force-load-at-top';
    res.writeHead(200, headers).end('<p>up</p>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  closers.push(() => new Promise((r) => server.close(() => r(undefined))));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function serve(options: Record<string, unknown> | undefined) {
  const upstreamUrl = await upstream();
  const app = Fastify();
  const onError = vi.fn();
  setupFastify(app as never, { getClient: () => undefined, onError, ...options } as never);
  app.get('/html', (_req, reply) => reply.type('text/html').send('<html><body>hi</body></html>'));
  app.get('/json', () => ({ ok: true }));
  app.get('/text', () => 'plain');
  app.get('/own', (_req, reply) =>
    reply.header('Document-Policy', 'force-load-at-top').type('text/html').send('<p>own</p>'),
  );
  app.get('/own-list', (_req, reply) =>
    reply.header('Document-Policy', ['force-load-at-top']).type('text/html').send('<p>own</p>'),
  );
  app.get(
    '/native',
    () => new Response('<html>native</html>', { headers: { 'content-type': 'text/html' } }),
  );
  app.get(
    '/native-own',
    () =>
      new Response('<p>n</p>', {
        headers: { 'content-type': 'text/html', 'document-policy': 'force-load-at-top' },
      }),
  );
  app.get(
    '/native-json',
    () => new Response('{}', { headers: { 'content-type': 'application/json' } }),
  );
  app.get(
    '/native-redirect',
    () =>
      new Response('<a>m</a>', {
        status: 302,
        headers: { 'content-type': 'text/html', location: '/html' },
      }),
  );
  app.get('/native-immutable', async () => fetch(`${upstreamUrl}/`));
  app.get('/native-immutable-own', async () => fetch(`${upstreamUrl}/own`));
  app.get('/native-reply-policy', (_req, reply) => {
    reply.header('Document-Policy', 'force-load-at-top');
    return new Response('<p>n</p>', { headers: { 'content-type': 'text/html' } });
  });
  app.get('/native-reply-type', (_req, reply) => {
    reply.type('text/html');
    return new Response(new TextEncoder().encode('<p>n</p>'));
  });
  app.get('/own-off', (_req, reply) =>
    reply.header('Document-Policy', 'js-profiling=?0').type('text/html').send('<p>own</p>'),
  );
  app.get('/redirect', (_req, reply) => reply.type('text/html').redirect('/html'));
  app.get('/boom', () => {
    throw new Error('route failed');
  });
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  closers.push(() => app.close());
  const get = (path: string) =>
    fetch(`${url}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  return { get, onError };
}

describe('@bugsee/fastify: jsProfilingDocumentPolicy on real fastify', () => {
  it('is OFF by default, and a non-boolean value stays OFF and is reported', async () => {
    expect((await (await serve(undefined)).get('/html')).headers.has('document-policy')).toBe(
      false,
    );
    const bad = await serve({ jsProfilingDocumentPolicy: 'true' });
    expect((await bad.get('/html')).headers.has('document-policy')).toBe(false);
    expect(bad.onError).toHaveBeenCalledTimes(1);
  });

  it('adds the header to an HTML response and keeps the body', async () => {
    const { get, onError } = await serve({ jsProfilingDocumentPolicy: true });
    const res = await get('/html');
    expect(res.headers.get('document-policy')).toBe('js-profiling');
    expect(await res.text()).toBe('<html><body>hi</body></html>');
    expect(onError).not.toHaveBeenCalled();
  });

  it('leaves JSON, plain text, redirects and fastify JSON errors alone', async () => {
    const { get } = await serve({ jsProfilingDocumentPolicy: true });
    for (const path of ['/json', '/text', '/boom', '/missing']) {
      expect((await get(path)).headers.has('document-policy')).toBe(false);
    }
    const redirect = await get('/redirect');
    expect(redirect.status).toBe(302);
    expect(redirect.headers.has('document-policy')).toBe(false);
  });

  it('appends to the route own Document-Policy and keeps js-profiling=?0', async () => {
    const { get } = await serve({ jsProfilingDocumentPolicy: true });
    expect((await get('/own')).headers.get('document-policy')).toBe(
      'force-load-at-top, js-profiling',
    );
    expect((await get('/own-list')).headers.get('document-policy')).toBe(
      'force-load-at-top, js-profiling',
    );
    expect((await get('/own-off')).headers.get('document-policy')).toBe('js-profiling=?0');
  });

  it('handles a route that returns a native Response (status and headers are copied after onSend)', async () => {
    const { get } = await serve({ jsProfilingDocumentPolicy: true });
    const native = await get('/native');
    expect(native.headers.get('document-policy')).toBe('js-profiling');
    expect(await native.text()).toBe('<html>native</html>');
    expect((await get('/native-own')).headers.get('document-policy')).toBe(
      'force-load-at-top, js-profiling',
    );
    expect((await get('/native-reply-policy')).headers.get('document-policy')).toBe(
      'force-load-at-top, js-profiling',
    );
    expect((await get('/native-reply-type')).headers.get('document-policy')).toBe('js-profiling');
    expect((await get('/native-json')).headers.has('document-policy')).toBe(false);
    const redirect = await get('/native-redirect');
    expect(redirect.status).toBe(302);
    expect(redirect.headers.has('document-policy')).toBe(false);
  });

  it('handles a returned fetch() Response with immutable headers', async () => {
    const { get } = await serve({ jsProfilingDocumentPolicy: true });
    const proxied = await get('/native-immutable');
    expect(proxied.headers.get('document-policy')).toBe('js-profiling');
    expect(await proxied.text()).toBe('<p>up</p>');
    // its own policy wins over the reply's and cannot be extended: left as the upstream sent it
    expect((await get('/native-immutable-own')).headers.get('document-policy')).toBe(
      'force-load-at-top',
    );
  });
});
