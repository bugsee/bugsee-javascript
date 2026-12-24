import { setCarrierClient } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderAttribution, reportServerError } from './report-server-error';

type Options = {
  mechanism?: string;
  detected?: boolean;
  unhandled?: boolean;
  callSiteStack?: string;
  extraDescription?: string;
};

function fakeClient() {
  return {
    event: vi.fn<(name: string, params?: Record<string, unknown>) => void>(),
    logException: vi.fn(async (_e: unknown, _o?: Options) => ({ ok: true }) as const),
  };
}

const optionsOf = (client: ReturnType<typeof fakeClient>, call = 0): Options =>
  (client.logException.mock.calls[call]?.[1] ?? {}) as Options;

describe('reportServerError', () => {
  afterEach(() => setCarrierClient(undefined));

  it('reports the error (default http-error mechanism) with the attribution in the DESCRIPTION', () => {
    const client = fakeClient();
    const err = new Error('boom');
    reportServerError(err, {
      getClient: () => client as never,
      attribution: { name: 'svelte.request-error', params: { route: '/a/[id]', method: 'POST' } },
    });
    expect(client.logException).toHaveBeenCalledTimes(1);
    expect(client.logException.mock.calls[0]?.[0]).toBe(err);
    expect(optionsOf(client).mechanism).toBe('http-error');
    expect(optionsOf(client).detected).toBe(true); // flood-controlled like an HTTP error
    expect(optionsOf(client).extraDescription).toBe(
      renderAttribution('svelte.request-error', { route: '/a/[id]', method: 'POST' }),
    );
  });

  it('files HANDLED by default (no `unhandled` key) and UNHANDLED when the adapter asks (#689)', () => {
    const client = fakeClient();
    reportServerError(new Error('a'), { getClient: () => client as never });
    reportServerError(new Error('b'), { getClient: () => client as never, unhandled: false });
    reportServerError(new Error('c'), { getClient: () => client as never, unhandled: true });
    expect('unhandled' in optionsOf(client, 0)).toBe(false);
    expect('unhandled' in optionsOf(client, 1)).toBe(false);
    expect(optionsOf(client, 2).unhandled).toBe(true);
  });

  it('NEVER writes the application-owned `events.user` stream (`client.event`)', () => {
    const client = fakeClient();
    reportServerError(new Error('x'), {
      getClient: () => client as never,
      attribution: { name: 'x', params: { a: 1 } },
    });
    expect(client.event).not.toHaveBeenCalled();
  });

  it('honours a custom mechanism', () => {
    const client = fakeClient();
    reportServerError(new Error('x'), { getClient: () => client as never, mechanism: 'uncaught' });
    expect(optionsOf(client).mechanism).toBe('uncaught');
  });

  it('sends no description without an attribution', () => {
    const client = fakeClient();
    reportServerError(new Error('x'), { getClient: () => client as never });
    expect('extraDescription' in optionsOf(client)).toBe(false);
  });

  it('is a no-op when no client is active (consults the resolver, does not throw)', () => {
    const getClient = vi.fn<() => undefined>(() => undefined);
    expect(() => reportServerError(new Error('x'), { getClient })).not.toThrow();
    expect(getClient).toHaveBeenCalledTimes(1);
  });

  it('never throws when the client throws (must not disrupt the framework hook)', () => {
    const client = {
      logException: vi.fn(() => {
        throw new Error('report failed');
      }),
    };
    expect(() =>
      reportServerError(new Error('x'), {
        getClient: () => client as never,
        attribution: { name: 'x' },
      }),
    ).not.toThrow();
  });

  it('still REPORTS when the attribution cannot be rendered (hostile params)', () => {
    const client = fakeClient();
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('hostile');
        },
      },
    );
    const err = new Error('the customer error');
    reportServerError(err, {
      getClient: () => client as never,
      attribution: { name: 'x', params: hostile as Record<string, unknown> },
    });
    expect(client.logException).toHaveBeenCalledTimes(1);
    expect(optionsOf(client).extraDescription).toBe(renderAttribution('x'));
  });

  it('defaults to the carrier client when no getClient is provided', () => {
    const client = fakeClient();
    setCarrierClient(client);
    reportServerError(new Error('x'), { attribution: { name: 'nuxt.error' } });
    expect(client.logException).toHaveBeenCalledTimes(1);
    expect(optionsOf(client).extraDescription).toBe(renderAttribution('nuxt.error'));
  });

  describe('the call site of a value with no stack', () => {
    it('is the application frame, without the adapter frames, for a thrown string', () => {
      const client = fakeClient();
      function frameworkHook(): void {
        reportServerError('thrown string', { getClient: () => client as never });
      }
      frameworkHook();
      const stack = optionsOf(client).callSiteStack ?? '';
      expect(stack).toContain('frameworkHook');
      expect(stack).not.toMatch(/at reportServerError /);
    });

    it('drops the frames of an adapter entry that names itself as the boundary', () => {
      const client = fakeClient();
      function adapterEntry(): void {
        reportServerError(
          { code: 1 },
          { getClient: () => client as never, callSiteBoundary: adapterEntry },
        );
      }
      function frameworkHook(): void {
        adapterEntry();
      }
      frameworkHook();
      const stack = optionsOf(client).callSiteStack ?? '';
      expect(stack).toContain('frameworkHook');
      expect(stack).not.toMatch(/at adapterEntry /);
    });

    it('is captured for an Error too (round 17: a stripped one is located by it, never by this SDK function)', () => {
      const client = fakeClient();
      function frameworkHook(): void {
        reportServerError(new Error('x'), { getClient: () => client as never });
      }
      frameworkHook();
      const stack = optionsOf(client, 0).callSiteStack ?? '';
      expect(stack).toContain('frameworkHook');
      expect(stack).not.toMatch(/at reportServerError /);
    });

    it('uses a call-site stack the adapter captured earlier (a report filed after an async recovery path settles) instead of capturing its own', () => {
      const client = fakeClient();
      reportServerError(new Error('x'), {
        getClient: () => client as never,
        callSiteStack: 'at appFrame (app.ts:1:1)',
      });
      expect(optionsOf(client).callSiteStack).toBe('at appFrame (app.ts:1:1)');
    });
  });
});

describe('renderAttribution', () => {
  const CANARY = 'secret-canary-4f9a';

  it.each([
    ['a query', `/api/boom?token=${CANARY}&foo=bar`, '/api/boom'],
    ['an empty query', '/api/boom?', '/api/boom'],
    ['repeated question marks', `/a??x=${CANARY}?y=${CANARY}`, '/a'],
    ['a fragment', `/p#access_token=${CANARY}`, '/p'],
    ['userinfo in an absolute URL', `https://u:${CANARY}@h.example/p?q=1`, '/p'],
    ['a matrix parameter', `/app;jsessionid=${CANARY}/x`, '/app;jsessionid=%3Credacted%3E/x'],
  ])('keeps the request path of %s to the bare path', (_name, raw, expected) => {
    for (const key of ['path', 'pathname']) {
      const text = renderAttribution('x', { method: 'GET', [key]: raw });
      expect(text).toBe(`Server context (x):\n  method: GET\n  ${key}: ${expected}`);
      expect(text).not.toContain(CANARY);
    }
  });

  it('sanitizes BEFORE clipping: a long path with a query past the clip point never leaks its cut', () => {
    const text = renderAttribution('x', { path: `/${'a'.repeat(300)}?token=${CANARY}` });
    expect(text).not.toContain(CANARY);
    expect(text).not.toContain('token');
    expect(text).toContain('\u2026');
  });

  it('leaves a `path`-keyed non-string alone (it is rendered as JSON)', () => {
    expect(renderAttribution('x', { path: ['/a', '/b'] })).toBe(
      'Server context (x):\n  path: ["/a","/b"]',
    );
  });

  it('does not rewrite other params (a route template with brackets stays)', () => {
    expect(renderAttribution('x', { routePath: '/api/users/[id]?x=1' })).toBe(
      'Server context (x):\n  routePath: /api/users/[id]?x=1',
    );
  });

  it('is a header line plus one `key: value` line per param, strings as they are, others as JSON', () => {
    expect(
      renderAttribution('next.request-error', { method: 'GET', status: 500, params: { id: '7' } }),
    ).toBe(
      'Server context (next.request-error):\n  method: GET\n  status: 500\n  params: {"id":"7"}',
    );
    expect(renderAttribution('x')).toBe('Server context (x):');
    expect(renderAttribution('x', {})).toBe('Server context (x):');
  });

  it('skips undefined values and bounds the number of params, key length and value length', () => {
    const many: Record<string, unknown> = { gone: undefined };
    for (let i = 0; i < 40; i++) many[`k${i}`] = i;
    const lines = renderAttribution('x', many).split('\n');
    expect(lines).toHaveLength(1 + 20);
    expect(lines.join('\n')).not.toContain('gone');
    const long =
      renderAttribution('x', { ['k'.repeat(200)]: 'v'.repeat(1000) }).split('\n')[1] ?? '';
    expect(long.length).toBeLessThanOrEqual(2 + 64 + 2 + 200);
  });

  it('never throws on a circular or throwing value', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const text = renderAttribution('x', {
      circ: circular,
      boom: {
        toJSON() {
          throw new Error('x');
        },
      },
    });
    expect(text).toContain('circ:');
    expect(text).toContain('boom:');
  });
});
