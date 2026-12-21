// The BACKEND half of `test/server-timing-same-origin.browser.e2e.ts`: a real node process running the real
// `@bugsee/bugsee` launch with NO `traceResponse` option at all (the defaults under test, #573) that serves
// BOTH the page and its API from ONE origin, so the browser reads the BE->FE return headers same-origin.

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import process from 'node:process';
import { launch } from '@bugsee/bugsee';

async function main(): Promise<void> {
  const collector = process.env.BUGSEE_E2E_COLLECTOR;
  const scenarioFile = process.env.E2E_SCENARIO_FILE;
  if (!collector || !scenarioFile) {
    console.error('[e2e] BUGSEE_E2E_COLLECTOR and E2E_SCENARIO_FILE are required');
    process.exit(2);
  }
  const script = readFileSync(scenarioFile, 'utf8');
  // Cast: `@bugsee/bugsee` resolves its runtime condition at RUNTIME (see entry-umbrella.ts).
  await launch('e2e-backend-token', {
    endpoint: collector,
    appVersion: '1.2.3',
    appBuild: '42',
    recover: false,
    detectHangs: false,
    profiling: false,
    performanceUploadMode: 'realtime',
    // deliberately NO traceResponse: the same-origin return headers must be on by default
    onError: (e: unknown) => console.error('[bugsee onError]', e),
  } as Parameters<typeof launch>[1]);

  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/scenario.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(script);
      return;
    }
    if (path === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
      return;
    }
    // A cacheable response (#579): its `traceresponse` / `Server-Timing` ride along in the HTTP cache, so a later
    // page load that is served from it sees the ids of the request that populated the cache.
    if (path?.startsWith('/api/cached')) {
      res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'public, max-age=300' });
      res.end('ok');
      return;
    }
    // headers first, body later (the fetch() promise resolves at headers; Resource Timing waits for the body)
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('ok');
    setTimeout(() => res.end(), 100);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  console.log(`[e2e] listening ${(server.address() as AddressInfo).port}`);
}

main().catch((err: unknown) => {
  console.error('[e2e] backend failed', err);
  process.exit(1);
});
