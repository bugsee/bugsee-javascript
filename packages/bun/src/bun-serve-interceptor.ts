import { markSdkWrapper } from '@bugsee/core';
import {
  type FetchHandler,
  type ServerInstallable,
  type ServerInstrumentOptions,
  wrapFetchHandler,
} from '@bugsee/node';

// Native Bun.serve instrumentation. Replaces
// `Bun.serve` to wrap its `fetch` handler via the shared `wrapFetchHandler` — so idiomatic
// `Bun.serve({fetch})` apps (which bypass node:http, and so the emit-patch interceptor) get a per-request
// context + http.server transaction. Self-skips when `Bun` is absent (e.g. unit tests on Node). KNOWN GAPS
// `Bun.serve({routes})` per-route handlers + websocket are NOT wrapped, and `server.reload()` rebinds
// the handler without re-instrumenting it — both documented follow-ups.

interface BunServeOptions {
  fetch?: FetchHandler;
  [key: string]: unknown;
}
interface BunLike {
  serve: (options: BunServeOptions) => unknown;
}
interface BunHost {
  Bun?: BunLike;
}

export interface BunServeInterceptorOptions extends ServerInstrumentOptions {
  /** The host object exposing `Bun` (default `globalThis`). Injectable for tests. */
  target?: BunHost;
}

export function createBunServeInterceptor(
  options: BunServeInterceptorOptions = {},
): ServerInstallable {
  // Through `unknown`, as every runtime global is reached: with Bun's own types loaded (bun-test) `Bun.serve` is not this narrow shape.
  const host = options.target ?? (globalThis as unknown as BunHost);
  const instrumentOptions: ServerInstrumentOptions = {
    ...(options.getClient !== undefined ? { getClient: options.getClient } : {}),
    ...(options.newContextId !== undefined ? { newContextId: options.newContextId } : {}),
    ...(options.shouldReport !== undefined ? { shouldReport: options.shouldReport } : {}),
    ...(options.traceResponse !== undefined ? { traceResponse: options.traceResponse } : {}),
  };
  let installed = false;
  let bun: BunLike | undefined;
  let original: BunLike['serve'] | undefined;

  // The patched serve calls the original from one place per branch: what Bun throws for the application (a port in use, options it
  // refuses) is raised there. Built by this one factory so a probe over a thrower registers both places as the SDK's own.
  const patch = (orig: BunLike['serve']): BunLike['serve'] =>
    function patchedServe(this: unknown, serveOptions) {
      if (
        serveOptions !== null &&
        typeof serveOptions === 'object' &&
        typeof serveOptions.fetch === 'function'
      ) {
        return orig.call(this, {
          ...serveOptions,
          fetch: wrapFetchHandler(serveOptions.fetch, instrumentOptions),
        });
      }
      return orig.call(this, serveOptions);
    };

  return {
    install() {
      if (installed) {
        return;
      }
      const target = host.Bun;
      if (target === undefined || typeof target.serve !== 'function') {
        return; // Bun absent — self-skip
      }
      installed = true;
      bun = target;
      original = target.serve;
      target.serve = patch(original);
      const probe = (thrower: unknown) => patch(thrower as BunLike['serve']);
      markSdkWrapper((thrower) => probe(thrower)({ fetch: thrower as unknown as FetchHandler }));
      markSdkWrapper((thrower) => probe(thrower)({}));
    },
    uninstall() {
      if (!installed || bun === undefined || original === undefined) {
        return;
      }
      installed = false;
      bun.serve = original;
      bun = undefined;
      original = undefined;
    },
  };
}
