import type { HttpRequestOptions, HttpResponse, HttpTransport, NodeRuntime } from '@bugsee/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as bunEntry from './bun';
import * as edgeLightEntry from './index.edge-light';
import * as workerEntry from './index.worker';
import * as workerdEntry from './index.workerd';
import * as nodeEntry from './node';

// Review round 22 (item 1): the server, worker and edge entries' `relaunch(options)` handed the APPLICATION's options object to
// `relaunchWith` raw and read `options?.carrier` from it first, so a revoked Proxy or a throwing `carrier` getter threw SYNCHRONOUSLY
// out of a call whose failures are otherwise a rejection, and `relaunchWith`'s `{ ...kept, ...options }` spread dropped a class
// instance's getters (they live on its prototype), so a relaunch with an options class silently kept the previous launch's seams.
// Read ONCE, guarded now (`readCallerOptions`), through the real entries.

const revoked = (): object => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};

interface Recording {
  readonly transport: HttpTransport;
  readonly urls: string[];
}
const jsonBody = (obj: unknown): Uint8Array => new Uint8Array(Buffer.from(JSON.stringify(obj)));
function recordingTransport(): Recording {
  const urls: string[] = [];
  const transport = vi.fn<HttpTransport>(async (url: string, _opts: HttpRequestOptions = {}) => {
    urls.push(url);
    if (url.endsWith('/v2/sessions')) {
      return { status: 200, headers: {}, body: jsonBody({ access_token: 'tok' }) };
    }
    if (url.endsWith('/v2/issues')) {
      return {
        status: 200,
        headers: {},
        body: jsonBody({ endpoint: 'https://put.test/1', issueId: 'i1', recordingId: 'r1' }),
      };
    }
    return { status: 200, headers: {}, body: new Uint8Array() } satisfies HttpResponse;
  });
  return { transport, urls };
}

function fakeProcess(): NodeRuntime {
  const proc: NodeRuntime = { on: () => proc, off: () => proc, exit: () => {} };
  return proc;
}

/** An options CLASS: its seams are getters on the prototype, backed by #private fields (only readable with the instance as receiver). */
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

interface Client {
  stop(): Promise<boolean>;
  logException(error: unknown): unknown;
  flush(timeout?: number): Promise<unknown>;
}
interface Entry {
  launch(token: string, options: never): unknown;
  relaunch(options?: never): Promise<unknown>;
}
const scope = { addEventListener: () => {}, removeEventListener: () => {} };
const ENTRIES: ReadonlyArray<readonly [string, Entry, (t: HttpTransport, c: object) => object]> = [
  [
    'node',
    nodeEntry as unknown as Entry,
    (transport, carrier) => ({
      transport,
      carrier,
      process: fakeProcess(),
      captureNetwork: false,
      capturedDataStore: 'memory',
      monitoring: false,
      detectHangs: false,
      profiling: false,
      recover: false,
    }),
  ],
  [
    'bun',
    bunEntry as unknown as Entry,
    (transport, carrier) => ({
      transport,
      carrier,
      process: fakeProcess(),
      captureNetwork: false,
      capturedDataStore: 'memory',
      monitoring: false,
      detectHangs: false,
      profiling: false,
      recover: false,
    }),
  ],
  [
    'worker',
    workerEntry as unknown as Entry,
    (transport, carrier) => ({ transport, carrier, captureNetwork: false, globalScope: scope }),
  ],
  [
    'edge-light',
    edgeLightEntry as unknown as Entry,
    (transport, carrier) => ({ transport, carrier, captureNetwork: false }),
  ],
  [
    'workerd',
    workerdEntry as unknown as Entry,
    (transport, carrier) => ({ transport, carrier, captureNetwork: false }),
  ],
];

const launched: Client[] = [];
const track = (c: unknown): Client => {
  launched.push(c as Client);
  return c as Client;
};
afterEach(async () => {
  await Promise.all(launched.splice(0).map((c) => c.stop()));
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    return await run();
  } finally {
    warn.mockRestore();
  }
};

describe.each(
  ENTRIES,
)('the umbrella %s entry relaunch() with hostile options (round 22)', (_name, entry, options) => {
  /** Launch on a fresh carrier (remembered as the last host), then call relaunch(`given`) and return what it returned. */
  const relaunchAfterLaunch = (given: (carrier: object) => unknown) =>
    quietly(async () => {
      const first = recordingTransport();
      const carrier = {};
      const client = track(entry.launch('tok', options(first.transport, carrier) as never));
      let pending: Promise<unknown> | undefined;
      expect(() => {
        pending = entry.relaunch(given(carrier) as never);
      }).not.toThrow();
      expect(pending).toBeInstanceOf(Promise);
      const next = track(await pending);
      return { client, next, first, carrier };
    });

  it('a revoked Proxy: never throws synchronously, relaunches with the kept options', async () => {
    const { client, next } = await relaunchAfterLaunch(revoked);
    expect(next).not.toBe(client);
  });

  it('a throwing `carrier` getter: never throws synchronously, its readable onError is told ONCE naming it', async () => {
    const onError = vi.fn();
    const given = () =>
      Object.defineProperty({ onError }, 'carrier', {
        enumerable: true,
        get() {
          throw new Error('hostile carrier');
        },
      });
    const { client, next } = await relaunchAfterLaunch(given);
    expect(next).not.toBe(client);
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
    const client = next as Client;
    client.logException(new Error('after relaunch'));
    await client.flush(5000);
    // A spread of the instance copies no getter, so the KEPT (first) transport would have carried this report.
    expect(second.urls.some((url) => url.endsWith('/v2/sessions'))).toBe(true);
    expect(first.urls.length).toBe(before);
  });

  it('a class instance carrier: relaunch runs on the host its getter names (a never-launched one rejects)', async () => {
    const other = {};
    await quietly(async () => {
      track(entry.launch('tok', options(recordingTransport().transport, {}) as never));
      // The getter is read: relaunch looks at `other`, where nothing was launched. Lost, it would relaunch the remembered host.
      await expect(
        entry.relaunch(new ClassOptions(recordingTransport().transport, other) as never),
      ).rejects.toThrow(/before launch/);
    });
  });
});
