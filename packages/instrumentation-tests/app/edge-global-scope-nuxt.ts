// Fixture Worker: the Nuxt/Nitro edge plugin installed at MODULE SCOPE (a Nitro plugin runs at load).
import { asInternalClient, getCarrierClient } from '@bugsee/core';
import { installBugseeNitroEdge } from '../../nuxt/src/nitro-edge';

installBugseeNitroEdge(
  { hooks: { hook: () => undefined } },
  { appToken: 'e2e-global-scope-token', endpoint: '__COLLECTOR__', captureNetwork: false },
);

export default {
  fetch(request: Request): Response | Promise<Response> {
    if (new URL(request.url).pathname === '/report') return report();
    return new Response('ok');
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
