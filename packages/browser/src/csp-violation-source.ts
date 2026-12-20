import {
  type BreadcrumbInput,
  type CaptureProvider,
  CaptureProviderBase,
  type EventSubscribable,
  type Interceptor,
  InterceptorBase,
} from '@bugsee/core';
import { BugseeOption, sanitizeLocationUrl } from '@bugsee/protocol';
import { NumberIsFinite } from '@bugsee/util';
import { hostGlobal } from './host-global';

// Browser CSP-VIOLATION SOURCE — `securitypolicyviolation` → a `csp.violation` breadcrumb.
//
// When the page's Content Security Policy blocks a script, an image, a fetch or an inline handler the feature
// silently breaks; this records that something was blocked. Trusted Types violations arrive through the same event
// (`effectiveDirective: require-trusted-types-for`), so they need no separate path.
//
// PRIVACY. The event's `sample` (the first 40 characters of the blocked inline script / the injected value) can hold
// user data and is NEVER read, so it can not reach a breadcrumb, a filter or a bundle. Every URL (`blockedURI`,
// `sourceFile`) goes through `sanitizeLocationUrl`; the non-URL keywords the browser uses (`inline`, `eval`, `data`, …) pass
// through it unchanged. `documentURI` is not recorded (the page address is already on the `url` trace).
//
// DEDUPE SEAM (for a later ReportingObserver `csp-violation` source). Chromium raises BOTH the DOM event and a Reporting
// API report for one violation. A source normalizes its violation to a {@link CspViolationDetail} and gets one
// {@link cspViolationKey} from it: the same violation yields the same key whichever API reported it, and the provider's
// {@link CspViolationDeduper} drops a key it has already seen within its window. Another source plugs in by emitting
// the same detail shape (and sharing the deduper); nothing here is specific to the DOM event but the listener.

/** One violation, normalized and ALREADY sanitized (no `sample` field exists, by design). */
export interface CspViolationDetail {
  effectiveDirective: string;
  /** Sanitized blocked URL, or the browser's keyword (`inline`, `eval`, `data`, …). `''` when unknown. */
  blockedURI: string;
  /** `enforce` (blocked) or `report` (report-only policy: nothing was blocked). */
  disposition: string;
  /** Sanitized address of the script that violated the policy, `''` when unknown. */
  sourceFile: string;
  lineNumber: number;
  columnNumber: number;
  /** HTTP status of the document the policy came with; `0` when unknown. */
  statusCode: number;
}

/** Event map of a CSP-violation source. */
export type CspViolationSource = EventSubscribable<{ violation: CspViolationDetail }>;

/**
 * The identity of a violation, equal for the DOM event and for a Reporting API report of the same violation (their
 * field names differ — `blockedURI`/`blockedURL` — but the normalized detail does not). Built from sanitized values
 * only, so it carries nothing the breadcrumb does not.
 */
export function cspViolationKey(detail: CspViolationDetail): string {
  return [
    detail.effectiveDirective,
    detail.blockedURI,
    detail.disposition,
    detail.sourceFile,
    detail.lineNumber,
    detail.columnNumber,
  ].join('\u0000');
}

/** Remembers recent violation keys; `seen()` is true when the key was already reported within the window. */
export interface CspViolationDeduper {
  seen(key: string): boolean;
}

/** Keys remembered at once; the oldest goes first, so a hostile page can not grow the map without bound. */
const MAX_KEYS = 100;

/**
 * Milliseconds on a MONOTONIC clock: a wall-clock step backwards would otherwise make every repeat look recent and keep
 * the rate window shut. Falls back to `Date.now` where `performance` is absent.
 */
const monotonicNow = (): number => {
  const perf = (globalThis as { performance?: { now?: () => number } }).performance;
  return typeof perf?.now === 'function' ? perf.now() : Date.now();
};

/** At most this many violations are reported per {@link RATE_WINDOW_MS}, however many distinct keys arrive. */
const MAX_PER_RATE_WINDOW = 20;
const RATE_WINDOW_MS = 10_000;

/**
 * A deduper over a monotonic clock: a key repeats only after `windowMs` (default 1 s) since it was last reported, and no more
 * than 20 violations pass per 10 s overall (a blocked script that retries with a cache-busting URL makes a new key each
 * time and must not flood the shared breadcrumb buffer). A rate-limited violation counts as seen.
 */
export function createCspViolationDeduper(
  windowMs = 1000,
  now: () => number = monotonicNow,
): CspViolationDeduper {
  const last = new Map<string, number>();
  let rateStart = 0;
  let rateCount = 0;
  return {
    seen(key) {
      const t = now();
      const prev = last.get(key);
      const within = prev !== undefined && t - prev < windowMs;
      let dup = within;
      if (!within) {
        if (rateCount === 0 || t - rateStart >= RATE_WINDOW_MS) {
          rateStart = t;
          rateCount = 0;
        }
        rateCount += 1;
        dup = rateCount > MAX_PER_RATE_WINDOW;
      }
      last.delete(key); // re-insert so insertion order is recency order
      last.set(key, within ? (prev as number) : t);
      if (last.size > MAX_KEYS) {
        last.delete(last.keys().next().value as string);
      }
      return dup;
    },
  };
}

/** The add/remove-listener surface (a document). */
interface CspEventTarget {
  addEventListener(type: string, listener: (event: Event) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: Event) => void, capture?: boolean): void;
}

/** Injected configuration (defaults to the real `document`; absent → the source self-skips). */
export interface CspViolationEnv {
  target?: CspEventTarget;
}

/** Extension schemes (Chrome / Firefox / Safari; Chromium and Firefox report a bare `chrome-extension` for the blocked URL): the extension id would also reveal what the user has installed. */
const EXTENSION_URL = /^(?:chrome|moz|safari-web|ms-browser)-extension(?::|$)/i;
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
/** A page script can dispatch its own (untrusted) event: a directive name is short, so clip anything longer. */
const MAX_DIRECTIVE = 64;
const directive = (value: unknown): string => str(value).slice(0, MAX_DIRECTIVE);
/** Only the two dispositions the spec defines; anything else is unknown. */
const disposition = (value: unknown): string =>
  value === 'enforce' || value === 'report' ? value : '';
const num = (value: unknown): number => (NumberIsFinite(value) ? (value as number) : 0);
const url = (value: unknown): string =>
  typeof value === 'string' && value !== '' ? sanitizeLocationUrl(value) : '';

class CspViolationSourceImpl extends InterceptorBase<{ violation: CspViolationDetail }> {
  readonly name = 'browser-csp-violations';
  readonly #target: CspEventTarget | undefined;

  // Observe-only: reading a hostile event can never throw into the app's dispatch.
  readonly #onViolation = (event: Event): void => {
    try {
      // `sample` is deliberately never read.
      const e = event as unknown as Record<string, unknown>;
      // A page script can dispatch its own event; only the browser's own are violations.
      if (e.isTrusted === false) return;
      const blocked = url(e.blockedURI);
      const file = url(e.sourceFile);
      // A browser extension's own violation (its injected script blocked by the page's policy) is not the app's.
      if (EXTENSION_URL.test(blocked) || EXTENSION_URL.test(file)) return;
      this.emit('violation', {
        effectiveDirective: directive(e.effectiveDirective),
        blockedURI: blocked,
        disposition: disposition(e.disposition),
        sourceFile: file,
        lineNumber: num(e.lineNumber),
        columnNumber: num(e.columnNumber),
        statusCode: num(e.statusCode),
      });
    } catch {
      // observe-only
    }
  };

  constructor(target: CspEventTarget | undefined) {
    super();
    this.#target = target;
  }

  protected onActivate(): void {
    this.#target?.addEventListener('securitypolicyviolation', this.#onViolation, true);
  }

  protected override onDeactivate(): void {
    this.#target?.removeEventListener('securitypolicyviolation', this.#onViolation, true);
  }
}

export function createCspViolationSource(
  env: CspViolationEnv = {},
): Interceptor<{ violation: CspViolationDetail }> {
  return new CspViolationSourceImpl(env.target ?? hostGlobal<CspEventTarget>('document'));
}

/** The breadcrumb for one violation: `error` when the policy blocked it, `warning` for a report-only policy. */
export function cspViolationBreadcrumb(detail: CspViolationDetail): BreadcrumbInput {
  const verb = detail.disposition === 'report' ? 'reported' : 'blocked'; // report-only: nothing was blocked
  const where =
    detail.sourceFile === ''
      ? ''
      : ` at ${detail.sourceFile}:${detail.lineNumber}:${detail.columnNumber}`;
  return {
    type: 'error',
    category: 'csp.violation',
    level: detail.disposition === 'report' ? 'warning' : 'error',
    message: `CSP ${detail.effectiveDirective} ${verb} ${detail.blockedURI === '' ? 'a resource' : detail.blockedURI}${where}`,
    data: {
      effectiveDirective: detail.effectiveDirective,
      blockedURI: detail.blockedURI,
      disposition: detail.disposition,
      sourceFile: detail.sourceFile,
      lineNumber: detail.lineNumber,
      columnNumber: detail.columnNumber,
      statusCode: detail.statusCode,
    },
  };
}

/**
 * Pumps a CSP-violation source into `client.addBreadcrumb`, dropping repeats through the deduper. Gated by
 * `captureBreadcrumbs` (the client sink applies the same switch to every breadcrumb).
 */
class CspViolationProvider extends CaptureProviderBase {
  readonly name = 'csp-violations';
  readonly controllingOption = BugseeOption.CaptureBreadcrumbs;
  readonly #source: CspViolationSource;
  readonly #sink: (breadcrumb: BreadcrumbInput) => void;
  readonly #deduper: CspViolationDeduper;
  #off: (() => void) | null = null;

  constructor(
    source: CspViolationSource,
    sink: (breadcrumb: BreadcrumbInput) => void,
    deduper: CspViolationDeduper,
  ) {
    super();
    this.#source = source;
    this.#sink = sink;
    this.#deduper = deduper;
  }

  protected onStart(): void {
    this.#off = this.#source.on('violation', (detail) => {
      if (!this.#deduper.seen(cspViolationKey(detail))) {
        this.#sink(cspViolationBreadcrumb(detail));
      }
    });
  }

  protected override onStop(): void {
    this.#off?.();
    this.#off = null;
  }
}

export function createCspViolationProvider(
  source: CspViolationSource,
  sink: (breadcrumb: BreadcrumbInput) => void,
  deduper: CspViolationDeduper = createCspViolationDeduper(),
): CaptureProvider {
  return new CspViolationProvider(source, sink, deduper);
}
