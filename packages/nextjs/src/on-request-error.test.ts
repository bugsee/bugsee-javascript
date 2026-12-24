import { renderAttribution } from '@bugsee/adapter-kit';
import type { Clock, HttpRequestOptions, HttpResponse, HttpTransport } from '@bugsee/core';
import type { NodeRuntime, SystemProbe } from '@bugsee/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOnRequestError,
  type NextRequestErrorContext,
  type NextRequestErrorRequest,
  onRequestError,
} from './on-request-error';
import { registerServer } from './server';

// --- unit: the bridge over a fake client -------------------------------------------------------

function fakeClient() {
  return {
    event: vi.fn<(name: string, params?: Record<string, unknown>) => void>(),
    logException: vi.fn(async () => ({ ok: true }) as const),
  };
}

/** The options object of the first `logException` call. */
const optionsOf = (client: ReturnType<typeof fakeClient>): Record<string, unknown> =>
  (client.logException.mock.calls[0] as unknown as [unknown, Record<string, unknown>])[1];

const request: NextRequestErrorRequest = { path: '/api/users', method: 'POST', headers: {} };
const context: NextRequestErrorContext = {
  routerKind: 'App Router',
  routePath: '/api/users/[id]',
  routeType: 'route',
};

describe('createOnRequestError', () => {
  it('reports the error (http-error mechanism) and captures the route attribution', () => {
    const client = fakeClient();
    const bridge = createOnRequestError({ getClient: () => client as never });
    const err = new Error('boom');

    bridge(err, request, context);

    expect(client.logException).toHaveBeenCalledWith(
      err,
      expect.objectContaining({ mechanism: 'http-error', unhandled: true }), // never handled (#697), never a crash type
    );
    expect(optionsOf(client).extraDescription).toBe(
      renderAttribution('next.request-error', {
        routerKind: 'App Router',
        routePath: '/api/users/[id]',
        routeType: 'route',
        method: 'POST',
        path: '/api/users',
      }),
    );
    // the attribution rides the report: it is never written to the application-owned events.user stream
    expect(client.event).not.toHaveBeenCalled();
  });

  it('never writes the request query (or a fragment / userinfo) into the report description', () => {
    const canary = 'secret-canary-4f9a';
    const client = fakeClient();
    const bridge = createOnRequestError({ getClient: () => client as never });
    bridge(
      new Error('x'),
      { ...request, path: `/api/boom?token=${canary}&foo=bar#f=${canary}` },
      context,
    );
    const description = String(optionsOf(client).extraDescription);
    expect(description).not.toContain(canary);
    expect(description).not.toContain('token');
    expect(description).toContain('path: /api/boom');
  });

  it('includes renderSource when present', () => {
    const client = fakeClient();
    const bridge = createOnRequestError({ getClient: () => client as never });
    bridge(new Error('x'), request, {
      ...context,
      routeType: 'render',
      renderSource: 'react-server-components',
    });
    expect(optionsOf(client).extraDescription).toBe(
      renderAttribution('next.request-error', {
        routerKind: 'App Router',
        routePath: '/api/users/[id]',
        routeType: 'render',
        renderSource: 'react-server-components',
        method: 'POST',
        path: '/api/users',
      }),
    );
  });

  it('omits renderSource when absent', () => {
    const client = fakeClient();
    const bridge = createOnRequestError({ getClient: () => client as never });
    bridge(new Error('x'), request, context);
    const description = optionsOf(client).extraDescription as string;
    expect(description).not.toContain('renderSource');
    expect(description).toBe(
      renderAttribution('next.request-error', {
        routerKind: 'App Router',
        routePath: '/api/users/[id]',
        routeType: 'route',
        method: 'POST',
        path: '/api/users',
      }),
    );
  });

  it('is a no-op when no client is active (consults the resolver, does not throw)', () => {
    const getClient = vi.fn<() => undefined>(() => undefined);
    const bridge = createOnRequestError({ getClient });
    expect(() => bridge(new Error('x'), request, context)).not.toThrow();
    expect(getClient).toHaveBeenCalledTimes(1); // the resolver IS consulted; there is simply nothing to report
  });

  it('never throws out of the hook when the client throws', () => {
    const client = {
      event: vi.fn(() => {
        throw new Error('capture failed');
      }),
      logException: vi.fn(),
    };
    const bridge = createOnRequestError({ getClient: () => client as never });
    expect(() => bridge(new Error('x'), request, context)).not.toThrow();
  });

  it('defaults to the carrier client when no getClient is provided', () => {
    // With no launched client on the carrier, the default resolver returns undefined → safe no-op.
    expect(() => onRequestError(new Error('x'), request, context)).not.toThrow();
  });
});

// --- integration: the default onRequestError over a real launched client -----------------------

const jsonBody = (obj: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(obj));

function fakeProcess(): NodeRuntime {
  const listeners = new Map<string, Array<(...a: unknown[]) => void>>();
  const proc: NodeRuntime = {
    on(event, listener) {
      (listeners.get(event) ?? listeners.set(event, []).get(event))?.push(listener);
      return proc;
    },
    off(event, listener) {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((l) => l !== listener),
      );
      return proc;
    },
    exit: () => {},
  };
  return proc;
}

const probe: SystemProbe = {
  platformType: () => 'node',
  runtimeVersion: () => '20.1.2',
  osType: () => 'Linux',
  osPlatform: () => 'darwin',
  osRelease: () => '6.0',
  osArch: () => 'arm64',
  machine: () => 'x86_64',
  cpuCount: () => 8,
  totalMemory: () => 16_000,
  freeMemory: () => 4_000,
  utcOffsetMinutes: () => 0,
  locale: () => 'en-US',
};

const fixedClock: Clock = { wallNow: () => 5000, monotonicNow: () => 0 };

function recordingTransport() {
  const calls: Array<{ url: string }> = [];
  const fn = vi.fn<HttpTransport>(async (url: string, _opts: HttpRequestOptions = {}) => {
    calls.push({ url });
    if (url.endsWith('/v2/sessions')) {
      return { status: 200, headers: {}, body: jsonBody({ access_token: 'access' }) };
    }
    if (url.endsWith('/v2/issues')) {
      return {
        status: 200,
        headers: {},
        body: jsonBody({ endpoint: 'https://s3.test/put', issueId: 'i1', recordingId: 'r1' }),
      };
    }
    return { status: 200, headers: {}, body: new Uint8Array() } satisfies HttpResponse;
  });
  return { fn, calls };
}

describe('onRequestError (default carrier binding)', () => {
  const started: Array<{ stop: () => Promise<boolean> }> = [];
  afterEach(async () => {
    await Promise.all(started.splice(0).map((c) => c.stop()));
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
  });

  it('reports a Next server error against the launched client (issue uploads)', async () => {
    const { fn, calls } = recordingTransport();
    // Register on the GLOBAL carrier (no `carrier: {}`) so the default onRequestError → getCarrierClient()
    // finds it; the afterEach stops it and clears __BUGSEE__ for isolation.
    const client = registerServer('tok', {
      transport: fn,
      process: fakeProcess(),
      systemProbe: probe,
      captureNetwork: false,
      capturedDataStore: 'memory',
      clock: fixedClock,
      recover: false,
    });
    started.push(client);

    onRequestError(new Error('RSC blew up'), request, context);
    await client.flush();

    expect(calls.some((c) => c.url.endsWith('/v2/issues'))).toBe(true);
  });
});
