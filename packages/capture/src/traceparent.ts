import { w3cId } from '@bugsee/core';
import {
  ArrayIsArray,
  describeValue,
  NumberParseInt,
  ObjectKeys,
  reportGuarded,
} from '@bugsee/util';
import type { OutgoingRequest, RequestDecorator } from './request-decorator';
import {
  type BugseeTraceState,
  encodeBugseeState,
  parseTracestate,
  serializeTracestate,
  setTracestateEntry,
} from './tracestate';

// The W3C trace-context propagation transformer — a RequestDecorator (its first
// consumer) that injects `traceparent` on outgoing requests so a frontend trace links to the backend
// trace (the Next.js / SSR story). The trace context comes from the Bugsee active transaction (its
// traceId/spanId are already W3C-shaped) — no @opentelemetry/* dependency.
//
// SECURITY: same-origin requests propagate by default; CROSS-ORIGIN requests are propagated ONLY when the
// URL matches an explicit `allowlist` — injecting `traceparent` to a third party would leak the trace
// topology. An existing `traceparent` (an upstream trace context) is never overridden.

/** The active trace this decorator propagates — a Bugsee transaction/span (structural). */
export interface TraceContextSource {
  getTraceId(): string;
  getSpanId(): string;
  /** Whether the trace is sampled (sets the traceparent flags); absent → treated as sampled. */
  isSampled?(): boolean;
}

/** Structural `URLPattern` (no DOM lib in this package): an instance from any realm. */
export interface UrlPatternLike {
  test(input: string): boolean;
  exec(input: string): unknown;
  readonly pathname: string;
}

/** A `URLPatternInit`-like dictionary (`{ hostname: '*.example.com', pathname: '/api/*' }`). Needs the platform `URLPattern`. */
export interface UrlPatternInitLike {
  readonly protocol?: string;
  readonly username?: string;
  readonly password?: string;
  readonly hostname?: string;
  readonly port?: string;
  readonly pathname?: string;
  readonly search?: string;
  readonly hash?: string;
  readonly baseURL?: string;
}

/** One `tracePropagationTargets` / `allowlist` entry: string = substring, RegExp = test, URLPattern or init = native pattern match. */
export type PropagationTarget = string | RegExp | UrlPatternLike | UrlPatternInitLike;

export interface TraceparentDecoratorOptions {
  /** The active trace to propagate (e.g. the performance extension's `getActiveSpan`). */
  getActiveSpan: () => TraceContextSource | undefined;
  /** The app origin for same-origin detection. Default `globalThis.location?.origin` (undefined in Node). */
  origin?: string;
  /** Cross-origin URLs allowed to receive `traceparent` (same-origin always is). string = substring match;
   *  RegExp = test; a `URLPattern` (or its init object, where the platform has `URLPattern`; never polyfilled) =
   *  native match against the absolute URL (a protocol-relative `//host/x` request never matches a pattern: use a string or RegExp for those). Without it, `traceparent` is NEVER sent cross-origin. */
  allowlist?: ReadonlyArray<PropagationTarget>;
  /** Resolve a URL (against `base`) to its origin; injectable for tests. Default the global `URL`. */
  resolveOrigin?: (url: string, base: string) => string | undefined;
  /**
   * The Bugsee `tracestate` payload to propagate alongside `traceparent` (record flag + the originating
   * session-correlation id). Absent or empty → no `tracestate` is added.
   * On a forwarding hop this carries the INBOUND originator's state (so the originating session id flows
   * through unchanged), set as the `bugsee=` vendor entry on any tracestate already on the outgoing request.
   */
  getBugseeState?: () => BugseeTraceState | undefined;
  /** Where an invalid `allowlist` is reported (once, at creation). A throwing sink is swallowed. */
  onError?: (error: unknown) => void;
}

const W3C_VERSION = '00';

const HEX2_RE = /^[0-9a-f]{2}$/;

/** A parsed inbound W3C `traceparent` (for server-side trace continuation). */
export interface ParsedTraceparent {
  traceId: string;
  spanId: string;
  /** Whether the upstream sampled the trace (the low bit of the trace-flags). */
  sampled: boolean;
}

/**
 * Parse an inbound W3C `traceparent` for server-side trace CONTINUATION (the inverse of the decorator) —
 * a backend adapter adopts the trace id so the frontend↔backend traces link. Defensive (the design's
 * "trust the inbound header but parse defensively"): returns `undefined` for any non-conforming header, so
 * the caller starts a fresh trace instead of throwing. Tolerates surrounding whitespace, uppercase hex,
 * and future versions with extra fields (parses the first four); rejects the forbidden version `ff` and
 * all-zero / wrong-length ids per the spec.
 */
export function parseTraceparent(header: string | undefined): ParsedTraceparent | undefined {
  if (typeof header !== 'string') {
    return undefined;
  }
  const fields = header.trim().toLowerCase().split('-');
  const [version = '', traceId = '', spanId = '', flags = ''] = fields;
  if (!HEX2_RE.test(version) || version === 'ff') {
    return undefined;
  }
  // W3C: a version-00 header has EXACTLY four fields and a parser must reject one carrying more. The
  // tolerance below — parse the first four, ignore the rest — is what the spec asks of parsers reading a
  // FUTURE version they do not understand; applying it to 00 as well meant adopting a trace id from a
  // peer whose header the spec calls invalid.
  if (version === '00' && fields.length !== 4) {
    return undefined;
  }
  // The one W3C id rule (`w3cId`): hex of the exact length, never all zero. The same rule a trace the application wrote passes.
  if (w3cId(traceId, 32) === undefined || w3cId(spanId, 16) === undefined) {
    return undefined;
  }
  if (!HEX2_RE.test(flags)) {
    return undefined;
  }
  return { traceId, spanId, sampled: (NumberParseInt(flags, 16) & 1) === 1 };
}

const defaultResolveOrigin = (url: string, base: string): string | undefined => {
  const URLCtor = (
    globalThis as unknown as { URL?: new (u: string, b?: string) => { origin: string } }
  ).URL;
  if (URLCtor === undefined) {
    return undefined;
  }
  try {
    return new URLCtor(url, base).origin;
  } catch {
    return undefined; // unparseable → treated as cross-origin (allowlist only)
  }
};

const hasHeader = (headers: Readonly<Record<string, string>>, lowercaseName: string): boolean =>
  ObjectKeys(headers).some((key) => key.toLowerCase() === lowercaseName);

const headerValue = (
  headers: Readonly<Record<string, string>>,
  lowercaseName: string,
): string | undefined => {
  for (const key of ObjectKeys(headers)) {
    if (key.toLowerCase() === lowercaseName) {
      return headers[key];
    }
  }
  return undefined;
};

const isUrlPatternLike = (v: unknown): v is UrlPatternLike =>
  typeof v === 'object' &&
  v !== null &&
  typeof (v as UrlPatternLike).test === 'function' &&
  typeof (v as UrlPatternLike).exec === 'function' &&
  typeof (v as UrlPatternLike).pathname === 'string';

const INIT_KEYS = [
  'protocol',
  'username',
  'password',
  'hostname',
  'port',
  'pathname',
  'search',
  'hash',
  'baseURL',
];

/** A dictionary of ONLY `URLPatternInit` members (non-empty strings only; an `undefined` or `''` member, e.g. an unset env var, can be a wildcard): a stray key would be ignored by the native
 *  constructor and the pattern would match every URL, so anything else is rejected (fail closed). */
const isPlainInit = (v: unknown): v is UrlPatternInitLike => {
  if (typeof v !== 'object' || v === null) {
    return false;
  }
  const record = v as Record<string, unknown>;
  const keys = ObjectKeys(v);
  return (
    keys.every((k) => INIT_KEYS.includes(k) && typeof record[k] === 'string' && record[k] !== '') &&
    keys.length > 0
  );
};

/** A native instance exposes its components (a stand-in without a string `hostname` is not judged). Rather than compare
 *  component text (`*`, `/*`, `**`, `(.*)?`, `*.*`, `''` for an unset variable ... all spell "anything"), ask the pattern itself: one
 *  that accepts an arbitrary unrelated scheme + host + path (an unspecified component is `''`, so `{port: ''}` and `{}` accept it
 *  too) names no destination and would send the trace to every third party. A throwing probe is not a wildcard. */
const isMatchEverything = (p: UrlPatternLike): boolean => {
  if (typeof (p as unknown as { hostname?: unknown }).hostname !== 'string') {
    return false;
  }
  try {
    // an arbitrary scheme and the real-world ones (a scheme-only `{protocol: 'https'}` names no destination), over a shallow
    // and a deep host/path (`/*/*`, `*.*.*` need several segments / labels)
    return PROBE_SCHEMES.some((protocol) =>
      PROBE_TARGETS.some(
        (target) => (p.test as (input: unknown) => unknown)({ protocol, ...target }) === true,
      ),
    );
  } catch {
    return false;
  }
};

const PROBE_TARGETS = [
  { hostname: 'zzq.invalid', pathname: '/zzq' },
  { hostname: 'zzq.zzq.zzq.invalid', pathname: '/zzq/zzq/zzq' },
];

const PROBE_SCHEMES = ['zzq', 'https', 'http', 'wss', 'ws'];

const WILDCARD_MESSAGE =
  'tracePropagationTargets URLPattern would match (nearly) every URL (it names no destination, e.g. an unset env var); the entry is ignored';

const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

/** A throwing matcher (a cross-realm or third-party pattern) is simply "no match" (fail closed). */
function safeTest(pattern: UrlPatternLike, url: string): boolean {
  try {
    // a pattern without a hostname would match a relative / unparseable string: only an absolute URL can match
    return ABSOLUTE_URL.test(url) && pattern.test(url) === true;
  } catch {
    return false;
  }
}

type AllowTarget = (url: string) => boolean;

/**
 * Validate `tracePropagationTargets` ONCE: it decides which third parties receive the trace and session
 * ids, so a value that cannot be understood must send to NOBODY and say so. A non-array is ignored (reported); an
 * entry that is not a string, RegExp, URLPattern or URLPattern init dictionary is skipped (reported); an empty string is dropped (`''` is a
 * substring of every URL: `process.env.TARGETS.split(',')` with the variable unset); a `/g` or `/y` RegExp is
 * copied without those flags (`test` on a stateful regex alternates sent / not sent and writes the app's own
 * `lastIndex`).
 */
function compileTargets(
  list: unknown,
  onError: ((error: unknown) => void) | undefined,
): AllowTarget[] {
  // a throwing or rejecting sink must not break creating the decorator
  const report = (message: string): void => reportGuarded(onError, new Error(message));
  if (list === undefined) {
    return [];
  }
  let isList: boolean;
  try {
    isList = ArrayIsArray(list); // throws on a revoked Proxy
  } catch {
    isList = false;
  }
  if (!isList) {
    report(
      `tracePropagationTargets must be an array of strings / RegExps / URLPatterns (got ${describeValue(list)}); the trace is propagated to no cross-origin target`,
    );
    return [];
  }
  const targets: AllowTarget[] = [];
  let entries: unknown[];
  try {
    entries = [...(list as unknown[])]; // a hostile array (throwing iterator / index getter) is read once, here
  } catch {
    report(
      'tracePropagationTargets could not be read; the trace is propagated to no cross-origin target',
    );
    return [];
  }
  for (const entry of entries) {
    try {
      if (typeof entry === 'string') {
        if (entry !== '') {
          targets.push((url) => url.includes(entry));
        }
      } else if (entry instanceof RegExp) {
        const pattern = new RegExp(entry.source, entry.flags.replace(/[gy]/g, ''));
        targets.push((url) => pattern.test(url));
      } else if (isUrlPatternLike(entry)) {
        if (isMatchEverything(entry)) {
          report(WILDCARD_MESSAGE);
        } else {
          targets.push((url) => safeTest(entry, url));
        }
      } else if (isPlainInit(entry)) {
        const Ctor = (
          globalThis as unknown as { URLPattern?: new (init: unknown) => UrlPatternLike }
        ).URLPattern;
        let pattern: UrlPatternLike | undefined;
        try {
          pattern = Ctor === undefined ? undefined : new Ctor(entry);
        } catch {
          pattern = undefined;
        }
        if (pattern === undefined) {
          report(
            `tracePropagationTargets URLPattern init is unsupported here (no URLPattern or invalid init); the entry is ignored`,
          );
        } else if (isMatchEverything(pattern)) {
          report(WILDCARD_MESSAGE);
        } else {
          const compiled = pattern;
          targets.push((url) => safeTest(compiled, url));
        }
      } else {
        report(
          `tracePropagationTargets entries must be strings, RegExps, URLPatterns or URLPatternInit dictionaries of non-empty string members (got ${describeValue(entry)}); the entry is ignored`,
        );
      }
    } catch {
      // a hostile entry (throwing accessor) must not break creating the decorator
      report('tracePropagationTargets entry could not be read; the entry is ignored');
    }
  }
  return targets;
}

export function createTraceparentDecorator(options: TraceparentDecoratorOptions): RequestDecorator {
  const origin =
    options.origin ??
    (globalThis as unknown as { location?: { origin?: string } }).location?.origin;
  const allowlist = compileTargets(options.allowlist, options.onError);
  const resolveOrigin = options.resolveOrigin ?? defaultResolveOrigin;

  const isAllowed = (url: string): boolean => {
    // Same-origin (including relative URLs resolved against the app origin) is always allowed.
    try {
      if (origin !== undefined && resolveOrigin(url, origin) === origin) {
        return true;
      }
    } catch {
      // a throwing resolver: not provably same-origin
    }
    // Cross-origin / unparseable / unknown app origin → ONLY an explicit allowlist match (no silent leak). A matcher that
    // throws (a string target's `includes` on a non-string URL) is "no match": capture must never break the host's request.
    return allowlist.some((matches) => {
      try {
        return matches(url);
      } catch {
        return false;
      }
    });
  };

  return (request: OutgoingRequest) => {
    if (hasHeader(request.headers, 'traceparent')) {
      return undefined; // respect an existing upstream trace context
    }
    if (!isAllowed(request.url)) {
      return undefined;
    }
    const span = options.getActiveSpan();
    if (span === undefined) {
      return undefined;
    }
    const flags = span.isSampled?.() === false ? '00' : '01';
    const result: Record<string, string> = {
      traceparent: `${W3C_VERSION}-${span.getTraceId()}-${span.getSpanId()}-${flags}`,
    };
    // Bugsee vendor tracestate: set our `bugsee=` entry on any tracestate already on the request,
    // preserving other vendors + moving ours to the front. Skipped when there is no Bugsee state to carry.
    const bugseeState = options.getBugseeState?.();
    if (bugseeState !== undefined) {
      const value = encodeBugseeState(bugseeState);
      if (value.length > 0) {
        const existing = parseTracestate(headerValue(request.headers, 'tracestate'));
        result.tracestate = serializeTracestate(setTracestateEntry(existing, 'bugsee', value));
      }
    }
    return result;
  };
}
