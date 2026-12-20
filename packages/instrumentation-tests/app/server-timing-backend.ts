// The BACKEND half of `test/server-timing-cross-origin.browser.e2e.ts`: a real node process running the
// real `@bugsee/bugsee` launch with `traceResponse.serverTiming` + `timingAllowOrigin` (the options that make
// the backend advertise its span id to a CROSS-ORIGIN browser), serving CORS-enabled responses whose body
// ends AFTER the headers (the fetch() promise resolves at headers; the page's Resource Timing entry is only
// published once the body finishes).
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import process from 'node:process';
import { launch } from '@bugsee/bugsee';

async function main(): Promise<void> {
  const collector = process.env.BUGSEE_E2E_COLLECTOR;
  const pageOrigin = process.env.E2E_PAGE_ORIGIN;
  if (!collector || !pageOrigin) {
    console.error('[e2e] BUGSEE_E2E_COLLECTOR and E2E_PAGE_ORIGIN are required');
    process.exit(2);
  }
  // Cast: `@bugsee/bugsee` resolves its runtime condition at RUNTIME (see entry-umbrella.ts).
  await launch('e2e-backend-token', {
    endpoint: collector,
    appVersion: '1.2.3',
    appBuild: '42',
    recover: false,
    detectHangs: false,
    profiling: false,
    performanceUploadMode: 'realtime',
    traceResponse: { serverTiming: true, timingAllowOrigin: pageOrigin },
    onError: (e: unknown) => console.error('[bugsee onError]', e),
  } as Parameters<typeof launch>[1]);

  const server = createServer((req, res) => {
    const cors: Record<string, string> = {
      'Access-Control-Allow-Origin': pageOrigin,
      'Access-Control-Allow-Headers': String(req.headers['access-control-request-headers'] ?? '*'),
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    res.writeHead(200, { ...cors, 'content-type': 'text/plain' });
    res.write('ok');
    setTimeout(() => res.end(), 100); // headers first, body later
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  console.log(`[e2e] listening ${(server.address() as AddressInfo).port}`);
}

main().catch((err: unknown) => {
  console.error('[e2e] backend failed', err);
  process.exit(1);
});
