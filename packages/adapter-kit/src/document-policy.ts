// @bugsee/adapter-kit — `Document-Policy: js-profiling`, the response header the browser's JS Self-Profiling API
// (`profiling: true` in `@bugsee/browser`) needs: without it the `Profiler` constructor throws and profiling stays
// off. The header can only be set by whoever serves the HTML document, so the SSR meta-framework adapters offer it as
// an OPT-IN (never added silently) and share these pure primitives:
//   - the header is APPENDED to an existing `Document-Policy`, never overwriting it (a policy the app already sets,
//     including a `js-profiling=?0` it set on purpose, is left exactly as written);
//   - it is added to HTML DOCUMENT responses only (`text/html`, `application/xhtml+xml`), not to JSON, assets or redirects.
// RUNTIME-PORTABLE (node + edge): structural header shapes only, no DOM / `node:*` import. Never throws.
import { describeValue, reportGuarded, resolveFailClosedBoolean } from '@bugsee/core';
import { ArrayIsArray, ObjectKeys } from '@bugsee/util';

/** The header the JS Self-Profiling API is gated on. */
export const DOCUMENT_POLICY_HEADER = 'Document-Policy';
/** The policy token appended to it. */
export const JS_PROFILING_POLICY = 'js-profiling';

/** The `Headers` subset used (structural: a fetch `Headers`, SvelteKit/Astro/Remix response headers). */
export interface HeadersLike {
  get(name: string): string | null;
  set(name: string, value: string): void;
}

/** A plain header record, as Nitro's `render:response` hands over (values may be a string or a list). */
export type HeaderRecord = Record<string, string | string[] | number | undefined>;

/** Whether a `Content-Type` value names an HTML document (`text/html`, `application/xhtml+xml`), parameters ignored. */
export function isHtmlContentType(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  const mime = (value.split(';')[0] ?? '').trim().toLowerCase();
  return mime === 'text/html' || mime === 'application/xhtml+xml';
}

/** Whether a `Document-Policy` value already has a `js-profiling` member (any value: `js-profiling=?0` is a choice). */
function hasJsProfiling(policy: string): boolean {
  return policy
    .split(',')
    .some(
      (member) =>
        (member.split(';')[0] ?? '').split('=')[0]?.trim().toLowerCase() === JS_PROFILING_POLICY,
    );
}

/**
 * The `Document-Policy` value with `js-profiling` appended: the existing value (string, or a list of header lines)
 * comes first and is kept as written; when it already has a `js-profiling` member it is returned unchanged.
 */
export function mergeDocumentPolicy(existing: unknown): string {
  const lines = (ArrayIsArray(existing) ? existing : [existing]).filter(
    (line): line is string => typeof line === 'string' && line.trim() !== '',
  );
  const current = lines.map((line) => line.trim()).join(', ');
  if (current === '') {
    return JS_PROFILING_POLICY;
  }
  return hasJsProfiling(current) ? current : `${current}, ${JS_PROFILING_POLICY}`;
}

/**
 * Add `js-profiling` to a response's `Document-Policy` when it is an HTML document. Returns whether it set the
 * header. Swallows a headers object that refuses the write (immutable headers of a redirect/fetch response).
 */
export function applyJsProfilingPolicy(headers: HeadersLike | null | undefined): boolean {
  try {
    if (
      headers === null ||
      headers === undefined ||
      !isHtmlContentType(headers.get('content-type'))
    ) {
      return false;
    }
    const existing = headers.get(DOCUMENT_POLICY_HEADER);
    const merged = mergeDocumentPolicy(existing);
    if (merged !== existing) {
      headers.set(DOCUMENT_POLICY_HEADER, merged);
    }
    return true;
  } catch {
    return false;
  }
}

/** The key of `record` equal to `name` ignoring case (header names are case-insensitive), or `undefined`. */
function findKey(record: HeaderRecord, name: string): string | undefined {
  const wanted = name.toLowerCase();
  return ObjectKeys(record).find((key) => key.toLowerCase() === wanted);
}

/** {@link applyJsProfilingPolicy} for a plain header record (Nitro `render:response`). Keeps the record's own key casing. */
export function applyJsProfilingPolicyToRecord(
  record: HeaderRecord | null | undefined,
  /** A `Document-Policy` already set on the response by other means, used when the record itself has none. */
  alreadySet?: unknown,
): boolean {
  try {
    if (record === null || record === undefined) {
      return false;
    }
    const typeKey = findKey(record, 'content-type');
    const type = typeKey === undefined ? undefined : record[typeKey];
    if (!isHtmlContentType(ArrayIsArray(type) ? type[0] : type)) {
      return false;
    }
    const policyKey = findKey(record, DOCUMENT_POLICY_HEADER) ?? DOCUMENT_POLICY_HEADER;
    record[policyKey] = mergeDocumentPolicy(record[policyKey] ?? alreadySet);
    return true;
  } catch {
    return false;
  }
}

/** The Nitro `render:response` payload subset (structural; no `nitropack` dep). */
export interface NitroResponseLike {
  headers?: HeaderRecord;
}

/** The H3 event subset read for an already-set `Document-Policy` (h3 v1 `node.res`, h3 v2 `res.headers`). */
export interface NitroEventLike {
  node?: { res?: { getHeader?(name: string): unknown } };
  res?: { headers?: { get?(name: string): string | null } };
}

/** The `Document-Policy` already set on the event's response (`routeRules.headers`, middleware), guarded. */
function eventDocumentPolicy(event: NitroEventLike | null | undefined): unknown {
  try {
    return (
      event?.node?.res?.getHeader?.(DOCUMENT_POLICY_HEADER) ??
      event?.res?.headers?.get?.(DOCUMENT_POLICY_HEADER) ??
      undefined
    );
  } catch {
    return undefined;
  }
}

/**
 * The body of a Nitro `render:response` hook (node and edge). Older Nuxt (3.x, 4.0) hands over a header record that
 * holds only what the renderer set itself, and Nitro then WRITES that record over the event's headers, so a
 * `Document-Policy` set earlier (route rules, middleware) would be replaced: it is read from the event and merged in.
 */
export function applyNitroDocumentPolicy(
  response: NitroResponseLike | null | undefined,
  context?: { event?: NitroEventLike } | null,
): boolean {
  try {
    return applyJsProfilingPolicyToRecord(response?.headers, eventDocumentPolicy(context?.event));
  } catch {
    return false;
  }
}

/**
 * Resolve an adapter's `jsProfilingDocumentPolicy` option: only boolean `true` is ON (it adds a header to every page);
 * anything else is OFF, and a non-boolean value is reported through `onError`.
 */
export function resolveJsProfilingDocumentPolicy(
  value: unknown,
  onError: ((error: Error) => void) | undefined,
): boolean {
  if (value !== undefined && typeof value !== 'boolean') {
    reportGuarded(
      onError,
      new Error(
        `Bugsee: jsProfilingDocumentPolicy must be a boolean (got ${describeValue(value)}); the Document-Policy header stays OFF`,
      ),
    );
  }
  return resolveFailClosedBoolean(value, false);
}
