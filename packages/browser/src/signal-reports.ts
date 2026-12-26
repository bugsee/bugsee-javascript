import {
  type NetworkSource,
  type SystemEvent,
  sanitizeDetectorUrl,
  sanitizeServerText,
} from '@bugsee/capture';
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
import { EventName, type NetworkEvent, sanitizeUrl } from '@bugsee/protocol';
import { ObjectCreate, ObjectEntries } from '@bugsee/util';
import type { CspViolationDetail, CspViolationSource } from './csp-violation-source';
import type { NavigationErrorDetail } from './navigation-api-source';
import type { BrowserReportDetail, BrowserReportSource } from './reporting-observer-source';

// DETECTED SIGNALS AS ERROR REPORTS (#572). The browser records several signals as breadcrumbs only: a failed Navigation-API
// navigation, a failed resource load, a CSP violation, a deprecation / intervention report, a lost graphics context. Each can be switched on to ALSO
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
// limits are the whole budget (at most 10 per minute and 200 per session, per signal). The client's answer is never read.
//
// Lost graphics contexts (#582) plug in the same way. Reporting API `crash` reports are NOT observable client-side (#582): the
// WICG Crash Reporting spec §3 says "Crash reports are not observable to JavaScript" and §3.1 delivers them only to a
// `crash-reporting` / `default` endpoint (https://wicg.github.io/crash-reporting/#crash-report). Late-caught rejections (#499) are intentionally out of scope: the rejection was
// already filed as an error report when it was reported unhandled, so a late catch is not a NEW failure.
//
// PLUGGING IN ANOTHER SIGNAL: build a `SignalReportSpec` (`subscribe` to the source, `describe`
// one detail) and hand it to `createSignalReportProvider`; nothing else changes.

export const DetectSignalOption = {
  NavigationErrors: 'com.bugsee.option.browser.detect-navigation-errors',
  ResourceErrors: 'com.bugsee.option.browser.detect-resource-errors',
  CspViolations: 'com.bugsee.option.browser.detect-csp-violations',
  BrowserReports: 'com.bugsee.option.browser.detect-browser-reports',
  GraphicsContextLoss: 'com.bugsee.option.browser.detect-graphics-context-loss',
} as const;

declare module '@bugsee/protocol' {
  interface BugseeOptionTypes {
    'com.bugsee.option.browser.detect-navigation-errors': boolean;
    'com.bugsee.option.browser.detect-resource-errors': boolean;
    'com.bugsee.option.browser.detect-csp-violations': boolean;
    'com.bugsee.option.browser.detect-browser-reports': boolean;
    'com.bugsee.option.browser.detect-graphics-context-loss': boolean;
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
  {
    friendly: 'detectGraphicsContextLoss',
    key: DetectSignalOption.GraphicsContextLoss,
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
  /** Monotonic time source for the limiter; injectable. Default the system clock. */
  clock?: Clock;
  /** Reports per rolling window. Default {@link DEFAULT_SIGNAL_RATE_LIMIT}. */
  rateLimit?: RateLimiterOptions;
  /** Most distinct keys remembered per session. Default 200. */
  maxKeys?: number;
}

/** A backstop behind the de-duplication: a storm of DISTINCT signals must not exhaust the budget for real crashes. */
export const DEFAULT_SIGNAL_RATE_LIMIT: RateLimiterOptions = { limit: 10, windowMs: 60_000 };
const DEFAULT_MAX_KEYS = 200;

class SignalReportProvider<D> extends DetectionProviderBase {
  readonly name: string;
  readonly controllingOption: string;
  readonly #spec: SignalReportSpec<D>;
  readonly #limiter: RateLimiter;
  readonly #maxKeys: number;
  readonly #reported = new Set<string>();
  #off: (() => void) | null = null;

  constructor(spec: SignalReportSpec<D>) {
    super();
    this.name = spec.name;
    this.controllingOption = spec.controllingOption;
    this.#spec = spec;
    this.#maxKeys = spec.maxKeys ?? DEFAULT_MAX_KEYS;
    this.#limiter = createRateLimiter(
      spec.clock ?? createSystemClock(),
      spec.rateLimit ?? DEFAULT_SIGNAL_RATE_LIMIT,
    );
  }

  protected onStart(): void {
    // Contained: this runs inside the source's emit, which is inside the application's own event.
    this.#off = this.#spec.subscribe((detail) => neverThrow(() => this.#onSignal(detail)));
  }

  protected override onStop(): void {
    this.#off?.();
    this.#off = null;
    this.#reported.clear();
  }

  #onSignal(detail: D): void {
    const signal = this.#spec.describe(detail);
    if (signal === undefined) return;
    const { key } = signal;
    if (this.#reported.has(key) || this.#reported.size >= this.#maxKeys) return;
    if (!this.#limiter.tryAcquire()) return;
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
    // The client's answer is not read: it never flood-controls these (see the file header), so there is nothing to retry.
    this.handleReportingRequest(request);
  }
}

export function createSignalReportProvider<D>(spec: SignalReportSpec<D>): DetectionProvider {
  return new SignalReportProvider(spec);
}

/** Options the per-signal factories share (tests inject the clock and limits). */
export type SignalReportOptions = Pick<SignalReportSpec<never>, 'clock' | 'rateLimit' | 'maxKeys'>;

/** An address as a report may carry it: scheme + host + templated path, then the default redaction. */
const reportableUrl = (raw: string): string => sanitizeUrl(sanitizeDetectorUrl(raw));

/** A short free-text value for a summary or an attribute: server-text sanitized, clipped (never inside a surrogate pair). */
const MAX_TEXT = 200;
const text = (raw: string): string => {
  const clipped = sanitizeServerText(raw).slice(0, MAX_TEXT);
  // A cut between the halves of a surrogate pair leaves half a character: drop the orphaned high surrogate.
  return /[\uD800-\uDBFF]$/.test(clipped) ? clipped.slice(0, -1) : clipped;
};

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
 * When the report provider is itself the subscriber that activates the source, it sees them twice (live, then replayed); the provider's
 * key de-duplication absorbs the copy.
 */
export function withActivationReplay(
  source: NetworkSource,
  replay: () => readonly NetworkEvent[],
  /** Replay each failure as the `before` + `error` pair a capture provider writes, instead of an `error` alone. */
  ownStage = false,
): NetworkSource {
  const wrapped = ObjectCreate(source) as NetworkSource;
  wrapped.onAny = (listener) => {
    const off = source.onAny(listener);
    for (const event of replay()) {
      if (ownStage) {
        // the source replays only the `error` row of each failure; its `before` is the same request without the failure fields
        const { status: _s, customError: _c, custom: _u, ...rest } = event;
        listener('before', { ...rest, type: 'before' });
      }
      listener('error', event);
    }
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
      // A keyword (`inline`, `eval`, `data`, ...) passes through the URL sanitizers unchanged.
      const blocked = reportableUrl(detail.blockedURI);
      const file = detail.sourceFile === '' ? '' : reportableUrl(detail.sourceFile);
      return {
        key: `${detail.effectiveDirective}\u0000${blocked}\u0000${file}`,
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

/**
 * A lost WebGL / 2D canvas context → `GraphicsContextLoss::<api>`. FILED AT ONCE on the loss, not after a window without a restore.
 * WebGL: the browser fires `webglcontextrestored` only when the page cancelled the loss event, so for a page that did not, the loss
 * is permanent and no restore ever comes (a window would only delay the report). 2D: the browser restores by default, so a 2D loss
 * often heals by itself; it is still a real GPU incident, so it is filed too, at `low` severity (WebGL: `medium`). An immediate
 * report also needs no timer, which a page unload would lose. The restore events are ignored here.
 */
export function createGraphicsContextLossReportProvider(
  source: Pick<EventSubscribable<{ event: SystemEvent }>, 'on'>,
  options: SignalReportOptions = {},
): DetectionProvider {
  return createSignalReportProvider<SystemEvent>({
    ...options,
    name: 'graphics-context-loss-report',
    controllingOption: DetectSignalOption.GraphicsContextLoss,
    subscribe: (listener) => source.on('event', listener),
    describe: (event) => {
      if (event.name !== EventName.GRAPHICS_CONTEXT_LOST) return undefined;
      const params = event.params as { api?: unknown; target?: unknown; statusMessage?: unknown };
      const api = typeof params.api === 'string' ? params.api : 'unknown';
      const target = typeof params.target === 'string' ? text(params.target) : '';
      const status = typeof params.statusMessage === 'string' ? text(params.statusMessage) : '';
      return {
        key: `${api}\u0000${target}`,
        name: 'GraphicsContextLoss',
        domain: `GraphicsContextLoss::${api}`,
        summary: `Graphics context lost: ${api}${target === '' ? '' : ` on ${target}`}${status === '' ? '' : ` (${status})`}`,
        label: `${api}${target === '' ? '' : ` ${target}`}`,
        severity: api === 'webgl' ? 'medium' : 'low',
        attributes: {
          graphics_api: api,
          ...(target === '' ? {} : { graphics_target: target }),
          ...(status === '' ? {} : { graphics_status: status }),
        },
      };
    },
  });
}
