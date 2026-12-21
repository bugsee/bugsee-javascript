// REAL-BROWSER e2e of the cross-origin BE->FE span link through `PerformanceResourceTiming.serverTiming`
// (issue #495), in headless Chromium, Firefox and WebKit. Page origin A -> a real `@bugsee/bugsee` NODE
// backend on origin B that sends `Server-Timing: traceparent;desc=...` + `Timing-Allow-Origin: A`. Response
// headers are unreadable cross-origin, so the only way the FE `http.client` span can learn the backend span id
// is the Resource Timing entry, which appears after the body (fetch resolves at headers).
//   * one request: the span carries EXACTLY the backend `http.server` span id of that request;
//   * two concurrent requests to the SAME URL: attribution is ambiguous, so NEITHER span is stamped;
//   * two spaced-apart requests to the same URL: each span carries its OWN backend span id.
import { type ChildProcess, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { type MockCollector, startMockCollector } from '@bugsee/e2e-kit';
import { type Browser, chromium, firefox, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveTsx } from './runtimes';
import { bundleEntry, startPageServer } from './support/browser-harness';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const scenarioPath = fileURLToPath(new URL('../app/server-timing-scenario.ts', import.meta.url));
const backendPath = fileURLToPath(new URL('../app/server-timing-backend.ts', import.meta.url));

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

interface Backend {
  url: string;
  stop: () => Promise<void>;
}

function startBackend(collectorUrl: string, pageOrigin: string): Promise<Backend> {
  const tsx = resolveTsx();
  if (tsx === undefined)
    throw new Error('tsx did not resolve; it is a devDependency of this package');
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(tsx, [backendPath], {
      cwd: pkgRoot,
      env: { ...process.env, BUGSEE_E2E_COLLECTOR: collectorUrl, E2E_PAGE_ORIGIN: pageOrigin },
    });
    let out = '';
    let err = '';
    child.stderr?.on('data', (c: Buffer) => {
      err += c.toString();
    });
    child.stdout?.on('data', (c: Buffer) => {
      out += c.toString();
      const m = /listening (\d+)/.exec(out);
      if (m !== null) {
        resolve({
          url: `http://127.0.0.1:${m[1]}`,
          stop: () =>
            new Promise<void>((done) => {
              if (child.exitCode !== null || child.signalCode !== null) return done();
              const hardKill = setTimeout(() => child.kill('SIGKILL'), 5000);
              child.once('exit', () => {
                clearTimeout(hardKill);
                done();
              });
              child.kill('SIGTERM');
            }),
        });
      }
    });
    child.on('exit', (code) =>
      reject(new Error(`backend exited (${code}) before listening: ${err}`)),
    );
    child.on('error', reject);
  });
}

interface HttpSpan {
  description?: string;
  attributes?: Record<string, unknown>;
}
const SERVER_SPAN_ATTR = 'bugsee.server_span_id';

async function spansFor(page: Page, path: string): Promise<HttpSpan[]> {
  return (
    await page.evaluate(() =>
      (window as unknown as { __httpSpans: () => HttpSpan[] }).__httpSpans(),
    )
  ).filter((s) => s.description?.endsWith(path));
}

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  let v = await read();
  while (!ok(v) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    v = await read();
  }
  if (!ok(v)) throw new Error(`timed out waiting for ${what}; last: ${JSON.stringify(v)}`);
  return v;
}

// MEASURED (Playwright WebKit 27.2): WebKit hands `serverTiming` out for same-origin entries only; for a
// cross-origin entry it stays `[]` even with a matching `Timing-Allow-Origin` (requestStart is exposed, so the
// TAO check passed; transferSize/serverTiming are not). Chromium and Firefox expose it. So on WebKit the right
// behaviour is "stamp nothing, never mis-attribute, never throw" — asserted below instead of the link.
// The WebKit branches therefore accept "absent" OR the exact backend id (never a wrong one), so a future WebKit
// that starts exposing it does not break the suite.
const exposesCrossOriginServerTiming = (engine: string): boolean => engine !== 'WebKit';

describe.each(ENGINES)('cross-origin serverTiming backend span id — $name', ({ name, launch }) => {
  let browser: Browser;
  let collector: MockCollector;
  let pages: { url: string; close: () => Promise<void> };
  let backend: Backend;
  let page: Page;
  let traceId: string;

  /** The backend's uploaded http.server transactions for this page's trace, oldest first, matching `path`. */
  const serverSpanIds = async (path: string, count: number): Promise<string[]> => {
    const read = (): string[] =>
      (collector.transactions as Array<Record<string, unknown>>)
        .filter(
          (t) =>
            t.traceId === traceId && t.operation === 'http.server' && String(t.name).includes(path),
        )
        .sort((a, b) => Number(a.startTimestampMs) - Number(b.startTimestampMs))
        .map((t) => String(t.spanId));
    const deadline = Date.now() + 15_000;
    while (read().length < count && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    return read();
  };

  beforeAll(async () => {
    const script = await bundleEntry(scenarioPath);
    collector = await startMockCollector();
    pages = await startPageServer(script);
    backend = await startBackend(collector.url, pages.url);
    browser = await launch();
    page = await (await browser.newContext()).newPage();
    await page.goto(pages.url);
    await page.evaluate(
      ([c, b]) => {
        const win = window as unknown as { __E2E_COLLECTOR__: string; __E2E_BACKEND__: string };
        win.__E2E_COLLECTOR__ = c as string;
        win.__E2E_BACKEND__ = b as string;
      },
      [collector.url, backend.url],
    );
    await page.addScriptTag({ url: `${pages.url}/scenario.js` });
    await page.waitForFunction(
      () => (window as unknown as { __ready?: boolean }).__ready === true,
      undefined,
      {
        timeout: 45_000,
      },
    );
    traceId = await page.evaluate(() => (window as unknown as { __traceId: string }).__traceId);
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    await backend?.stop();
    await pages?.close();
    await collector?.close();
  });

  const call = (url: string): Promise<string> =>
    page.evaluate(
      (u) => (window as unknown as { __fetch: (x: string) => Promise<string> }).__fetch(u),
      url,
    );

  it('a single cross-origin request: the span carries the backend http.server span id', async () => {
    await call(`${backend.url}/single`);
    const [serverSpanId] = await serverSpanIds('/single', 1);
    expect(serverSpanId).toMatch(/^[0-9a-f]{16}$/);
    if (!exposesCrossOriginServerTiming(name)) {
      await new Promise((r) => setTimeout(r, 1000));
      const [only] = await spansFor(page, '/single');
      expect(only).toBeDefined();
      expect([undefined, serverSpanId]).toContain(only?.attributes?.[SERVER_SPAN_ATTR]);
      return;
    }
    const [span] = await until(
      () => spansFor(page, '/single'),
      (s) => s[0]?.attributes?.[SERVER_SPAN_ATTR] !== undefined,
      'the /single span to be stamped',
    );
    expect(span?.attributes?.[SERVER_SPAN_ATTR]).toBe(serverSpanId);
  });

  it('two concurrent requests to the same URL: ambiguous, so neither span is stamped', async () => {
    await page.evaluate(
      (u) => (window as unknown as { __fetchBoth: (x: string) => Promise<void> }).__fetchBoth(u),
      `${backend.url}/par`,
    );
    expect(await serverSpanIds('/par', 2)).toHaveLength(2); // both really reached the backend
    await new Promise((r) => setTimeout(r, 1000)); // grace for any (wrong) late stamping
    const spans = await spansFor(page, '/par');
    expect(spans).toHaveLength(2);
    for (const s of spans) expect(s.attributes).not.toHaveProperty(SERVER_SPAN_ATTR);
  });

  it('two spaced-apart requests to the same URL: each span carries its OWN backend span id', async () => {
    await call(`${backend.url}/seq`);
    await new Promise((r) => setTimeout(r, 400));
    await call(`${backend.url}/seq`);
    const ids = await serverSpanIds('/seq', 2);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    if (!exposesCrossOriginServerTiming(name)) {
      await new Promise((r) => setTimeout(r, 1000));
      const none = await spansFor(page, '/seq');
      expect(none).toHaveLength(2);
      none.forEach((s, i) => {
        expect([undefined, ids[i]]).toContain(s.attributes?.[SERVER_SPAN_ATTR]);
      });
      return;
    }
    const spans = await until(
      () => spansFor(page, '/seq'),
      (s) => s.length === 2 && s.every((x) => x.attributes?.[SERVER_SPAN_ATTR] !== undefined),
      'both /seq spans to be stamped',
    );
    expect(spans.map((s) => s.attributes?.[SERVER_SPAN_ATTR])).toEqual(ids);
  });

  it('a cross-origin XHR gets the same link (xmlhttprequest entries)', async () => {
    await page.evaluate(
      (u) => (window as unknown as { __xhr: (x: string) => Promise<string> }).__xhr(u),
      `${backend.url}/xhr`,
    );
    const [serverSpanId] = await serverSpanIds('/xhr', 1);
    expect(serverSpanId).toMatch(/^[0-9a-f]{16}$/);
    if (!exposesCrossOriginServerTiming(name)) {
      await new Promise((r) => setTimeout(r, 1000));
      const [only] = await spansFor(page, '/xhr');
      expect([undefined, serverSpanId]).toContain(only?.attributes?.[SERVER_SPAN_ATTR]);
      return;
    }
    const [span] = await until(
      () => spansFor(page, '/xhr'),
      (s) => s[0]?.attributes?.[SERVER_SPAN_ATTR] !== undefined,
      'the /xhr span to be stamped',
    );
    expect(span?.attributes?.[SERVER_SPAN_ATTR]).toBe(serverSpanId);
  });

  // NOTE: this test (like the file's page, backend and collector) builds on the requests the earlier tests
  // made; the explicit lengths below fail loudly instead of passing on empty lists if it is run on its own.
  it('the UPLOADED page transaction carries the same links (not just the in-memory one)', async () => {
    await page.evaluate(() => (window as unknown as { __finish: () => void }).__finish());
    const deadline = Date.now() + 15_000;
    let uploaded: Array<Record<string, unknown>> = [];
    while (uploaded.length === 0 && Date.now() < deadline) {
      uploaded = (collector.transactions as Array<Record<string, unknown>>).filter(
        (t) => t.traceId === traceId && t.operation !== 'http.server',
      );
      if (uploaded.length === 0) await new Promise((r) => setTimeout(r, 50));
    }
    expect(uploaded).toHaveLength(1);
    const spans = (uploaded[0]?.spans as HttpSpan[] & Array<{ operation?: string }>).filter(
      (s) => (s as { operation?: string }).operation === 'http.client',
    );
    const stamped = (path: string): unknown[] =>
      spans
        .filter((s) => s.description?.endsWith(path))
        .map((s) => s.attributes?.[SERVER_SPAN_ATTR]);
    expect(stamped('/par')).toEqual([undefined, undefined]);
    if (!exposesCrossOriginServerTiming(name)) {
      const [one] = await serverSpanIds('/single', 1);
      expect([undefined, one]).toContain(stamped('/single')[0]);
      return;
    }
    const single = await serverSpanIds('/single', 1);
    const seq = await serverSpanIds('/seq', 2);
    const xhr = await serverSpanIds('/xhr', 1);
    expect([single.length, seq.length, xhr.length]).toEqual([1, 2, 1]);
    expect(stamped('/single')).toEqual(single);
    expect(stamped('/seq')).toEqual(seq);
    expect(stamped('/xhr')).toEqual(xhr);
  });
});
