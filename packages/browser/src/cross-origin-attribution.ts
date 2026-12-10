import type { NetworkEvent } from '@bugsee/protocol';
import { ArrayIsArray, MathMax } from '@bugsee/util';

// Best-effort ATTRIBUTION for an opaque cross-origin "Script error." (no `error`, no `filename`). The browser hides
// everything about such an error on purpose, so the page cannot say which script threw. What it CAN do is list the
// likely suspects from data it already holds, clearly labelled as non-authoritative:
//  - cross-origin script hosts from Resource Timing (HOST ONLY — never path/query/fragment: third-party script URLs
//    routinely carry tokens or account ids, and the host is enough to recognise the vendor);
//  - ranked first: a host with a failed network request (fetch/xhr/ws/sse error, or a 4xx/5xx) in the SDK's own
//    network capture just before the error, matched by site (a widget's script host and its socket host differ);
//  - a "likely no CORS" hint when a cross-origin script finished loading yet reports a zero transfer size.
// It only produces report description text — no new wire field, and the crash frame stays the single fixed
// `at <cross-origin script>` so grouping is unchanged. Everything here is pure reads that never throw.

/** A failure counts as "just before the error" within this window. */
export const FAILURE_WINDOW_MS = 5000;
const MAX_CANDIDATES = 5;
const MAX_HOST_LENGTH = 100;
const MAX_TRACKED_FAILURES = 20;

export interface AttributionEnv {
  performance?: { getEntriesByType(type: string): unknown[] };
  location?: { origin: string; href?: string };
  /** The window's document: its `baseURI` (a `<base href>` may differ from `location`) resolves relative request URLs. */
  document?: { baseURI?: string };
}

export interface RecentFailure {
  host: string;
  ageMs: number;
}

export interface FailureTracker {
  observe(stage: string, event: NetworkEvent): void;
  recent(windowMs: number): RecentFailure[];
  clear(): void;
}

function parse(url: unknown, base?: string): URL | undefined {
  try {
    return new URL(String(url), base);
  } catch {
    return undefined;
  }
}

// Shared hosting suffixes where unrelated tenants share a two-label name (`d1.cloudfront.net` vs `d2.cloudfront.net`).
const SHARED_SUFFIXES = new Set([
  'cloudfront.net',
  'github.io',
  'herokuapp.com',
  'azurewebsites.net',
  'vercel.app',
  'netlify.app',
  'pages.dev',
  'workers.dev',
  'web.app',
  'firebaseapp.com',
]);

// Second-level labels that are public suffix parts under a ccTLD (`co.uk`, `com.au`), NOT any short label: `sap.de` is a site.
const COMPOUND_SECOND_LEVELS = new Set([
  'co',
  'com',
  'org',
  'net',
  'gov',
  'edu',
  'ac',
  'or',
  'ne',
  'go',
]);

/** Registrable-ish site key: last two labels (three under a compound suffix like `co.uk`); an IP stays whole. */
function siteOf(host: string): string {
  if (/^[\d.]+$/.test(host) || host.includes(':')) return host;
  const labels = host.replace(/\.$/, '').split('.');
  const compound =
    (labels[labels.length - 1] ?? '').length === 2 &&
    COMPOUND_SECOND_LEVELS.has(labels[labels.length - 2] ?? '');
  // AWS names tenants at varying depth (`bucket.s3.us-west-2.amazonaws.com`): with the boundary unknown keep the whole host.
  if (labels.slice(-2).join('.') === 'amazonaws.com') return labels.join('.');
  const shared = SHARED_SUFFIXES.has(labels.slice(-2).join('.'));
  return labels.slice(compound || shared ? -3 : -2).join('.');
}

/**
 * Remembers hosts with a recent FAILED request, fed from the network capture's events. Bounded; the newest failure of a
 * host replaces its older one.
 */
export function createFailureTracker(
  now: () => number = () => Date.now(),
  /** The page URL a schemeless request URL (`//host/path`, `/path`) resolves against; the interceptor events carry the raw one. */
  baseUrl: () => string | undefined = () => undefined,
): FailureTracker {
  const failures = new Map<string, number>();
  return {
    observe(stage, event) {
      try {
        const failed =
          stage === 'error' ||
          (stage === 'complete' && typeof event.status === 'number' && event.status >= 400);
        if (!failed) return;
        const host = parse(event.url, baseUrl())?.hostname.toLowerCase();
        if (host === undefined || host === '') return;
        const at = now();
        failures.delete(host);
        failures.set(host, at);
        if (failures.size > MAX_TRACKED_FAILURES) {
          failures.delete(failures.keys().next().value as string);
        }
      } catch {
        // best effort: a failing clock or odd event never reaches the application's request
      }
    },
    recent(windowMs) {
      try {
        const at = now();
        return [...failures]
          .map(([host, when]) => ({ host, ageMs: MathMax(0, at - when) }))
          .filter((f) => f.ageMs <= windowMs)
          .reverse();
      } catch {
        return [];
      }
    },
    clear: () => failures.clear(),
  };
}

interface Candidate {
  host: string;
  failure?: RecentFailure;
  noCors: boolean;
}

interface ResourceEntryLike {
  name?: unknown;
  initiatorType?: unknown;
  transferSize?: unknown;
  encodedBodySize?: unknown;
  decodedBodySize?: unknown;
  responseEnd?: unknown;
  responseStatus?: unknown;
}

/** Cross-origin script host → "looks like it loaded without CORS". */
export function crossOriginScripts(env: AttributionEnv): Map<string, boolean> {
  const hosts = new Map<string, boolean>();
  const origin = env.location?.origin;
  if (typeof origin !== 'string') return hosts;
  const entries = env.performance?.getEntriesByType('resource');
  if (!ArrayIsArray(entries)) return hosts;
  for (const raw of entries) {
    const entry = raw as ResourceEntryLike | null;
    if (entry === null || typeof entry !== 'object' || entry.initiatorType !== 'script') continue;
    const url = parse(entry.name);
    if (url === undefined || (url.protocol !== 'http:' && url.protocol !== 'https:')) continue;
    if (url.origin === origin) continue;
    // Has a finish time and no real status, yet zero transfer size (a failed no-cors load can look the same; hence only "likely"): what a response without Timing-Allow-Origin looks like.
    const noCors =
      entry.transferSize === 0 &&
      // A cache hit of a timing-allowed script also reports zero transfer but keeps its body sizes.
      !(typeof entry.encodedBodySize === 'number' && entry.encodedBodySize > 0) &&
      !(typeof entry.decodedBodySize === 'number' && entry.decodedBodySize > 0) &&
      typeof entry.responseEnd === 'number' &&
      entry.responseEnd > 0 &&
      // `responseStatus` is CORS-gated: a real status (> 0) means CORS is already in place, so the hint would be wrong.
      !(typeof entry.responseStatus === 'number' && entry.responseStatus > 0);
    const host = url.hostname.toLowerCase();
    hosts.set(host, (hosts.get(host) ?? false) || noCors);
  }
  return hosts;
}

export const clip = (host: string): string =>
  host.length > MAX_HOST_LENGTH ? `${host.slice(0, MAX_HOST_LENGTH)}…` : host;

/**
 * The description text for an opaque cross-origin script error, or undefined when nothing useful is known.
 * Never throws.
 */
export function describeOpaqueScriptError(
  env: AttributionEnv,
  failures: { recent(windowMs: number): RecentFailure[] },
): string | undefined {
  try {
    const scripts = crossOriginScripts(env);
    const ownHost = parse(env.location?.origin)?.hostname.toLowerCase();
    // The page's own site (its API, its CDN) fails routinely and says nothing about a third-party script.
    const ownSite = ownHost === undefined ? undefined : siteOf(ownHost);
    const recent = failures.recent(FAILURE_WINDOW_MS).filter((f) => siteOf(f.host) !== ownSite);
    const candidates: Candidate[] = [...scripts].map(([host, noCors]) => ({
      host,
      noCors,
      failure: recent.find((f) => siteOf(f.host) === siteOf(host)),
    }));
    const rank = (c: Candidate): number => (c.failure ? 0 : c.noCors ? 1 : 2);
    candidates.sort((a, b) => rank(a) - rank(b)); // stable: ties keep load order
    const lines: string[] = [];
    if (candidates.length > 0) {
      lines.push(
        'No source information was available for this error (typical of a cross-origin script). Cross-origin script hosts on this page (candidates, not verified):',
      );
      for (const c of candidates.slice(0, MAX_CANDIDATES)) {
        const note = c.failure
          ? ` (network failure to ${clip(c.failure.host)} ${c.failure.ageMs} ms before)`
          : '';
        lines.push(`  ${clip(c.host)}${note}`);
      }
      if (candidates.length > MAX_CANDIDATES) {
        lines.push(`  (+${candidates.length - MAX_CANDIDATES} more)`);
      }
    }
    const unmatched = recent.find(
      (f) =>
        !candidates
          .slice(0, MAX_CANDIDATES)
          .some((c) => c.failure !== undefined && siteOf(c.failure.host) === siteOf(f.host)),
    );
    if (unmatched !== undefined) {
      lines.push(
        `Recent failed network request: ${clip(unmatched.host)} ${unmatched.ageMs} ms before.`,
      );
    }
    const noCors = candidates
      .slice(0, MAX_CANDIDATES)
      .filter((c) => c.noCors)
      .slice(0, 2);
    if (noCors.length > 0) {
      lines.push(
        `Hint: ${noCors.map((c) => clip(c.host)).join(', ')} likely withheld timing details (zero transfer size; probably no CORS / Timing-Allow-Origin). ` +
          'Adding crossorigin="anonymous" to the <script> tag and Access-Control-Allow-Origin on the script server would likely expose the real error.',
      );
    }
    return lines.length === 0 ? undefined : lines.join('\n');
  } catch {
    return undefined;
  }
}
