// @bugsee/adapter-kit — `Document-Policy: js-profiling`, the response header the browser's JS Self-Profiling API
// (`profiling: true` in `@bugsee/browser`) needs: without it the `Profiler` constructor throws and profiling stays
// off. The header can only be set by whoever serves the HTML document, so the SSR meta-framework adapters offer it as
// an OPT-IN (never added silently) and share these pure primitives:
//   - the header is APPENDED to an existing `Document-Policy`, never overwriting it (a policy the app already sets,
//     including a `js-profiling=?0` it set on purpose, is left exactly as written);
//   - it is added to HTML DOCUMENT responses only (`text/html`, `application/xhtml+xml`), not to JSON, assets or redirects.
// RUNTIME-PORTABLE (node + edge): structural header shapes only, no DOM / `node:*` import. Never throws.
import { describeValue, reportGuarded, resolveFailClosedBoolean } from '@bugsee/core';
import { ArrayIsArray, ObjectKeys, ReflectApply } from '@bugsee/util';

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

/** Whether a response with this HTTP status can be an HTML document: not a redirect (3xx), nor a bodyless 204/205 or informational 1xx. An unknown status counts as a document. */
export function isDocumentStatus(status: unknown): boolean {
  return (
    typeof status !== 'number' ||
    (status >= 200 && status < 300 && status !== 204 && status !== 205) ||
    status >= 400
  );
}

/**
 * The members of a `Document-Policy` value, split on the commas OUTSIDE quoted strings (it is an RFC 8941
 * dictionary: `report-to="a, b"` is ONE member), or `undefined` when a quote is never closed (a value we cannot parse).
 */
function splitMembers(policy: string): string[] | undefined {
  const members: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < policy.length; i++) {
    const char = policy[i];
    if (quoted && char === '\\') {
      i++; // an escaped character inside a string
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === ',' && !quoted) {
      members.push(policy.slice(start, i));
      start = i + 1;
    }
  }
  if (quoted) {
    return undefined;
  }
  members.push(policy.slice(start));
  return members;
}

/** The dictionary key of one member: what precedes its first `=` or `;`. */
function memberKey(member: string): string {
  return (member.split(/[=;]/, 1)[0] ?? '').trim().toLowerCase();
}

/**
 * The `Document-Policy` value with `js-profiling` appended: the existing value (string, or a list of header lines)
 * comes first and is kept as written; when it already has a `js-profiling` member, or cannot be parsed (an unclosed
 * quoted string), it is returned unchanged.
 */
export function mergeDocumentPolicy(existing: unknown): string {
  const lines = (ArrayIsArray(existing) ? existing : [existing]).filter(
    (line): line is string => typeof line === 'string' && line.trim() !== '',
  );
  const current = lines.map((line) => line.trim()).join(', ');
  if (current === '') {
    return JS_PROFILING_POLICY;
  }
  const members = splitMembers(current);
  // An unparseable value (a quote that never closes) is left exactly as it is: appending to it could change what it
  // means, and the page then just lacks `js-profiling` (the browser reports the profiler as unavailable).
  if (
    members === undefined ||
    members.some((member) => memberKey(member) === JS_PROFILING_POLICY)
  ) {
    return current;
  }
  return `${current}, ${JS_PROFILING_POLICY}`;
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

/** The `node:http` `ServerResponse` subset used (structural: express/koa/nest `res`, the raw fastify reply; no `node:*` import). */
export interface NodeResponseLike {
  readonly headersSent?: boolean;
  readonly statusCode?: number;
  getHeader(name: string): unknown;
  setHeader(name: string, value: string): unknown;
  writeHead(...args: never[]): unknown;
}

/** Marks a response whose `writeHead` is already wrapped, so a second install (two adapters, a re-mount) is a no-op. */
const WRITE_HEAD_PATCHED = Symbol.for('bugsee.documentPolicy.writeHead');

/** The first non-null object among `writeHead`'s optional `[statusMessage, headers]` arguments, with its index. */
function headersArgIndex(args: unknown[]): number {
  return [1, 2].find((i) => typeof args[i] === 'object' && args[i] !== null) ?? -1;
}

/** The LAST key of `record` equal to `name` ignoring case: Node applies a `writeHead` object's keys in order, so the last variant wins. */
function findLastKey(record: HeaderRecord, name: string): string | undefined {
  const wanted = name.toLowerCase();
  return ObjectKeys(record)
    .reverse()
    .find((key) => key.toLowerCase() === wanted);
}

/** `writeHead` arguments with `js-profiling` added when the response about to be sent is HTML. Never mutates the caller's headers object. */
function withDocumentPolicy(res: NodeResponseLike, args: unknown[]): unknown[] {
  // A redirect or a bodyless status is not a document, whatever body or Content-Type the framework gave it.
  if (!isDocumentStatus(typeof args[0] === 'number' ? args[0] : res.statusCode)) {
    return args;
  }
  const at = headersArgIndex(args);
  const given = at === -1 ? undefined : args[at];
  // A raw `[name, value, ...]` array: we cannot tell what it sets without re-implementing Node's parser, so leave it.
  if (ArrayIsArray(given)) {
    return args;
  }
  const record = given === undefined ? undefined : { ...(given as HeaderRecord) };
  const typeKey = record === undefined ? undefined : findLastKey(record, 'content-type');
  const type = typeKey === undefined ? res.getHeader('content-type') : record?.[typeKey];
  if (!isHtmlContentType(ArrayIsArray(type) ? type[0] : type)) {
    return args;
  }
  const policyKey = record === undefined ? undefined : findLastKey(record, DOCUMENT_POLICY_HEADER);
  if (record !== undefined && policyKey !== undefined) {
    // The headers passed to `writeHead` win over `setHeader` ones, so that is the value being extended.
    record[policyKey] = mergeDocumentPolicy(record[policyKey]);
    const next = [...args];
    next[at] = record;
    return next;
  }
  const existing = res.getHeader(DOCUMENT_POLICY_HEADER);
  const merged = mergeDocumentPolicy(existing);
  if (merged !== existing) {
    res.setHeader(DOCUMENT_POLICY_HEADER, merged);
  }
  return args;
}

/**
 * Make a Node `ServerResponse` send `Document-Policy: js-profiling` when it turns out to be an HTML document. Whether
 * a response is HTML is only known when its headers go out (a `Content-Type` set by the route, a default of the
 * framework), so this wraps the response's own `writeHead` (explicit, or the implicit one `res.end()`/`res.write()`
 * trigger): at that moment it appends to an existing `Document-Policy` (a header set with `setHeader` OR passed to
 * `writeHead`, never overwritten), and does nothing for JSON/assets/redirects. A raw-array `writeHead` headers
 * argument is left alone, and so is a redirect or a 204/205. Idempotent per response. Returns whether it installed the wrapper. Never throws.
 */
export function applyJsProfilingPolicyOnWriteHead(
  res: NodeResponseLike | null | undefined,
): boolean {
  try {
    const original = res?.writeHead;
    if (
      res === null ||
      res === undefined ||
      typeof original !== 'function' ||
      (res as unknown as Record<symbol, unknown>)[WRITE_HEAD_PATCHED] === true
    ) {
      return false;
    }
    (res as unknown as Record<symbol, unknown>)[WRITE_HEAD_PATCHED] = true;
    res.writeHead = function bugseeWriteHead(this: unknown, ...args: unknown[]): unknown {
      let sent = args;
      try {
        if (res.headersSent !== true) {
          sent = withDocumentPolicy(res, args);
        }
      } catch {
        // The policy is an extra: a response that refuses it is sent as the app wrote it.
      }
      return ReflectApply(original, this, sent);
    } as NodeResponseLike['writeHead'];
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
