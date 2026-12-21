import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupFastify } from './index';

// `jsProfilingDocumentPolicy` against REAL Fastify over real HTTP.
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function serve(options: Record<string, unknown> | undefined) {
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
});
