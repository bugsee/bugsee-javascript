import type { AddressInfo } from 'node:net';
import Koa from 'koa';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bugseeKoa } from './middleware';
import { setupKoa } from './setup';

// `jsProfilingDocumentPolicy` against REAL Koa over real HTTP.
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function serve(options: Record<string, unknown> | undefined, viaSetup = false) {
  const app = new Koa();
  const onError = vi.fn();
  const adapter = { getClient: () => undefined, onError, ...options } as never;
  if (viaSetup) setupKoa(app as never, adapter);
  else app.use(bugseeKoa(adapter) as never);
  app.use((ctx) => {
    switch (ctx.path) {
      case '/html':
        ctx.type = 'html';
        ctx.body = '<html><body>hi</body></html>';
        return;
      case '/json':
        ctx.body = { ok: true };
        return;
      case '/text':
        ctx.body = 'plain';
        return;
      case '/own':
        ctx.set('Document-Policy', 'force-load-at-top');
        ctx.type = 'html';
        ctx.body = '<p>own</p>';
        return;
      case '/own-off':
        ctx.set('Document-Policy', 'js-profiling=?0');
        ctx.type = 'html';
        ctx.body = '<p>own</p>';
        return;
      case '/redirect':
        ctx.redirect('/html');
        return;
      case '/boom':
        throw new Error('route failed');
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  closers.push(() => new Promise((r) => server.close(() => r(undefined))));
  const { port } = server.address() as AddressInfo;
  const get = (path: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
  return { get, onError };
}

describe('@bugsee/koa: jsProfilingDocumentPolicy on real koa', () => {
  it('is OFF by default, and a non-boolean value stays OFF and is reported', async () => {
    expect((await (await serve(undefined)).get('/html')).headers.has('document-policy')).toBe(
      false,
    );
    const bad = await serve({ jsProfilingDocumentPolicy: 1 });
    expect((await bad.get('/html')).headers.has('document-policy')).toBe(false);
    expect(bad.onError).toHaveBeenCalledTimes(1);
  });

  it('adds the header to an HTML response, through bugseeKoa and setupKoa', async () => {
    for (const viaSetup of [false, true]) {
      const { get, onError } = await serve({ jsProfilingDocumentPolicy: true }, viaSetup);
      const res = await get('/html');
      expect(res.headers.get('document-policy')).toBe('js-profiling');
      expect(await res.text()).toBe('<html><body>hi</body></html>');
      expect(onError).not.toHaveBeenCalled();
    }
  });

  it('leaves JSON, plain text, redirects and a thrown error alone', async () => {
    const { get } = await serve({ jsProfilingDocumentPolicy: true });
    for (const path of ['/json', '/text', '/boom']) {
      expect((await get(path)).headers.has('document-policy')).toBe(false);
    }
    const redirect = await get('/redirect', { accept: 'text/html' }); // koa answers an HTML redirect for this Accept
    expect(redirect.status).toBe(302);
    expect(redirect.headers.has('document-policy')).toBe(false);
  });

  it('appends to the route own Document-Policy and keeps js-profiling=?0', async () => {
    const { get } = await serve({ jsProfilingDocumentPolicy: true });
    expect((await get('/own')).headers.get('document-policy')).toBe(
      'force-load-at-top, js-profiling',
    );
    expect((await get('/own-off')).headers.get('document-policy')).toBe('js-profiling=?0');
  });
});
