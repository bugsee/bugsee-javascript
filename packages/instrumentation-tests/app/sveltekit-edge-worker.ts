// Fixture Worker for the SvelteKit-edge `waitUntil` e2e (issue #257).
//
// SvelteKit 3 + adapter-cloudflare 9 hands the `handle` hook NO `event.platform`, so the adapter-9 shape is
// reproduced here exactly: a bare event without `platform`, a `resolve` that throws. The ONLY route to a
// request-scoped `waitUntil` is then the platform-global one from the built-in `cloudflare:workers` module,
// which the edge handle must resolve itself — otherwise the isolate freezes at the Response and the incident
// upload is silently dropped.
import { createEdgeHandle, registerServerEdge } from '../../sveltekit/src/edge';

interface Env {
  BUGSEE_ENDPOINT: string;
}

let handle: ReturnType<typeof createEdgeHandle> | undefined;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Lazy launch inside the request, as the Kit 3 + adapter 9 deployment must (module scope has no env).
    if (handle === undefined) {
      const client = registerServerEdge('e2e-sveltekit-edge-token', {
        endpoint: env.BUGSEE_ENDPOINT,
        captureNetwork: false,
      });
      handle = createEdgeHandle({ getClient: () => client });
    }
    const event = {
      request: { method: request.method },
      url: { pathname: new URL(request.url).pathname },
      route: { id: '/boom' },
    };
    try {
      await (handle({
        event,
        resolve: () => Promise.reject(new Error('sveltekit-edge-boom-257')),
      }) as Promise<unknown>);
    } catch {
      // SvelteKit's own handleError turns a throwing load into a 500; the handle rethrows.
    }
    return new Response('responded', { status: 500 });
  },
};
