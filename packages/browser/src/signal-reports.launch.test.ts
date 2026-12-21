// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import {
  createMemoryCaptureStore,
  type HttpRequestOptions,
  type HttpResponse,
  type HttpTransport,
} from '@bugsee/core';
import { strFromU8, unzipSync } from '@bugsee/util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetBrowserDeviceIdCache } from './device-id';
import type { BrowserProbe } from './environment';
import { type Bugsee, type BugseeLaunchOptions, launch } from './launch';

// Detected signals as error reports (#572), end to end through the real browser composition root.

const probe: BrowserProbe = {
  userAgent: () =>
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
  uaDataPlatform: () => 'macOS',
  locale: () => 'en-US',
  utcOffsetMinutes: () => 0,
  screenWidth: () => 1280,
  screenHeight: () => 720,
  pixelRatio: () => 1,
  deviceMemoryBytes: () => undefined,
  cpuCount: () => undefined,
};

const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const transport = (): ReturnType<typeof vi.fn<HttpTransport>> =>
  vi.fn<HttpTransport>(async (url: string): Promise<HttpResponse> => {
    if (url.endsWith('/v2/sessions')) {
      return { status: 200, headers: {}, body: json({ access_token: 'access' }) };
    }
    if (url.endsWith('/v2/issues')) {
      return {
        status: 200,
        headers: {},
        body: json({ endpoint: 'https://s3.test/put', issueId: 'i1', recordingId: 'r1' }),
      };
    }
    return { status: 200, headers: {}, body: new Uint8Array() };
  });

const clients: Bugsee[] = [];
const start = async (over: Partial<BugseeLaunchOptions> = {}) => {
  const http = transport();
  const client = await launch('tok', {
    window,
    document,
    transport: http,
    systemProbe: probe,
    systemMetricsSampler: () => [],
    captureNetwork: false,
    replay: false,
    captureStore: createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY }),
    deviceIdEnv: {
      localStorage: {
        getItem: () => 'a1b2c3d4-e5f6-4789-a012-3456789abcde',
        setItem() {},
        removeItem() {},
      },
      randomUUID: () => 'a1b2c3d4-e5f6-4789-a012-3456789abcde',
    },
    ...over,
  });
  clients.push(client);
  return { client, http };
};

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  delete (window as unknown as { navigation?: unknown }).navigation;
  delete (globalThis as { ReportingObserver?: unknown }).ReportingObserver;
  resetBrowserDeviceIdCache();
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

const uploads = (http: ReturnType<typeof transport>) =>
  http.mock.calls
    .filter(([url]) => url === 'https://s3.test/put')
    .map(([, options]) => unzipSync((options as HttpRequestOptions).body as Uint8Array));
const read = (files: Record<string, Uint8Array>, name: string): unknown =>
  files[name] === undefined ? undefined : JSON.parse(strFromU8(files[name]));
const requestOf = (files: Record<string, Uint8Array>) =>
  read(files, 'request.json') as {
    severity: number;
    source: { type: string; mechanism?: string };
    summary?: string;
    environment: { sdk: { options: Record<string, unknown> } };
  };

const summaries = async (client: Bugsee, http: ReturnType<typeof transport>) => {
  await client.flush(2000);
  return uploads(http).map((f) => requestOf(f));
};

describe('detected signals as error reports', () => {
  it('resource errors: a broken <img> files an error report, nothing when off', async () => {
    for (const on of [true, false]) {
      const { client, http } = await start({ detectResourceErrors: on });
      const img = document.createElement('img');
      img.setAttribute('src', 'https://cdn.example.com/a/12345.png?sig=SECRET');
      document.body.append(img);
      img.dispatchEvent(new Event('error'));
      const sent = await summaries(client, http);
      img.remove();
      if (on) {
        expect(sent).toHaveLength(1);
        expect(sent[0]?.source).toMatchObject({ type: 'error', mechanism: 'programmatic' });
        expect(sent[0]?.summary).toBe('img load failed');
        expect(JSON.stringify(sent[0])).not.toMatch(/SECRET|12345/);
      } else {
        expect(sent).toHaveLength(0);
      }
      await client.stop();
    }
  });

  it('resource errors: a failure BEFORE launch finished is reported too, with network capture on', async () => {
    const img = document.createElement('img');
    img.setAttribute('src', 'https://cdn.example.com/early.png');
    document.body.append(img);
    const pending = start({ detectResourceErrors: true, captureNetwork: true });
    img.dispatchEvent(new Event('error')); // launch() has begun (its early buffer listens) but not finished
    const { client, http } = await pending;
    const sent = await summaries(client, http);
    img.remove();
    expect(sent.map((r) => r.summary)).toEqual(['img load failed']);
  });

  it('resource errors: a failure before launch finished is reported with network capture OFF too', async () => {
    const img = document.createElement('img');
    img.setAttribute('src', 'https://cdn.example.com/early2.png');
    document.body.append(img);
    const pending = start({ detectResourceErrors: true, captureNetwork: false });
    img.dispatchEvent(new Event('error'));
    const { client, http } = await pending;
    const sent = await summaries(client, http);
    img.remove();
    expect(sent.map((r) => r.summary)).toEqual(['img load failed']);
  });

  it('resource errors: a URL the network filter drops is not reported', async () => {
    const { client, http } = await start({ detectResourceErrors: true });
    client.setNetworkEventFilter(() => null);
    const img = document.createElement('img');
    img.setAttribute('src', 'https://cdn.example.com/vetoed.png');
    document.body.append(img);
    img.dispatchEvent(new Event('error'));
    expect(await summaries(client, http)).toHaveLength(0);
    img.remove();
  });

  it('CSP violations: an enforced violation files a report; a repeat does not', async () => {
    // The source ignores a page-dispatched event (only the browser's own, trusted ones count), and jsdom cannot make one:
    // take the listener the source registered on the document and hand it a trusted-looking event.
    const listeners: Array<(event: unknown) => void> = [];
    const spy = vi
      .spyOn(document, 'addEventListener')
      .mockImplementation((type: string, listener: unknown) => {
        if (type === 'securitypolicyviolation') listeners.push(listener as (e: unknown) => void);
      });
    const { client, http } = await start({ detectCspViolations: true });
    spy.mockRestore();
    expect(listeners).toHaveLength(1);
    for (let i = 0; i < 2; i++) {
      listeners[0]?.({
        isTrusted: true,
        effectiveDirective: 'img-src',
        blockedURI: 'https://tracker.example.com/p.gif',
        disposition: 'enforce',
        sample: 'SAMPLE-SECRET',
      });
    }
    const sent = await summaries(client, http);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.summary).toBe(
      'Content Security Policy blocked img-src: https://tracker.example.com/p.gif',
    );
    expect(JSON.stringify(sent[0])).not.toContain('SAMPLE-SECRET');
  });

  it('browser reports: a deprecation files a low-severity report', async () => {
    let deliver: ((reports: unknown[]) => void) | undefined;
    (globalThis as { ReportingObserver?: unknown }).ReportingObserver = class {
      constructor(cb: (reports: unknown[]) => void) {
        deliver = cb;
      }
      observe() {}
      disconnect() {}
    };
    const { client, http } = await start({ detectBrowserReports: true });
    deliver?.([{ type: 'deprecation', body: { id: 'Old', message: 'Old API is deprecated' } }]);
    const sent = await summaries(client, http);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.summary).toBe('Deprecation: Old API is deprecated');
    expect(sent[0]?.severity).toBe(1); // low
  });

  it('graphics context loss: a lost context files a report at once, a restore does not', async () => {
    const { client, http } = await start({ detectGraphicsContextLoss: true });
    const canvas = document.createElement('canvas');
    canvas.id = 'game';
    document.body.append(canvas);
    const other = document.createElement('canvas');
    other.id = 'other';
    document.body.append(other);
    canvas.dispatchEvent(new Event('webglcontextlost'));
    canvas.dispatchEvent(new Event('webglcontextlost'));
    other.dispatchEvent(new Event('webglcontextrestored'));
    const sent = await summaries(client, http);
    canvas.remove();
    other.remove();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.summary).toBe('Graphics context lost: webgl on canvas#game');
    expect(sent[0]?.severity).toBe(2); // medium
  });

  it('graphics context loss: off unless boolean true', async () => {
    const { client, http } = await start({
      detectGraphicsContextLoss: 'yes' as unknown as boolean,
    });
    const canvas = document.createElement('canvas');
    document.body.append(canvas);
    canvas.dispatchEvent(new Event('webglcontextlost'));
    canvas.remove();
    expect(await summaries(client, http)).toHaveLength(0);
  });

  it('navigation errors: a failed navigation files a report (AbortError does not)', async () => {
    (window as unknown as { navigation?: unknown }).navigation = new EventTarget();
    const { client, http } = await start({ detectNavigationErrors: true });
    const nav = (window as unknown as { navigation: EventTarget }).navigation;
    const abort = new Event('navigateerror');
    Object.assign(abort, { error: Object.assign(new Error('x'), { name: 'AbortError' }) });
    nav.dispatchEvent(abort);
    const failed = new Event('navigateerror');
    Object.assign(failed, { error: new TypeError('route handler failed') });
    nav.dispatchEvent(failed);
    const sent = await summaries(client, http);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.summary).toBe('Navigation failed: TypeError: route handler failed');
  });

  it('an invalid option value is OFF', async () => {
    const { client, http } = await start({
      detectResourceErrors: 'yes' as unknown as boolean,
    });
    const img = document.createElement('img');
    img.setAttribute('src', 'https://cdn.example.com/b.png');
    document.body.append(img);
    img.dispatchEvent(new Event('error'));
    expect(await summaries(client, http)).toHaveLength(0);
    img.remove();
  });
});
