// Fixture Worker: the module the Astro integration GENERATES for `runtime: 'edge'` (see
// `serverMiddlewareModule`), evaluated at module scope.
import { asInternalClient, getCarrierClient } from '@bugsee/core';
import { createEdgeMiddleware, registerServerEdge } from '../../astro/src/edge';

registerServerEdge('e2e-global-scope-token', { endpoint: '__COLLECTOR__', captureNetwork: false });
const onRequest = createEdgeMiddleware();

export default {
  fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === '/report') return report();
    const context = { request, url: new URL(request.url) };
    return Promise.resolve(
      onRequest(context as never, (() => new Response('ok')) as never) as
        | Response
        | Promise<Response>,
    );
  },
};

/** `/report`: raise an incident through the isolate's launched client and wait for the upload. */
async function report(): Promise<Response> {
  const client = getCarrierClient<{ flush(): Promise<boolean> }>();
  if (client == null) return new Response('NOT LAUNCHED', { status: 500 });
  await asInternalClient(client as never).logException(new Error('GS-249 incident'));
  await client.flush();
  return new Response('reported');
}
