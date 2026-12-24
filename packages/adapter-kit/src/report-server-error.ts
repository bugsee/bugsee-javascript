// @bugsee/adapter-kit — the server-error bridge: stitch a framework's server-side throw to the
// active Bugsee session. Shared by every SSR meta-framework adapter (Next.js `onRequestError`, SvelteKit
// `handleError`, Remix `handleError`, Nuxt `nitroApp.hooks('error')`, Astro middleware catch) — each maps
// its framework's error context to a capture `event`, then delegates the reporting here.
//
// RUNTIME-PORTABLE (node + edge): uses only @bugsee/core APIs. Correlation to the session is automatic —
// `logException` snapshots the active per-request context. Fully defensive: never throws out of the hook.
import {
  asInternalClient,
  type BugseeClient,
  captureCallSiteStack,
  getCarrierClient,
  type InternalLogExceptionOptions,
} from '@bugsee/core';
import { sanitizeUrlPath } from '@bugsee/protocol';

export interface ReportServerErrorOptions {
  /** Resolve the Bugsee client. Default: the process/isolate carrier singleton. */
  getClient?: () => BugseeClient | undefined;
  /**
   * The framework's route attribution (name + params), written into the REPORT's description. Never an `events.user` entry: that stream
   * belongs to the application, and the SDK must not write into it.
   */
  attribution?: { name: string; params?: Record<string, unknown> };
  /** `logException` mechanism. Default `'http-error'`. */
  mechanism?: NonNullable<InternalLogExceptionOptions['mechanism']>;
  /**
   * File the report as UNHANDLED (`handled: false`, never a crash: the server survives): the framework's hook saw the error and no app
   * recovery path the SDK can see answered it (#689). Default `false` (handled), which the other adapters rely on.
   */
  unhandled?: boolean;
  /**
   * The adapter's outermost function (its hook closure). For a value with no stack of its own (a thrown string), the report's location
   * is the framework's call into the application, with every frame up to and including this function dropped. Defaults to
   * {@link reportServerError}.
   */
  callSiteBoundary?: (...args: never[]) => unknown;
  /**
   * @internal A call-site stack the adapter captured earlier (see `captureCallSiteStack`), for a report filed AFTER an async app recovery
   * path settles: by then the application's frames are gone from the live stack. Wins over `callSiteBoundary`.
   */
  callSiteStack?: string;
}

const MAX_ATTRIBUTION_PARAMS = 20;
const MAX_ATTRIBUTION_KEY = 64;
const MAX_ATTRIBUTION_VALUE = 200;

const clipTo = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit - 1)}\u2026` : text;

/**
 * Param keys that carry a REQUEST ADDRESS. The report description is shipped, so such a value is reduced to the bare request path
 * (`sanitizeUrlPath`: no query, fragment or userinfo; the same one definition every server path uses) HERE, whatever the adapter
 * passed: Next's `request.path` and Nuxt's `event.path` both include the query string, which routinely carries tokens.
 */
const ADDRESS_KEYS: ReadonlySet<string> = new Set(['path', 'pathname']);

function showValue(value: unknown, key: string): string {
  if (typeof value === 'string') {
    return clipTo(ADDRESS_KEYS.has(key) ? sanitizeUrlPath(value) : value, MAX_ATTRIBUTION_VALUE);
  }
  try {
    return clipTo(JSON.stringify(value) ?? String(value), MAX_ATTRIBUTION_VALUE);
  } catch {
    return '[unserializable]'; // circular, or a throwing toJSON
  }
}

/** The route attribution as description text: a header line, then a bounded `key: value` line per param. Never throws. */
export function renderAttribution(name: string, params?: Record<string, unknown>): string {
  const lines = [`Server context (${name}):`];
  try {
    for (const [key, value] of Object.entries(params ?? {})) {
      if (value === undefined) continue;
      if (lines.length > MAX_ATTRIBUTION_PARAMS) break;
      lines.push(`  ${clipTo(key, MAX_ATTRIBUTION_KEY)}: ${showValue(value, key)}`);
    }
  } catch {
    // hostile params (a throwing proxy): the header alone still names the framework seam
  }
  return lines.join('\n');
}

/**
 * Report a framework server-side error to Bugsee, correlated to the active session, with the route attribution in its description.
 * Never throws: safe to call from any framework error hook.
 */
export function reportServerError(error: unknown, options: ReportServerErrorOptions = {}): void {
  try {
    const client = (options.getClient ?? (() => getCarrierClient<BugseeClient>()))();
    if (client === undefined) return;
    // The call site, for every value (round 17): an Error whose stack was stripped is located by it too, never by this SDK function.
    const callSiteStack =
      options.callSiteStack ?? captureCallSiteStack(options.callSiteBoundary ?? reportServerError);
    void asInternalClient(client).logException(error, {
      mechanism: options.mechanism ?? 'http-error',
      detected: true, // a request error the adapter caught: flood-controlled like an HTTP error (the app's own logException is not)
      ...(options.unhandled === true ? { unhandled: true } : {}),
      ...(options.attribution !== undefined
        ? {
            extraDescription: renderAttribution(
              options.attribution.name,
              options.attribution.params,
            ),
          }
        : {}),
      ...(callSiteStack !== undefined ? { callSiteStack } : {}),
    });
  } catch {
    // Never replace / disrupt the framework's own error handling.
  }
}
