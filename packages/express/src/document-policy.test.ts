import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestHandler } from './middleware';
import { setupExpress } from './setup';

// `jsProfilingDocumentPolicy` against REAL express over real HTTP: the header must reach the wire on HTML documents only.
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function serve(options: Record<string, unknown> | undefined, useSetup = false) {
  const app = express();
  const onError = vi.fn();
  const adapter = { getClient: () => undefined, onError, ...options } as never;
  if (useSetup) setupExpress(app as never, adapter);
  else app.use(requestHandler(adapter));
  app.get('/html', (_req, res) => {
    res.send('<html><body>hi</body></html>');
  });
  app.get('/json', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/text', (_req, res) => {
    res.type('text/plain').send('plain');
  });
  app.get('/own', (_req, res) => {
    res.setHeader('Document-Policy', 'force-load-at-top');
    res.send('<p>own</p>');
  });
  app.get('/own-off', (_req, res) => {
    res.setHeader('Document-Policy', 'js-profiling=?0');
    res.send('<p>own</p>');
  });
  app.get('/writehead', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Document-Policy': 'force-load-at-top' });
    res.end('<p>wh</p>');
  });
  app.get('/stream', (_req, res) => {
    res.type('html');
    res.write('<p>a</p>');
    res.end('<p>b</p>');
  });
  app.get('/redirect', (_req, res) => {
    res.redirect('/html');
  });
  app.get('/boom', () => {
    throw new Error('route failed');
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

describe('@bugsee/express: jsProfilingDocumentPolicy on real express', () => {
  it('is OFF by default', async () => {
    const { get } = await serve(undefined);
    expect((await get('/html')).headers.has('document-policy')).toBe(false);
  });

  it.each([
    [false],
    ['true'],
    [1],
    [null],
  ])('%j stays OFF and non-booleans are reported', async (value) => {
    const { get, onError } = await serve({ jsProfilingDocumentPolicy: value });
    expect((await get('/html')).headers.has('document-policy')).toBe(false);
    expect(onError).toHaveBeenCalledTimes(value === false ? 0 : 1);
  });

  it('adds the header to an HTML document, through requestHandler and through setupExpress', async () => {
    for (const useSetup of [false, true]) {
      const { get, onError } = await serve({ jsProfilingDocumentPolicy: true }, useSetup);
      const res = await get('/html');
      expect(res.status).toBe(200);
      expect(res.headers.get('document-policy')).toBe('js-profiling');
      expect(await res.text()).toBe('<html><body>hi</body></html>');
      expect(onError).not.toHaveBeenCalled();
    }
  });

  it('adds it to a streamed HTML response (the implicit writeHead of the first write)', async () => {
    const { get } = await serve({ jsProfilingDocumentPolicy: true });
    const res = await get('/stream');
    expect(res.headers.get('document-policy')).toBe('js-profiling');
    expect(await res.text()).toBe('<p>a</p><p>b</p>');
  });

  it('adds it to the express default HTML error page', async () => {
    const { get } = await serve({ jsProfilingDocumentPolicy: true });
    const res = await get('/boom');
    expect(res.status).toBe(500);
    expect(res.headers.get('document-policy')).toBe('js-profiling');
  });

  it('appends to the app own Document-Policy (setHeader and writeHead) and keeps js-profiling=?0', async () => {
    const { get } = await serve({ jsProfilingDocumentPolicy: true });
    expect((await get('/own')).headers.get('document-policy')).toBe(
      'force-load-at-top, js-profiling',
    );
    expect((await get('/writehead')).headers.get('document-policy')).toBe(
      'force-load-at-top, js-profiling',
    );
    expect((await get('/own-off')).headers.get('document-policy')).toBe('js-profiling=?0');
  });

  it('leaves JSON, plain text and redirects alone', async () => {
    const { get } = await serve({ jsProfilingDocumentPolicy: true });
    for (const path of ['/json', '/text']) {
      expect((await get(path)).headers.has('document-policy')).toBe(false);
    }
    for (const accept of ['*/*', 'text/html']) {
      const redirect = await get('/redirect', { accept }); // text/html makes express send an HTML redirect body
      expect(redirect.status).toBe(302);
      expect(redirect.headers.has('document-policy')).toBe(false);
    }
  });
});
