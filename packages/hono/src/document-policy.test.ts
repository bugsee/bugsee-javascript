import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { Hono as Hono4 } from 'hono4';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bugseeHono } from './middleware';
import { setupHono } from './setup';

// `jsProfilingDocumentPolicy` against REAL Hono (5 and 4): the header must land on HTML responses only.
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

/** A real HTTP upstream: a `fetch()` of it yields a Response whose headers are immutable. */
async function upstream(): Promise<string> {
  const server = createServer((req, res) => {
    const [status, type, body] =
      req.url === '/json'
        ? [200, 'application/json', '{}']
        : req.url === '/moved'
          ? [301, 'text/html', '<a>moved</a>']
          : [200, 'text/html', '<p>proxied</p>'];
    res.writeHead(status, { 'content-type': type, 'x-up': '1' }).end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  closers.push(() => new Promise((r) => server.close(() => r(undefined))));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe.each([
  ['hono 5', Hono],
  ['hono 4', Hono4 as unknown as typeof Hono],
] as const)('@bugsee/hono: jsProfilingDocumentPolicy on real %s', (_name, HonoApp) => {
  const build = async (options: Record<string, unknown> | undefined, viaSetup = false) => {
    const app = new HonoApp();
    const onError = vi.fn();
    const adapter = { getClient: () => undefined, onError, ...options } as never;
    if (viaSetup) setupHono(app as never, adapter);
    else app.use('*', bugseeHono(adapter) as never);
    const up = await upstream();
    app.get('/html', (c) => c.html('<html><body>hi</body></html>'));
    app.get('/json', (c) => c.json({ ok: true }));
    app.get('/text', (c) => c.text('plain'));
    app.get('/own', (c) => {
      c.header('Document-Policy', 'force-load-at-top');
      return c.html('<p>own</p>');
    });
    app.get('/own-off', (c) => {
      c.header('Document-Policy', 'js-profiling=?0');
      return c.html('<p>own</p>');
    });
    app.get('/proxied', () => fetch(`${up}/`));
    app.get('/proxied-json', () => fetch(`${up}/json`));
    app.get('/proxied-moved', () => fetch(`${up}/moved`, { redirect: 'manual' }));
    app.get(
      '/redirect-html',
      () =>
        new Response('<a>moved</a>', {
          status: 302,
          headers: { 'content-type': 'text/html', location: '/html' },
        }),
    );
    app.get('/boom', () => {
      throw new Error('route failed');
    });
    return { request: (path: string) => app.request(path), onError };
  };

  it('is OFF by default, and a non-boolean value stays OFF and is reported', async () => {
    expect((await (await build(undefined)).request('/html')).headers.has('document-policy')).toBe(
      false,
    );
    const bad = await build({ jsProfilingDocumentPolicy: 'yes' });
    expect((await bad.request('/html')).headers.has('document-policy')).toBe(false);
    expect(bad.onError).toHaveBeenCalledTimes(1);
  });

  it('adds the header to an HTML response (through bugseeHono and setupHono) and keeps the body', async () => {
    for (const viaSetup of [false, true]) {
      const { request, onError } = await build({ jsProfilingDocumentPolicy: true }, viaSetup);
      const res = await request('/html');
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(res.headers.get('document-policy')).toBe('js-profiling');
      expect(await res.text()).toBe('<html><body>hi</body></html>');
      expect(onError).not.toHaveBeenCalled();
    }
  });

  it('leaves JSON, plain text and the default error response alone', async () => {
    const { request } = await build({ jsProfilingDocumentPolicy: true });
    for (const path of ['/json', '/text', '/boom']) {
      expect((await request(path)).headers.has('document-policy')).toBe(false);
    }
  });

  it('appends to the route own Document-Policy and keeps js-profiling=?0', async () => {
    const { request } = await build({ jsProfilingDocumentPolicy: true });
    expect((await request('/own')).headers.get('document-policy')).toBe(
      'force-load-at-top, js-profiling',
    );
    expect((await request('/own-off')).headers.get('document-policy')).toBe('js-profiling=?0');
  });

  it('handles a response with immutable headers (a proxied fetch() result) by replacing it with a copy', async () => {
    const { request } = await build({ jsProfilingDocumentPolicy: true });
    const res = await request('/proxied');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-up')).toBe('1');
    expect(res.headers.get('document-policy')).toBe('js-profiling');
    expect(await res.text()).toBe('<p>proxied</p>');
  });

  it('leaves an immutable JSON response, an immutable redirect and an HTML redirect alone', async () => {
    const { request } = await build({ jsProfilingDocumentPolicy: true });
    for (const path of ['/proxied-json', '/proxied-moved', '/redirect-html']) {
      const res = await request(path);
      expect(res.headers.has('document-policy'), path).toBe(false);
    }
    expect((await request('/proxied-json')).headers.get('x-up')).toBe('1');
  });
});
