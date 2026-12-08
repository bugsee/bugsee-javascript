import type { HttpTransport } from '@bugsee/core';
import type { NodeRuntime } from '@bugsee/node';
import { afterEach, describe, expect, it, vi } from 'vitest';

// No real global TracerProvider from these launches (as in server.test.ts): the provider attach is a no-op spy.
vi.mock('./otel-provider', () => ({ attachBugseeOtelProvider: vi.fn(async () => 'registered') }));

import { type Bugsee, registerServer, relaunch } from './server';

// Review round 22 (item 1): `relaunch(options)` read `options?.carrier` RAW and handed the application's object to `relaunchWith`, so a
// revoked Proxy or a throwing `carrier` getter threw SYNCHRONOUSLY, and the spread there dropped an options class's getters. Through the
// REAL registerServer: the relaunch is read once, guarded, and always answers with a promise.

const revoked = (): object => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};
const jsonBody = (obj: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(obj));
function recordingTransport(): { transport: HttpTransport; urls: string[] } {
  const urls: string[] = [];
  const transport: HttpTransport = async (url) => {
    urls.push(url);
    const body = url.endsWith('/v2/sessions')
      ? jsonBody({ access_token: 'tok' })
      : url.endsWith('/v2/issues')
        ? jsonBody({ endpoint: 'https://put.test/1', issueId: 'i1', recordingId: 'r1' })
        : new Uint8Array();
    return { status: 200, headers: {}, body };
  };
  return { transport, urls };
}
function fakeProcess(): NodeRuntime {
  const proc: NodeRuntime = { on: () => proc, off: () => proc, exit: () => {} };
  return proc;
}
class ClassOptions {
  readonly #transport: HttpTransport;
  readonly #carrier: object;
  constructor(transport: HttpTransport, carrier: object) {
    this.#transport = transport;
    this.#carrier = carrier;
  }
  get transport(): HttpTransport {
    return this.#transport;
  }
  get carrier(): object {
    return this.#carrier;
  }
}

const live: Bugsee[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map((c) => c.stop()));
});

async function relaunchAfterLaunch(given: (carrier: object) => unknown) {
  const first = recordingTransport();
  const carrier = {};
  const client = registerServer('tok', {
    transport: first.transport,
    carrier,
    process: fakeProcess(),
    captureNetwork: false,
    capturedDataStore: 'memory',
    detectHangs: false,
    profiling: false,
    recover: false,
  });
  live.push(client);
  let pending: Promise<Bugsee> | undefined;
  expect(() => {
    pending = relaunch(given(carrier) as never);
  }).not.toThrow();
  expect(pending).toBeInstanceOf(Promise);
  const next = await (pending as Promise<Bugsee>);
  live.push(next);
  return { client, next, first };
}

describe('@bugsee/nextjs/server relaunch() with hostile options (round 22)', () => {
  it('a revoked Proxy: a promise, never a synchronous throw; relaunches with the kept options', async () => {
    const { client, next } = await relaunchAfterLaunch(revoked);
    expect(next).not.toBe(client);
    expect(next.isLaunched()).toBe(true);
  });

  it('a throwing `carrier` getter: a promise; the readable onError is told naming it', async () => {
    const onError = vi.fn();
    const { next } = await relaunchAfterLaunch(() =>
      Object.defineProperty({ onError }, 'carrier', {
        enumerable: true,
        get() {
          throw new Error('hostile carrier');
        },
      }),
    );
    expect(next.isLaunched()).toBe(true);
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toContain(
      'relaunch: ignoring options that cannot be read: `carrier`',
    );
  });

  it('a class instance: its #private-backed getters are read (the new transport replaces the kept one)', async () => {
    const second = recordingTransport();
    const { first, next } = await relaunchAfterLaunch(
      (carrier) => new ClassOptions(second.transport, carrier),
    );
    const before = first.urls.length;
    next.logException(new Error('after relaunch'));
    await next.flush(5000);
    expect(second.urls.some((url) => url.endsWith('/v2/sessions'))).toBe(true);
    expect(first.urls.length).toBe(before);
  });

  it('a class instance carrier: relaunch runs on the host its getter names (a never-launched one rejects)', async () => {
    live.push(
      registerServer('tok', {
        transport: recordingTransport().transport,
        carrier: {},
        process: fakeProcess(),
        captureNetwork: false,
        capturedDataStore: 'memory',
        detectHangs: false,
        profiling: false,
        recover: false,
      }),
    );
    await expect(
      relaunch(new ClassOptions(recordingTransport().transport, {}) as never),
    ).rejects.toThrow(/before launch/);
  });
});
