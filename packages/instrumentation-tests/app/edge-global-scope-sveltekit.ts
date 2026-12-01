// Fixture Worker: the SvelteKit edge adapter launched at MODULE SCOPE, exactly as the package README shows
// (`hooks.server.ts`). workerd forbids random generation / timers / I/O in global scope, so a launch that
// touches them there 500s every route (issue #249).
import { asInternalClient, getCarrierClient } from '@bugsee/core';
import { createEdgeHandle, registerServerEdge } from '../../sveltekit/src/edge';

registerServerEdge('e2e-global-scope-token', {
  endpoint: '__COLLECTOR__',
  captureNetwork: false,
});
const handle = createEdgeHandle();

export default {
  fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === '/report') return report();
    const event = { request, url: new URL(request.url) };
    return Promise.resolve(
      handle({ event, resolve: () => new Response('ok') } as never) as Response | Promise<Response>,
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
