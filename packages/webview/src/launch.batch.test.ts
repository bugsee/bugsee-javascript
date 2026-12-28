import { clearCarrierClient } from '@bugsee/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchWithSeams as launch } from './launch';

// #915 end to end inside the package: the real resource-timing source, the real capture pipeline, the real bridge.

type Callback = (list: { getEntries(): unknown[] }) => void;
let observers: Callback[] = [];
class FakeObserver {
  static supportedEntryTypes = ['resource'];
  constructor(private readonly callback: Callback) {}
  observe(): void {
    observers.push(this.callback);
  }
  disconnect(): void {
    observers = observers.filter((c) => c !== this.callback);
  }
}

const entry = (name: string) => ({
  name: `https://cdn.example.com/${name}`,
  initiatorType: 'img',
  startTime: performance.now(),
  duration: 1,
  responseEnd: performance.now() + 1,
  responseStatus: 200,
  encodedBodySize: 10,
});
const load = (...names: string[]): void => {
  const entries = names.map(entry);
  for (const callback of [...observers]) callback({ getEntries: () => entries });
};

interface Wire {
  k: string;
  n?: string;
  t?: string;
  s?: number;
  e?: Wire[];
  p?: { data?: { url?: string; type?: string; message?: string; text?: string } };
}
interface Api {
  snapshot(): string | null;
  drain(secret?: unknown, max?: unknown): string | null;
}

const started: Array<{ stop(): unknown }> = [];

function start(options: Record<string, unknown> = {}) {
  const raws: string[] = [];
  const global: { BugseeBridge: { post(raw: string): void }; __bugsee_bridge?: Api } = {
    BugseeBridge: { post: (raw) => raws.push(raw) },
  };
  const errors: unknown[] = [];
  const client = launch('token', {
    global, // the default carrier: the network provider reads the user filters from the client on it
    transport: 'android',
    captureNonce: 'xn',
    controlNonce: 'cn',
    captureResourceTiming: true,
    captureLogs: false,
    onError: (e: unknown) => errors.push(e),
    ...options,
  } as never);
  load('warm'); // the first delivery is the buffered replay, handled newest-finish first
  raws.length = 0; // hello and friends
  const messages = (): Wire[] => raws.map((r) => JSON.parse(r) as Wire);
  /** Every entry on the wire, batched or not, as `type file`, in order. */
  const rows = (): string[] =>
    messages()
      .flatMap((m) => (m.k === 'batch' ? (m.e as Wire[]) : [m]))
      .filter((m) => m.k === 'entry' && m.t === 'network')
      .map((m) => `${m.p?.data?.type} ${m.p?.data?.url?.split('/').pop()}`);
  started.push(client);
  return { client, global, raws, messages, rows, errors };
}

const PAIRS = (...names: string[]) => names.flatMap((n) => [`before ${n}`, `complete ${n}`]);

beforeEach(() => {
  observers = [];
  vi.stubGlobal('PerformanceObserver', FakeObserver);
});
afterEach(async () => {
  for (const client of started.splice(0)) await client.stop();
  clearCarrierClient(undefined);
  vi.unstubAllGlobals();
});

describe('launch: the rows of one observer callback cross as one batch (#915)', () => {
  it('batches them, with the nonce on the batch only and every row complete in itself, in order', async () => {
    const t = start();
    load('a.png', 'b.png', 'c.png');
    expect(t.messages().map((m) => m.k)).toEqual(['batch']);
    const [batch] = t.messages() as [Wire];
    expect(batch.n).toBe('xn');
    expect(t.rows()).toEqual(PAIRS('a.png', 'b.png', 'c.png'));
    for (const element of batch.e as unknown as Array<Record<string, unknown>>) {
      expect(element).not.toHaveProperty('n');
      expect(element).toMatchObject({ b: 2, k: 'entry', t: 'network' });
      for (const member of ['s', 'ts', 'mono', 'o'])
        expect(element[member]).toEqual(expect.any(Number));
    }
    const seqs = (batch.e as Wire[]).map((m) => m.s as number);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });

  it('two callbacks are two batches: nothing waits for a later row', async () => {
    const t = start();
    load('a.png');
    expect(t.messages()).toHaveLength(1);
    load('b.png');
    expect(t.messages()).toHaveLength(2);
  });

  it('a filter that logs: the log joins the batch in its place', async () => {
    let client: ReturnType<typeof start>['client'];
    const t = start({
      captureLogs: true,
      networkFilter: (event: { url: string; type: string }) => {
        if (event.url.endsWith('b.png') && event.type === 'before') client.log('from the filter');
        return event;
      },
    });
    client = t.client;
    load('a.png', 'b.png');
    const [batch] = t.messages() as [Wire];
    expect(t.messages()).toHaveLength(1);
    expect((batch.e as Wire[]).map((m) => m.t)).toContain('log');
    expect(t.rows()).toEqual(PAIRS('a.png', 'b.png'));
  });

  it('a filter that reports: every row still arrives once, and the report follows the batch', async () => {
    let client: ReturnType<typeof start>['client'];
    let reported: Promise<unknown> | undefined;
    const t = start({
      reportTrigger: true,
      networkFilter: (event: { url: string; type: string }) => {
        if (event.url.endsWith('b.png') && event.type === 'before') {
          reported = client.logException(new Error('from the filter'));
        }
        return event;
      },
    });
    client = t.client;
    load('a.png', 'b.png');
    await reported;
    await vi.waitFor(() => expect(t.messages().map((m) => m.k)).toContain('report'));
    expect(t.messages().map((m) => m.k)[0]).toBe('batch');
    expect(t.rows()).toEqual(PAIRS('a.png', 'b.png'));
  });

  it('a filter that pulls (snapshot and drain) changes nothing of the batch', async () => {
    const pulled: unknown[] = [];
    const t = start({
      networkFilter: (event: unknown) => {
        pulled.push(t.global.__bugsee_bridge?.snapshot(), t.global.__bugsee_bridge?.drain('cn'));
        return event;
      },
    });
    load('a.png', 'b.png');
    expect(pulled.length).toBeGreaterThan(0);
    expect(t.messages().map((m) => m.k)).toEqual(['batch']);
    expect(t.rows()).toEqual(PAIRS('a.png', 'b.png'));
  });

  it('a filter that stops: the rows collected so far leave before bye', async () => {
    let client: ReturnType<typeof start>['client'];
    let stopped: Promise<unknown> | undefined;
    const t = start({
      networkFilter: (event: { url: string; type: string }) => {
        if (event.url.endsWith('b.png') && event.type === 'before') stopped = client.stop();
        return event;
      },
    });
    client = t.client;
    load('a.png', 'b.png');
    await stopped;
    expect(t.messages().at(-1)?.k).toBe('bye');
    expect(t.rows().slice(0, 2)).toEqual(PAIRS('a.png'));
  });

  it('a filter that stops and relaunches: the old rows keep the old nonce and go before the new hello', async () => {
    let client: ReturnType<typeof start>['client'];
    let again: ReturnType<typeof start>['client'] | undefined;
    const t = start({
      networkFilter: (event: { url: string; type: string }) => {
        if (event.url.endsWith('b.png') && event.type === 'before' && again === undefined) {
          void client.stop();
          clearCarrierClient(undefined);
          again = launch('token', {
            global: t.global,
            transport: 'android',
            captureNonce: 'new',
          } as never);
        }
        return event;
      },
    });
    client = t.client;
    load('a.png', 'b.png');
    const nonces = t.messages().map((m) => `${m.n} ${m.k}`);
    // the old session's rows left before anything of the new one
    expect(nonces).toContain('xn batch');
    expect(nonces.lastIndexOf('xn batch')).toBeLessThan(
      nonces.findIndex((x) => x.startsWith('new ')),
    );
    expect(t.rows().slice(0, 2)).toEqual(PAIRS('a.png'));
    await again?.stop();
  });

  it('a filter that throws on one row drops that pair only and still batches the rest', async () => {
    const t = start({
      networkFilter: (event: { url: string }) => {
        if (event.url.endsWith('b.png')) throw new Error('filter');
        return event;
      },
    });
    load('a.png', 'b.png', 'c.png');
    expect(t.messages().map((m) => m.k)).toEqual(['batch']);
    expect(t.rows()).toEqual(PAIRS('a.png', 'c.png'));
  });

  it('a row that cannot be encoded in the middle is left out, reported, and the text stays valid', async () => {
    const t = start({
      networkFilter: (event: { url: string; type: string; custom?: object }) => {
        if (event.url.endsWith('b.png') && event.type === 'complete') {
          return { ...event, custom: { ...event.custom, bad: 1n } };
        }
        return event;
      },
    });
    load('a.png', 'b.png', 'c.png');
    expect(t.messages().map((m) => m.k)).toEqual(['batch']);
    expect(t.rows()).toContain('complete c.png');
    expect(t.rows()).not.toContain('complete b.png');
    expect(t.errors.length).toBeGreaterThan(0);
  });
});
