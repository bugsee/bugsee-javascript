import { type NetworkSource, sanitizeDetectorUrl, sanitizeServerText } from '@bugsee/capture';
import {
  BOOLEAN_OPTION,
  type Clock,
  type CrashJson,
  createRateLimiter,
  createSystemClock,
  type DetectionProvider,
  DetectionProviderBase,
  type EventSubscribable,
  neverThrow,
  type OptionDefinition,
  type RateLimiter,
  type RateLimiterOptions,
} from '@bugsee/core';
import { type NetworkEvent, sanitizeUrl } from '@bugsee/protocol';
import { ObjectCreate, ObjectEntries } from '@bugsee/util';
import type { CspViolationDetail, CspViolationSource } from './csp-violation-source';
import type { NavigationErrorDetail } from './navigation-api-source';
import type { BrowserReportDetail, BrowserReportSource } from './reporting-observer-source';

// DETECTED SIGNALS AS ERROR REPORTS (#572). The browser records several signals as breadcrumbs only: a failed Navigation-API
// navigation, a failed resource load, a CSP violation, a deprecation / intervention report. Each can be switched on to ALSO
// file an `error` report through the normal pipeline (`beforeSend`, bundle, upload).
//
// Shape, as `detectHttpErrors` (Android `DetectAndReportHttpErrors`): one boolean launch option per signal, ALL OFF by default,
// a detection provider that SUBSCRIBES to the signal's existing source (so core learns nothing about any of them and the source
// stays the one place the signal is observed), mechanism `programmatic` (the upload contract has no value for these; a
// new one is a backend change), the signal named by the exception `domain` + a synthetic grouping frame + attributes.
//
// VOLUME. A per-session de-duplication set keyed by the signal's identity (urls templated, so a list of broken images is
// one issue), a per-signal rate limiter as a backstop behind it. The client's `limitDetectedReports` flood control does NOT cover these (it limits only
// the `uncaught` / `unhandledrejection` / `http-error` mechanisms, and a new mechanism is a backend contract change), so these two
// limits are the whole budget (at most 10 per minute and 200 per session, per signal). A report the client DROPPED (a full queue) is held for a
// minute before the same signal is submitted again, and does not spend a limiter slot.
//
// NOT YET: late-caught rejections (#499) are not a source of a NEW failure (the rejection was already filed as a crash when it was
// reported unhandled), and lost graphics contexts (#502) have no source on `main` yet; both are follow-ups on this hook.
//
// PLUGGING IN ANOTHER SIGNAL (lost graphics contexts, #502): build a `SignalReportSpec` (`subscribe` to the source, `describe`
// one detail) and hand it to `createSignalReportProvider`; nothing else changes.

export const DetectSignalOption = {
  NavigationErrors: 'com.bugsee.option.browser.detect-navigation-errors',
  ResourceErrors: 'com.bugsee.option.browser.detect-resource-errors',
  CspViolations: 'com.bugsee.option.browser.detect-csp-violations',
  BrowserReports: 'com.bugsee.option.browser.detect-browser-reports',
} as const;

declare module '@bugsee/protocol' {
  interface BugseeOptionTypes {
    'com.bugsee.option.browser.detect-navigation-errors': boolean;
    'com.bugsee.option.browser.detect-resource-errors': boolean;
    'com.bugsee.option.browser.detect-csp-violations': boolean;
    'com.bugsee.option.browser.detect-browser-reports': boolean;
  }
}

/** Only boolean `true` enables each (they file reports, so an invalid value is OFF and reported, never "on"). */
export const SIGNAL_REPORT_OPTION_DEFINITIONS: readonly OptionDefinition[] = [
  {
    friendly: 'detectNavigationErrors',
    key: DetectSignalOption.NavigationErrors,
    default: false,
    ...BOOLEAN_OPTION,
  },
  {
    friendly: 'detectResourceErrors',
    key: DetectSignalOption.ResourceErrors,
    default: false,
    ...BOOLEAN_OPTION,
  },
  {
    friendly: 'detectCspViolations',
    key: DetectSignalOption.CspViolations,
    default: false,
    ...BOOLEAN_OPTION,
  },
  {
    friendly: 'detectBrowserReports',
    key: DetectSignalOption.BrowserReports,
    default: false,
    ...BOOLEAN_OPTION,
  },
];

/** What a signal becomes: already sanitized, already templated. */
export interface SignalReport {
  /** Identity for the de-duplication: two details with the same key are one issue per session. */
  key: string;
  /** Exception class shown on the report (`NavigationError`, `ResourceError`, ...). */
  name: string;
  /** Exception domain (`<Name>::<kind>`): how the issue is told from the other error reports. */
  domain: string;
  summary: string;
  /** The last part of the one synthetic frame that pins grouping (after `<name>.`). */
  label: string;
  severity: 'low' | 'medium' | 'high';
  attributes?: Record<string, string | number | boolean>;
}

export interface SignalReportSpec<D> {
  name: string;
  controllingOption: string;
  /** Subscribe to the signal's source; returns the unsubscribe. */
  subscribe(listener: (detail: D) => void): () => void;
  /** The report for one detail, or `undefined` when it is not report-worthy (the application-visible filter of the signal). */
  describe(detail: D): SignalReport | undefined;
  /** Monotonic time source for the limiter and the hold; injectable. Default the system clock. */
  clock?: Clock;
  /** Reports per rolling window. Default {@link DEFAULT_SIGNAL_RATE_LIMIT}. */
  rateLimit?: RateLimiterOptions;
  /** Most distinct keys remembered per session. Default 200. */
  maxKeys?: number;
}

/** A backstop behind the de-duplication: a storm of DISTINCT signals must not exhaust the budget for real crashes. */
export const DEFAULT_SIGNAL_RATE_LIMIT: RateLimiterOptions = { limit: 10, windowMs: 60_000 };
const DEFAULT_MAX_KEYS = 200;
/** A signal whose report the client dropped waits this long before it is submitted again. */
const DROPPED_HOLD_MS = 60_000;

class SignalReportProvider<D> extends DetectionProviderBase {
  readonly name: string;
  readonly controllingOption: string;
  readonly #spec: SignalReportSpec<D>;
  readonly #clock: Clock;
  readonly #limiter: RateLimiter;
  readonly #maxKeys: number;
  readonly #reported = new Set<string>();
  readonly #held = new Map<string, number>();
  #off: (() => void) | null = null;

  constructor(spec: SignalReportSpec<D>) {
    super();
    this.name = spec.name;
    this.controllingOption = spec.controllingOption;
    this.#spec = spec;
    this.#maxKeys = spec.maxKeys ?? DEFAULT_MAX_KEYS;
    this.#clock = spec.clock ?? createSystemClock();
    this.#limiter = createRateLimiter(this.#clock, spec.rateLimit ?? DEFAULT_SIGNAL_RATE_LIMIT);
  }

  protected onStart(): void {
    // Contained: this runs inside the source's emit, which is inside the application's own event.
    this.#off = this.#spec.subscribe((detail) => neverThrow(() => this.#onSignal(detail)));
  }

  protected override onStop(): void {
    this.#off?.();
    this.#off = null;
    this.#reported.clear();
    this.#held.clear();
  }

  #onSignal(detail: D): void {
    const signal = this.#spec.describe(detail);
    if (signal === undefined) return;
    const { key } = signal;
    if (this.#reported.has(key) || this.#reported.size >= this.#maxKeys) return;
    const now = this.#clock.monotonicNow();
    const heldUntil = this.#held.get(key);
    if (heldUntil !== undefined && now < heldUntil) return;
    if (!this.#limiter.canAcquire()) return;
    this.#reported.add(key);

    const crash: CrashJson = {
      exception_type: 'error',
      ndkCrash: false,
      handled: true,
      exception: {
        name: signal.name,
        reason: signal.summary,
        domain: signal.domain,
        frames: [{ trace: `${signal.name}.${signal.label}`, user: false }],
      },
    };
    const request = this.createErrorReport({
      mechanism: 'programmatic',
      severity: signal.severity,
      summary: signal.summary,
      description: '',
      crash,
    });
    const attributes = request.report.attributes;
    for (const [name, value] of ObjectEntries(signal.attributes ?? {})) {
      attributes[name] = value;
    }
    if (this.handleReportingRequest(request)) {
      this.#limiter.tryAcquire();
      return;
    }
    // Dropped by the client: forget it and hold it (see the file header).
    this.#reported.delete(key);
    this.#held.delete(key);
    if (this.#held.size >= this.#maxKeys) {
      this.#held.delete(this.#held.keys().next().value as string);
    }
    this.#held.set(key, now + DROPPED_HOLD_MS);
  }
}

export function createSignalReportProvider<D>(spec: SignalReportSpec<D>): DetectionProvider {
  return new SignalReportProvider(spec);
}

/** Options the per-signal factories share (tests inject the clock and limits). */
export type SignalReportOptions = Pick<SignalReportSpec<never>, 'clock' | 'rateLimit' | 'maxKeys'>;

/** An address as a report may carry it: scheme + host + templated path, then the default redaction. */
const reportableUrl = (raw: string): string => sanitizeUrl(sanitizeDetectorUrl(raw));

/** A short free-text value for a summary or an attribute: server-text sanitized, one line, clipped. */
const MAX_TEXT = 200;
const text = (raw: string): string => sanitizeServerText(raw).slice(0, MAX_TEXT);

/** Failed Navigation-API navigation → `NavigationError::<errorName>`. */
export function createNavigationErrorReportProvider(
  source: Pick<EventSubscribable<{ error: NavigationErrorDetail }>, 'on'>,
  options: SignalReportOptions = {},
): DetectionProvider {
  return createSignalReportProvider<NavigationErrorDetail>({
    ...options,
    name: 'navigation-error-report',
    controllingOption: DetectSignalOption.NavigationErrors,
    subscribe: (listener) => source.on('error', listener),
    describe: (detail) => {
      const destination = reportableUrl(detail.destination);
      const message = text(detail.message);
      return {
        key: `${detail.errorName}\u0000${destination}`,
        name: 'NavigationError',
        domain: `NavigationError::${detail.errorName}`,
        summary: `Navigation failed: ${detail.errorName}${message === '' ? '' : `: ${message}`}`,
        label: `${detail.errorName} ${destination}`,
        severity: 'medium',
        attributes: {
          error_name: detail.errorName,
          ...(destination === '' ? {} : { navigation_destination: destination }),
        },
      };
    },
  });
}

/**
 * A network source whose subscribers also get what its activation already replayed. A resource-error source replays the failures
 * from before `launch()` once, to the subscribers present when it activates, and capture providers start before detection
 * providers: without this the report provider would miss every failure of the initial page load.
 */
export function withActivationReplay(
  source: NetworkSource,
  replay: () => readonly NetworkEvent[],
): NetworkSource {
  const wrapped = ObjectCreate(source) as NetworkSource;
  wrapped.onAny = (listener) => {
    const off = source.onAny(listener);
    for (const event of replay()) listener('error', event);
    return off;
  };
  return wrapped;
}

/** Failed resource load (img / script / link / media / font) → `ResourceError::<kind>`. */
export function createResourceErrorReportProvider(
  source: NetworkSource,
  options: SignalReportOptions = {},
): DetectionProvider {
  return createSignalReportProvider<NetworkEvent>({
    ...options,
    name: 'resource-error-report',
    controllingOption: DetectSignalOption.ResourceErrors,
    subscribe: (listener) =>
      source.onAny((stage, event) => {
        if (stage === 'error') listener(event);
      }),
    describe: (event) => {
      const kind = (event.customError ?? '').replace(/ load failed$/, '') || 'resource';
      const url = reportableUrl(event.url ?? '');
      const status = event.status;
      return {
        key: `${kind}\u0000${url}`,
        name: 'ResourceError',
        domain: `ResourceError::${kind}`,
        summary: `${kind} load failed${status === undefined ? '' : ` (HTTP ${status})`}`,
        label: `${kind} ${url}`,
        severity: 'medium',
        attributes: {
          resource_kind: kind,
          ...(url === '' ? {} : { resource_url: url }),
          ...(status === undefined ? {} : { resource_status: status }),
        },
      };
    },
  });
}

/** Resources the browser's CSP blocked (`disposition: enforce` only: a report-only policy blocked nothing) → `CspViolation::<directive>`. */
export function createCspViolationReportProvider(
  source: CspViolationSource,
  options: SignalReportOptions = {},
): DetectionProvider {
  return createSignalReportProvider<CspViolationDetail>({
    ...options,
    name: 'csp-violation-report',
    controllingOption: DetectSignalOption.CspViolations,
    subscribe: (listener) => source.on('violation', listener),
    describe: (detail) => {
      if (detail.disposition !== 'enforce') return undefined;
      const blocked = detail.blockedURI.includes('://')
        ? reportableUrl(detail.blockedURI)
        : detail.blockedURI;
      const file = detail.sourceFile === '' ? '' : reportableUrl(detail.sourceFile);
      return {
        key: `${detail.effectiveDirective}\u0000${detail.disposition}\u0000${blocked}\u0000${file}`,
        name: 'CspViolation',
        domain: `CspViolation::${detail.effectiveDirective}`,
        summary: `Content Security Policy blocked ${detail.effectiveDirective}${blocked === '' ? '' : `: ${blocked}`}`,
        label: `${detail.effectiveDirective} ${blocked}`,
        severity: 'medium',
        attributes: {
          csp_directive: detail.effectiveDirective,
          ...(blocked === '' ? {} : { csp_blocked: blocked }),
          ...(file === '' ? {} : { csp_source_file: file }),
        },
      };
    },
  });
}

/** Deprecation / intervention reports of the Reporting API → `BrowserReport::<type>`. */
export function createBrowserReportErrorProvider(
  source: BrowserReportSource,
  options: SignalReportOptions = {},
): DetectionProvider {
  return createSignalReportProvider<BrowserReportDetail>({
    ...options,
    name: 'browser-report-error',
    controllingOption: DetectSignalOption.BrowserReports,
    subscribe: (listener) => source.on('report', listener),
    describe: (detail) => {
      const message = text(detail.message);
      const file = detail.sourceFile === '' ? '' : reportableUrl(detail.sourceFile);
      return {
        key: `${detail.type}\u0000${detail.id}\u0000${message}\u0000${file}`,
        name: 'BrowserReport',
        domain: `BrowserReport::${detail.type}`,
        summary: `${detail.type === 'deprecation' ? 'Deprecation' : 'Intervention'}: ${message}`,
        label: `${detail.type} ${detail.id === '' ? message : detail.id}`,
        severity: detail.type === 'deprecation' ? 'low' : 'medium',
        attributes: {
          report_type: detail.type,
          ...(detail.id === '' ? {} : { report_id: detail.id }),
          ...(file === '' ? {} : { report_source_file: file }),
        },
      };
    },
  });
}
