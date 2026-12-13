// A service worker makes SvelteKit build a THIRD output (a client-consumer environment writing into the client
// directory, after the client build): registration.e2e.ts asserts it does not register a second build (#412).
/// <reference lib="webworker" />
const sw = self as unknown as ServiceWorkerGlobalScope;
sw.addEventListener('install', () => {
  void sw.skipWaiting();
});
