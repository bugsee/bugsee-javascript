// @bugsee/sveltekit — the `handle` hook (SvelteKit's request hook, `Handle`).
//
// SvelteKit's `handle` WRAPS `resolve(event)`, so it is the natural place to inject the trace `<meta>` into
// the SSR response (`transformPageChunk`) — the client pageload then adopts the server-request trace
// (FE↔BE join). On node the per-request context comes from `@bugsee/node`'s `node:http` emit-patch (so the
// active trace is visible here); the `@bugsee/sveltekit/edge` handle additionally OPENS the context (edge
// has no emit-patch — SvelteKit's wrapping `handle` is what makes full per-request context possible there,
// unlike Nuxt/Nitro).
//
// Compose it in `src/hooks.server.ts`: `export const handle = sequence(bugseeHandle, myHandle)` — SvelteKit's
// `sequence()` merges each handle's `transformPageChunk`. RUNTIME-PORTABLE (adapter-kit only).
import {
  applyJsProfilingPolicy,
  type HeadersLike,
  type TraceDataOptions,
  traceMetaTag,
} from '@bugsee/adapter-kit';
import { readCallerOptions, resolveFailClosedBoolean } from '@bugsee/core';

/** The `resolve` options subset we set (structural; no `@sveltejs/kit` import). */
export interface SvelteKitResolveOptions {
  transformPageChunk?: (input: { html: string; done?: boolean }) => string;
}

/**
 * The subset of SvelteKit's `Handle` input we use. Generic over the event and the result so the hook is
 * assignable to Kit's own `Handle` (`event: RequestEvent`, `resolve(...) => Promise<Response>`) — a fixed
 * `unknown` event / `unknown` result is rejected by `sequence()` under strict TypeScript.
 */
export interface SvelteKitHandleInput<E = unknown, R = unknown> {
  event: E;
  resolve: (event: E, opts?: SvelteKitResolveOptions) => R | Promise<Awaited<R>>;
}

/** A SvelteKit `handle` hook. Generic: it hands back what the framework's `resolve` returns (or its awaited value). */
export type SvelteKitHandle = <E, R>(input: SvelteKitHandleInput<E, R>) => R | Promise<Awaited<R>>;

export interface CreateHandleOptions extends TraceDataOptions {
  /**
   * Serve every rendered HTML page with `Document-Policy: js-profiling`, which the browser CPU profiler
   * (`profiling: true` in the client options) needs: without it the `Profiler` constructor throws and profiling
   * stays off. Default `false`: the header is never added unless you ask. It is APPENDED to a `Document-Policy` the
   * response already has, never overwriting it, and only HTML documents get it (not JSON endpoints, assets or
   * redirects). Only boolean `true` turns it on; any other value stays OFF. A prerendered page served by a CDN or
   * static host never runs this hook: set the header there (see the package README).
   */
  jsProfilingDocumentPolicy?: boolean;
}

/**
 * Resolve the `jsProfilingDocumentPolicy` option: only boolean `true` is ON (it adds a header to every page, so
 * `'false'`, `1`, `null` are read as OFF). Shared with the edge handle.
 */
export function resolveDocumentPolicy(value: unknown): boolean {
  return resolveFailClosedBoolean(value, false);
}

/**
 * Add `Document-Policy: js-profiling` to the HTML response `resolve` produced (sync or async result), merging with
 * an existing policy. The response is returned as it came; a result without readable headers passes through.
 * Shared with the edge handle.
 */
export function withDocumentPolicy<R>(result: R | Promise<Awaited<R>>): R | Promise<Awaited<R>> {
  const apply = <T>(response: T): T => {
    applyJsProfilingPolicy((response as { headers?: HeadersLike } | null | undefined)?.headers);
    return response;
  };
  return typeof (result as { then?: unknown } | null | undefined)?.then === 'function'
    ? (result as Promise<Awaited<R>>).then(apply)
    : apply(result as R);
}

/** Splice a `<meta name="traceparent">` (from the active trace) in before `</head>`. A no-op when no trace is
 *  active or the chunk has no `</head>`. (`transformPageChunk` runs per chunk; `</head>` lands in one chunk.)
 *  Exported so the edge handle (`@bugsee/sveltekit/edge`) reuses the exact same injection. */
export function injectTraceMeta(html: string, options: CreateHandleOptions): string {
  if (!html.includes('</head>')) return html;
  const tag = traceMetaTag(options);
  return tag === '' ? html : html.replace('</head>', `${tag}</head>`);
}

/** Build a SvelteKit `handle` hook that injects the trace `<meta>` into the SSR `<head>`. */
export function createHandle(givenOptions: CreateHandleOptions = {}): SvelteKitHandle {
  // Read ONCE, guarded (round 22): the options were read raw on every rendered chunk, so a revoked Proxy threw out of SvelteKit's
  // render; an options class's getter is read with its instance.
  const options = readCallerOptions<CreateHandleOptions>('createHandle', givenOptions);
  const documentPolicy = resolveDocumentPolicy(options.jsProfilingDocumentPolicy);
  return ({ event, resolve }) => {
    const result = resolve(event, {
      transformPageChunk: ({ html }) => injectTraceMeta(html, options),
    });
    return documentPolicy ? withDocumentPolicy(result) : result;
  };
}

/** The ready-made handle bound to the carrier client. `export const handle = bugseeHandle` in hooks.server. */
export const handle: SvelteKitHandle = createHandle();
