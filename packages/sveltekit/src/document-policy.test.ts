import { describe, expect, it, vi } from 'vitest';

// The edge handle opens an edge context; run its callback directly (the real adapter-kit stays UNMOCKED here).
vi.mock('@bugsee/vercel-edge', () => ({
  launchEdge: vi.fn(),
  runInEdgeContext: (_client: unknown, _opts: unknown, fn: () => unknown) => fn(),
}));
vi.mock('@bugsee/vercel-edge/relaunch-edge', () => ({
  rememberEdgeLaunch: vi.fn(),
  relaunchEdge: vi.fn(),
}));

import { createEdgeHandle } from './edge';
import { createHandle, resolveDocumentPolicy } from './handle';

const html = (init: Record<string, string> = {}) =>
  new Response('<html></html>', { headers: { 'content-type': 'text/html', ...init } });
const json = () => new Response('{}', { headers: { 'content-type': 'application/json' } });

describe('resolveDocumentPolicy', () => {
  it('is on only for boolean true', () => {
    expect(resolveDocumentPolicy(true)).toBe(true);
    for (const v of [undefined, false, 'true', 1, null, {}]) {
      expect(resolveDocumentPolicy(v)).toBe(false);
    }
  });
});

describe.each([
  ['createHandle', (options: object) => createHandle(options)],
  [
    'createEdgeHandle',
    (options: object) => createEdgeHandle({ getClient: () => ({ id: 'c' }) as never, ...options }),
  ],
])('%s: jsProfilingDocumentPolicy', (_name, make) => {
  const run = async (options: object, response: Response | Promise<Response>) =>
    (await make(options)({ event: {}, resolve: () => response })) as Response;

  it('is OFF by default: the page carries no Document-Policy', async () => {
    const response = await run({}, html());
    expect(response.headers.has('document-policy')).toBe(false);
  });

  it('adds the header to an HTML page when on (async resolve)', async () => {
    const response = await run({ jsProfilingDocumentPolicy: true }, Promise.resolve(html()));
    expect(response.headers.get('document-policy')).toBe('js-profiling');
  });

  it('appends to an existing Document-Policy, never overwriting it', async () => {
    const response = await run(
      { jsProfilingDocumentPolicy: true },
      html({ 'document-policy': 'force-load-at-top' }),
    );
    expect(response.headers.get('document-policy')).toBe('force-load-at-top, js-profiling');
  });

  it('leaves JSON, redirects and other non-HTML responses alone', async () => {
    const jsonResponse = await run({ jsProfilingDocumentPolicy: true }, json());
    expect(jsonResponse.headers.has('document-policy')).toBe(false);
    const redirect = await run(
      { jsProfilingDocumentPolicy: true },
      Response.redirect('http://x/', 302),
    );
    expect(redirect.headers.has('document-policy')).toBe(false);
  });

  it('does not touch the response body or status', async () => {
    const original = html();
    const response = await run({ jsProfilingDocumentPolicy: true }, original);
    expect(response).toBe(original);
    expect(await response.text()).toBe('<html></html>');
  });

  it('a non-boolean value stays OFF', async () => {
    for (const value of ['true', 1, null]) {
      const response = await run({ jsProfilingDocumentPolicy: value }, html());
      expect(response.headers.has('document-policy')).toBe(false);
    }
  });

  it('passes a result without headers through (sync resolve too)', async () => {
    const sentinel = { not: 'a response' };
    const out = make({ jsProfilingDocumentPolicy: true })({ event: {}, resolve: () => sentinel });
    expect(await out).toBe(sentinel);
    const nothing = make({ jsProfilingDocumentPolicy: true })({ event: {}, resolve: () => null });
    expect(await nothing).toBeNull();
  });

  it('createHandle returns a synchronous Response itself, not a promise', () => {
    if (_name !== 'createHandle') return;
    const response = html();
    const out = make({ jsProfilingDocumentPolicy: true })({ event: {}, resolve: () => response });
    expect(out).toBe(response);
    expect((out as Response).headers.get('document-policy')).toBe('js-profiling');
  });

  it('applies to a synchronous Response result', async () => {
    const response = html();
    const out = make({ jsProfilingDocumentPolicy: true })({ event: {}, resolve: () => response });
    expect(((await out) as Response).headers.get('document-policy')).toBe('js-profiling');
  });
});
