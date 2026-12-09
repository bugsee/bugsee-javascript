import type { HttpTransport, Scheduler } from '@bugsee/core';
import type { Bugsee } from '@bugsee/vercel-edge';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { launch } from './launch';
import { relaunch } from './relaunch';

// The flood-control budgets belong to the client: the Cloudflare `relaunch()` builds a new one through the real Cloudflare launch, so
// they start over (the README says so).
const jsonBody = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));
const uploadTransport = () =>
  vi.fn<HttpTransport>(async (url: string) => {
    if (url.endsWith('/v2/sessions'))
      return { status: 200, headers: {}, body: jsonBody({ access_token: 'a' }) };
    if (url.endsWith('/v2/issues')) {
      return {
        status: 200,
        headers: {},
        body: jsonBody({ endpoint: 'https://s3.test/put', issueId: 'i1', recordingId: 'r1' }),
      };
    }
    return { status: 200, headers: {}, body: new Uint8Array() };
  });
const inertScheduler: Scheduler = {
  setInterval: () => 0 as unknown as ReturnType<Scheduler['setInterval']>,
  clearInterval: () => {},
};
const fakeTarget = () => {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  return {
    target: {
      addEventListener(type: string, listener: (event: unknown) => void) {
        listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
      },
      removeEventListener(type: string, listener: (event: unknown) => void) {
        listeners.get(type)?.delete(listener);
      },
    },
    emit: (type: string, event: unknown) => {
      for (const listener of listeners.get(type) ?? []) listener(event);
    },
  };
};

const live: Bugsee[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map((c) => c.stop()));
});

describe('@bugsee/cloudflare relaunch() and flood control', () => {
  it('starts every budget over: 5 of 8 identical rejections, then 5 of 8 again', async () => {
    const transport = uploadTransport();
    const t = fakeTarget();
    const carrier = {};
    const opts = () => ({
      transport,
      scheduler: inertScheduler,
      captureNetwork: false,
      captureRejectionOrigins: false,
      globalTarget: t.target,
      carrier,
    });
    const burst = async (client: Bugsee) => {
      for (let i = 0; i < 8; i++)
        t.emit('unhandledrejection', { reason: 'NS_ERROR_NOT_INITIALIZED' });
      await client.flush();
      return transport.mock.calls.filter(([url]) => String(url).endsWith('/v2/issues')).length;
    };
    const first = launch('tok', opts());
    live.push(first);
    expect(await burst(first)).toBe(5);
    const next = await relaunch(opts());
    live.push(next);
    expect(await burst(next)).toBe(10);
  });
});
