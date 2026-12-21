// REAL browser e2e for the opt-in WebRTC connection health (#515): a loopback RTCPeerConnection pair in the page, the real
// browser launch and the uploaded bundle. Asserts the breadcrumbs and the webrtc_* traces, that no IP address is shipped,
// and the OPT-IN direction (default: the constructor is untouched and nothing is written).
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  assertNoContractViolations,
  parseBundles,
  readJson,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { build } from 'esbuild';
import { type Browser, type BrowserContext, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const scenarioPath = fileURLToPath(new URL('../app/report-dialog-scenario.ts', import.meta.url));
const PAGE = `<!doctype html><html><head><title>webrtc e2e</title></head><body>
<script src="/scenario.js"></script></body></html>`;

async function bundleScenario(): Promise<string> {
  const result = await build({
    entryPoints: [scenarioPath],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    write: false,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const out = result.outputFiles[0];
  if (out === undefined) throw new Error('esbuild produced no output');
  return out.text;
}

async function startPageServer(
  script: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    if ((req.url ?? '/').startsWith('/scenario.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(script);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

interface TraceEntry {
  name: string;
  value: unknown;
}
interface Crumb {
  category?: string;
  message?: string;
  data?: Record<string, unknown>;
}

describe('WebRTC connection health - real Chromium (#515)', () => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    script = await bundleScenario();
    browser = await chromium.launch({
      headless: true,
      // Real host candidates instead of mDNS names, so the loopback pair connects without name resolution.
      args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
    });
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
  });

  async function run(
    options: Record<string, unknown>,
  ): Promise<{ traces: TraceEntry[]; crumbs: Crumb[]; wrapped: boolean; connected: boolean }> {
    const collector = await startMockCollector();
    const server = await startPageServer(script);
    let context: BrowserContext | undefined;
    try {
      context = await browser.newContext();
      const page = await context.newPage();
      await page.addInitScript(
        ([url, opts]) => {
          const w = window as unknown as Record<string, unknown>;
          w.__E2E_COLLECTOR__ = url;
          w.__E2E_OPTIONS__ = opts;
          w.__nativePc = window.RTCPeerConnection;
        },
        [collector.url, options] as const,
      );
      await page.goto(server.url);
      await page.waitForFunction(
        () => (window as unknown as { __ready?: boolean }).__ready === true,
      );
      const wrapped = await page.evaluate(
        () =>
          window.RTCPeerConnection !== (window as unknown as { __nativePc: unknown }).__nativePc,
      );
      // A loopback pair over a data channel: connects through host candidates, no network and no media permission.
      const connected = await page.evaluate(async () => {
        const a = new RTCPeerConnection();
        const b = new RTCPeerConnection();
        a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate);
        b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate);
        a.createDataChannel('x');
        await a.setLocalDescription(await a.createOffer());
        await b.setRemoteDescription(a.localDescription as RTCSessionDescriptionInit);
        await b.setLocalDescription(await b.createAnswer());
        await a.setRemoteDescription(b.localDescription as RTCSessionDescriptionInit);
        const deadline = Date.now() + 15_000;
        while (a.connectionState !== 'connected' && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
        return a.connectionState === 'connected';
      });
      // The 5 s stats poll must run at least once after the pair has an rtt measurement.
      await page.waitForTimeout(6500);
      await page.evaluate(async () => {
        const w = window as unknown as {
          __bugsee: { logException(e: unknown): Promise<unknown>; flush(): Promise<unknown> };
        };
        await w.__bugsee.logException(new Error('webrtc report'));
        await w.__bugsee.flush();
      });
      const bundles = parseBundles(collector);
      expect(bundles).toHaveLength(1);
      assertNoContractViolations(collector);
      const bundle = bundles[0];
      if (bundle === undefined) throw new Error('no bundle');
      const crumbs = readJson<Crumb[]>(bundle, 'breadcrumbs');
      return {
        traces: readJson<TraceEntry[]>(bundle, 'traces.system.json'),
        crumbs,
        wrapped,
        connected,
      };
    } finally {
      await context?.close();
      await server.close();
      await collector.close();
    }
  }

  it('opted in: records state breadcrumbs and webrtc_* traces, and ships no IP address', async () => {
    const { traces, crumbs, wrapped, connected } = await run({ captureWebRtc: true });
    expect(wrapped).toBe(true);
    expect(connected).toBe(true);
    const rtc = crumbs.filter((c) => c.category?.startsWith('webrtc.'));
    expect(
      rtc.some((c) => c.category === 'webrtc.connection' && c.data?.state === 'connected'),
    ).toBe(true);
    expect(rtc.some((c) => c.category === 'webrtc.ice' && c.data?.state === 'connected')).toBe(
      true,
    );
    const rtt = traces.filter((t) => t.name === 'webrtc_rtt_ms');
    expect(rtt.length).toBeGreaterThan(0);
    for (const t of rtt) expect(typeof t.value === 'number' && t.value >= 0).toBe(true);
    // no address of any kind in what the feature wrote
    const written = JSON.stringify([rtc, traces.filter((t) => t.name.startsWith('webrtc_'))]);
    expect(written).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
    expect(written).not.toMatch(/candidate:|typ (?:host|srflx|relay)|\.local\b/);
  }, 120_000);

  it('default: the constructor is untouched and nothing is written', async () => {
    const { traces, crumbs, wrapped, connected } = await run({});
    expect(wrapped).toBe(false);
    expect(connected).toBe(true);
    expect(crumbs.some((c) => c.category?.startsWith('webrtc.'))).toBe(false);
    expect(traces.some((t) => t.name.startsWith('webrtc_'))).toBe(false);
  }, 120_000);
});
