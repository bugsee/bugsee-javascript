// The REAL Service Worker of the `withBugseeEvent` e2e (`test/sw-event.browser.e2e.ts`). Its `fetch` handler is wrapped
// with `withBugseeEvent` and throws for `/boom`: the wrapper captures the error with `logException` and RETHROWS it so the
// platform still sees the failure, and the rethrow then reaches the worker's global `error` detector with the same object.
// The page asks the worker for the SDK-internal errors it collected through a `message` round trip.
import { launch, withBugseeEvent } from '@bugsee/webworker';
import { SW_BOOM_MESSAGE, SW_UNWRAPPED_MESSAGE } from './sw-event-constants';

interface ExtendableEvent extends Event {
  waitUntil(promise: Promise<unknown>): void;
}
interface FetchEvent extends ExtendableEvent {
  readonly request: Request;
}
interface SwScope {
  location: Location;
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void> };
  addEventListener(type: string, listener: (event: never) => void): void;
}
const sw = self as unknown as SwScope;

const sdkErrors: string[] = [];
const collector = new URL(sw.location.href).searchParams.get('collector') ?? '';
const bugsee = launch('e2e-app-token', {
  endpoint: collector,
  appVersion: '1.0.0',
  appBuild: '1',
  persist: false,
  recover: false,
  onError: (error: unknown) => sdkErrors.push(String(error)),
});

sw.addEventListener('install', (event: ExtendableEvent) => event.waitUntil(sw.skipWaiting()));
sw.addEventListener('activate', (event: ExtendableEvent) => event.waitUntil(sw.clients.claim()));
sw.addEventListener(
  'fetch',
  withBugseeEvent(bugsee, (event: FetchEvent) => {
    if (new URL(event.request.url).pathname === '/boom') {
      throw new Error(SW_BOOM_MESSAGE);
    }
  }),
);
sw.addEventListener(
  'message',
  (event: ExtendableEvent & { data: unknown; ports: readonly MessagePort[] }) => {
    if (event.data === 'crash') {
      // NOT wrapped: proves the global `error` detector is live here, so "one upload" above is the dedup, not a dead detector.
      throw new Error(SW_UNWRAPPED_MESSAGE);
    }
    // Settle every upload first, so the page reads the errors of a finished run.
    event.waitUntil(
      bugsee.flush().then(() => {
        event.ports[0]?.postMessage(sdkErrors);
      }),
    );
  },
);
