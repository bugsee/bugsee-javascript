// Shared handler of the #749 fixture Workers (the -cloudflare and -plain entries differ only in the SDK package they launch).
// Fixture Worker (#749): a report assembled inside `ctx.waitUntil` on REAL workerd. `GET /start?lines=N&yield=off` captures N console
// lines, answers at once, and builds + uploads a handled-error report in the background (what an edge handler does with
// `ctx.waitUntil(client.flush())`); `GET /state` says whether that upload finished, and is what the harness times to see
// how long the isolate was held (a deployed Worker's clock does not advance during pure CPU work, so the block is measured from outside).
// `flow=adapter` reports the way the edge adapters do (fire-and-forget, then a flush with a deadline). `yield=off` hands the SDK a scheduler with NO `yield` (the behaviour before #749: the whole assembly in one task).

export interface Ctx {
  waitUntil(promise: Promise<unknown>): void;
}
let state = 'idle';

type Launch = (
  appToken: string,
  options: Record<string, unknown>,
) => {
  logException(error: Error): Promise<unknown>;
  flush(timeoutMs?: number): Promise<unknown>;
  stop(timeoutMs?: number): Promise<unknown>;
};

export function reportBlockWorker(launch: Launch) {
  return {
    async fetch(request: Request, _env: unknown, ctx: Ctx): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === '/state') return new Response(state);
      const lines = Number(url.searchParams.get('lines') ?? 20_000);
      const noYield = url.searchParams.get('yield') === 'off';
      const adapterFlow = url.searchParams.get('flow') === 'adapter';
      const client = launch('e2e-edge-block-token', {
        endpoint: url.searchParams.get('collector') as string,
        captureNetwork: false,
        carrier: {},
        maxRecordingTime: 600,
        maxDataSize: 512,
        ...(noYield
          ? {
              scheduler: {
                setInterval: (callback: () => void, ms: number) => setInterval(callback, ms),
                clearInterval: (handle: unknown) => clearInterval(handle as number),
              },
            }
          : {}),
      });
      for (let i = 0; i < lines; i += 1) {
        console.log(`edge-block line ${i} ${'x'.repeat(90)} user=alice@example.com session=${i}`);
      }
      state = 'running';
      ctx.waitUntil(
        (async () => {
          try {
            // The response must be out before the report starts: the report runs up to its first I/O in one go (without pacing,
            // all of it), and the harness can only time what happens after it has the response (#1033).
            await new Promise((resolve) => setTimeout(resolve, 100));
            if (adapterFlow) {
              // What `runInEdgeContext` does for a throwing handler: the report is fire-and-forget and the invocation's `finally`
              // flushes at once with the deferred DEADLINE, so the assembly runs while a bounded flush is pending.
              void client.logException(new Error('e2e edge report-block'));
              await client.flush(15_000);
            } else {
              await client.logException(new Error('e2e edge report-block'));
              await client.flush(60_000);
            }
            await client.stop(10_000); // the next run launches a fresh client: this one must not keep capturing
            state = 'done';
          } catch (error) {
            state = `failed: ${String(error)}`;
          }
        })(),
      );
      return new Response('accepted');
    },
  };
}
