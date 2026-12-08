// @bugsee/adapter-kit — the trace-data primitive: read the active server-request trace as a W3C
// `traceparent`, for injecting into the SSR HTML (`<meta name="traceparent">`) so the client pageload
// adopts the server trace (BE→FE continuation, the moat's correlation capstone). Shared by every SSR
// meta-framework adapter (Next.js `generateMetadata`, SvelteKit `transformPageChunk`, Nuxt `render:html`,
// Remix `getMetaTagTransformer`, Astro middleware HTML rewrite).
//
// RUNTIME-PORTABLE (node + edge): reads the trace through the core `ContextProvider` (`RequestContext.trace`)
// — never a node-only store or the DOM performance ext. Fully defensive — never throws.
import {
  type BugseeClient,
  ContextProviderToken,
  getCarrierClient,
  readCallerOptions,
  readContextIds,
} from '@bugsee/core';

/** W3C trace-context version (`traceparent` = `<version>-<traceId>-<spanId>-<flags>`). */
const W3C_VERSION = '00';

export interface TraceDataOptions {
  /** Resolve the Bugsee client. Default: the process/isolate carrier singleton. */
  getClient?: () => BugseeClient | undefined;
}

/** The active server-request trace as a W3C `traceparent` string, or `undefined` when none is active. */
export function getTraceparent(givenOptions: TraceDataOptions = {}): string | undefined {
  // Read ONCE, guarded (round 23): a hostile argument counts as no options (the carrier client), and an options class's `getClient`
  // method runs bound to its instance. The shared root of every adapter's trace-meta helper.
  const options = readCallerOptions<TraceDataOptions>('getTraceparent', givenOptions, [
    'getClient',
  ]);
  try {
    const client = (options.getClient ?? (() => getCarrierClient<BugseeClient>()))();
    if (client === undefined) return undefined;
    const provider = client
      .getServiceProvider(ContextProviderToken)
      .getImmediate({ optional: true });
    // Read once, guarded, and only a W3C id pair (round 20): the context is the application's to write, and this string goes into the
    // page's HTML unescaped. `readContextIds` applies the one W3C rule (`w3cId`, round 21): lower-case hex of the exact length, never
    // all zero, an upper-case id lower-cased; anything else is no trace. The same rule as request.json and outgoing propagation.
    const trace = readContextIds(provider?.getCurrent())?.trace;
    if (trace === undefined) return undefined;
    return `${W3C_VERSION}-${trace.traceId}-${trace.spanId}-${trace.sampled ? '01' : '00'}`;
  } catch {
    return undefined;
  }
}

/** The active trace as `{ traceparent }` meta entries (or `{}`) — spread into a framework's SSR `<meta>`
 *  injection / metadata surface. */
export function traceMetaEntries(options: TraceDataOptions = {}): Record<string, string> {
  const traceparent = getTraceparent(options);
  return traceparent === undefined ? {} : { traceparent };
}

/** The active trace as a `<meta name="traceparent">` tag string (or `''` when no trace is active) — inject
 *  into the SSR `<head>` so the client pageload adopts the server trace (BE→FE continuation). `traceparent`
 *  is a fixed `version-hex-hex-hex` shape (no HTML-special chars), so no attribute escaping is needed. The
 *  shared home for every adapter's `<meta>` injection (Nuxt `render:html`, Remix stream, SvelteKit
 *  `transformPageChunk`, Astro middleware). */
export function traceMetaTag(options: TraceDataOptions = {}): string {
  const traceparent = getTraceparent(options);
  return traceparent === undefined ? '' : `<meta name="traceparent" content="${traceparent}">`;
}
