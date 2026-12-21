// `Document-Policy: js-profiling` for a Next app, the response header the browser CPU profiler (`profiling: true` in
// the client options) needs: without it the `Profiler` constructor throws and profiling stays off.
//
// Done in the Next config's `headers()` (applied by Next's server itself, with no page or request code of ours
// involved, so it also reaches prerendered pages; it does NOT apply to `output: 'export'`, which ignores `headers()`), as ONE extra rule that matches document requests only (`Accept` names
// `text/html`), so JSON, RSC payloads, assets and `/_next/*` fetches never carry it.
//
// Merging, not overwriting: Next applies the LAST matching rule when two rules set the same header, so our rule is
// put FIRST and every rule of the app's own that sets a `Document-Policy` gets `js-profiling` appended to ITS value
// (whatever that rule's `source`; kept as written when it already names `js-profiling`, `=?0` included). A policy set elsewhere (middleware, a
// route handler, a CDN) is outside this config and must add the token itself.
import { DOCUMENT_POLICY_HEADER, mergeDocumentPolicy } from '@bugsee/adapter-kit';
import { ArrayIsArray } from '@bugsee/util';

// Local structural copies of `with-bugsee`'s config shapes (that file imports this one: a type import back would be a cycle).
// biome-ignore lint/suspicious/noExplicitAny: a user's Next config is open-ended; only `headers` matters here.
type NextConfigObject = Record<string, any>;
type NextConfigFunction<C extends NextConfigObject> = (
  phase: string,
  context: { defaultConfig: NextConfigObject },
) => C | Promise<C>;
type NextConfigInput<C extends NextConfigObject> = C | Promise<C> | NextConfigFunction<C>;

interface HeaderEntry {
  key?: unknown;
  value?: unknown;
}
interface HeaderRule {
  headers?: unknown;
  [other: string]: unknown;
}

/** `Accept` carries `text/html`: what a browser sends for a page navigation. */
const DOCUMENT_REQUEST = '.*text/html.*';

/**
 * The rule that adds the header to every document request. A FRESH object per call: Next rewrites a rule's `source`
 * in place (base path, i18n prefix), so one shared object would stack the prefix on every `headers()` call.
 */
const ownRule = (): HeaderRule => ({
  source: '/:path*',
  has: [{ type: 'header', key: 'accept', value: DOCUMENT_REQUEST }],
  headers: [{ key: DOCUMENT_POLICY_HEADER, value: mergeDocumentPolicy(undefined) }],
});

/** The app's own rule with `js-profiling` appended to any `Document-Policy` it sets; anything else as it was. */
function mergeRule(rule: unknown): unknown {
  const entries = (rule as HeaderRule | null | undefined)?.headers;
  if (!ArrayIsArray(entries)) {
    return rule;
  }
  return {
    ...(rule as HeaderRule),
    headers: entries.map((entry: HeaderEntry) =>
      typeof entry?.key === 'string' &&
      entry.key.toLowerCase() === DOCUMENT_POLICY_HEADER.toLowerCase()
        ? { ...entry, value: mergeDocumentPolicy(entry.value) }
        : entry,
    ),
  };
}

/** Configs this has already extended, so applying it twice (a shared base config) adds nothing twice. */
const EXTENDED = new WeakSet<object>();

function extend<C extends NextConfigObject>(config: C): C {
  if (EXTENDED.has(config)) {
    return config;
  }
  const userHeaders = config.headers as (() => unknown) | undefined;
  const next = {
    ...config,
    headers: async () => {
      const rules = typeof userHeaders === 'function' ? await userHeaders.call(config) : [];
      return [ownRule(), ...(ArrayIsArray(rules) ? rules.map(mergeRule) : [])];
    },
  };
  EXTENDED.add(next);
  return next;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null)?.then === 'function';
}

/**
 * Serve every HTML page with `Document-Policy: js-profiling` (opt-in; `withBugsee` calls this for
 * `jsProfilingDocumentPolicy: true`). Accepts every config shape `withBugsee` does: an object, a `(phase, ctx)`
 * function or a promise.
 */
export function withJsProfilingDocumentPolicy<C extends NextConfigObject>(
  nextConfig: NextConfigInput<C>,
): NextConfigInput<C> {
  if (typeof nextConfig === 'function') {
    return (async (phase, context) =>
      extend(await (nextConfig as NextConfigFunction<C>)(phase, context))) as NextConfigFunction<C>;
  }
  if (isThenable(nextConfig)) {
    return Promise.resolve(nextConfig).then(extend);
  }
  return extend(nextConfig);
}
