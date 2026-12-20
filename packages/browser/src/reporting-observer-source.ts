import {
  type BreadcrumbInput,
  type CaptureProvider,
  CaptureProviderBase,
  type EventSubscribable,
  type Interceptor,
  InterceptorBase,
} from '@bugsee/core';
import { BugseeOption, sanitizeErrorMessage, sanitizeLocationUrl } from '@bugsee/protocol';
import { NumberIsFinite } from '@bugsee/util';
import { type CspViolationDeduper, createCspViolationDeduper } from './csp-violation-source';
import { hostRead } from './host-global';

// Browser REPORTING SOURCE — `ReportingObserver` deprecation / intervention reports → `browser.deprecation` /
// `browser.intervention` breadcrumbs.
//
// These are the browser's own warnings about the page ("this API stops working in Chrome M142", "an alert() was
// blocked"); they explain a bug that appears after a browser update without anyone changing the app. The observer is
// created `buffered: true`, so reports raised before `launch()` are delivered too.
//
// CSP. `csp-violation` reports are deliberately NOT observed: the DOM `securitypolicyviolation` event (the #494
// source) carries strictly more (`disposition`, `statusCode`, `isTrusted`) and fires in every engine that has the
// report (Chromium raises both for one violation, Safari 18.4 too). Taking CSP from ONE source means no double
// breadcrumb and no race between two deliveries of the same violation; a report of that type is dropped even if an
// engine hands it over.
//
// PRIVACY. The report body is read field by field, never copied. Page-address URLs (`sourceFile`) go through
// `sanitizeLocationUrl`, the free-text `message` through `sanitizeErrorMessage` (an intervention message can quote a
// script URL) and is clipped. A report whose file is a browser-extension URL is dropped: the extension id would reveal
// what the user has installed, and it is not the app's.

/** One report, normalized and ALREADY sanitized. */
export interface BrowserReportDetail {
  type: 'deprecation' | 'intervention';
  /** The browser's stable id for the feature (`PrefixedFullscreen`, …), clipped; `''` when absent. */
  id: string;
  message: string;
  /** Sanitized address of the script that triggered it, `''` when unknown. */
  sourceFile: string;
  lineNumber: number;
  columnNumber: number;
  /** ISO date the feature is expected to be removed (deprecations in Chromium); `''` when unknown. */
  anticipatedRemoval: string;
}

/** Event map of a browser-report source. */
export type BrowserReportSource = EventSubscribable<{ report: BrowserReportDetail }>;

/** The slice of the `ReportingObserver` constructor this source uses (injectable; absent → the source self-skips). */
export interface ReportingObserverLike {
  observe(): void;
  disconnect(): void;
}
export type ReportingObserverCtor = new (
  callback: (reports: readonly unknown[]) => void,
  options: { types: string[]; buffered: boolean },
) => ReportingObserverLike;

export interface BrowserReportEnv {
  ReportingObserver?: ReportingObserverCtor;
}

const EXTENSION_URL = /^(?:chrome|moz|safari-web|ms-browser)-extension(?::|$)/i;
const REPORT_TYPES = ['deprecation', 'intervention'] as const;
const MAX_ID = 64;
const MAX_MESSAGE = 500;
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const num = (value: unknown): number => (NumberIsFinite(value) ? (value as number) : 0);

/** A `Date` (Chromium) → ISO string; anything else, or an invalid date, → `''`. */
function isoDate(value: unknown): string {
  try {
    const date = value as { toISOString?: () => string } | null | undefined;
    return typeof date?.toISOString === 'function' ? date.toISOString() : '';
  } catch {
    return ''; // an invalid Date throws RangeError
  }
}

function normalize(report: unknown): BrowserReportDetail | undefined {
  const r = report as { type?: unknown; body?: unknown } | null;
  const type = r?.type;
  if (type !== 'deprecation' && type !== 'intervention') return undefined;
  const body = (r?.body ?? {}) as Record<string, unknown>;
  const rawFile = str(body.sourceFile);
  if (EXTENSION_URL.test(rawFile)) return undefined;
  return {
    type,
    id: str(body.id).slice(0, MAX_ID),
    message: sanitizeErrorMessage(str(body.message)).slice(0, MAX_MESSAGE),
    sourceFile: rawFile === '' ? '' : sanitizeLocationUrl(rawFile),
    lineNumber: num(body.lineNumber),
    columnNumber: num(body.columnNumber),
    anticipatedRemoval: isoDate(body.anticipatedRemoval),
  };
}

class BrowserReportSourceImpl extends InterceptorBase<{ report: BrowserReportDetail }> {
  readonly name = 'browser-reporting-observer';
  readonly #ctor: ReportingObserverCtor | undefined;
  #observer: ReportingObserverLike | null = null;
  /** Only the first observer replays the browser's buffer: a relaunch would otherwise re-deliver old reports as new. */
  #replayBuffered = true;

  constructor(ctor: ReportingObserverCtor | undefined) {
    super();
    this.#ctor = ctor;
  }

  protected onActivate(): void {
    if (this.#ctor === undefined) return;
    try {
      const observer = new this.#ctor(
        (reports) => {
          // Observe-only: a hostile report can never throw into the browser's delivery.
          for (const report of reports) {
            try {
              const detail = normalize(report);
              if (detail !== undefined) this.emit('report', detail);
            } catch {
              // observe-only
            }
          }
        },
        { types: [...REPORT_TYPES], buffered: this.#replayBuffered },
      );
      this.#replayBuffered = false;
      observer.observe();
      this.#observer = observer;
    } catch {
      this.#observer = null; // an engine that rejects the options: self-skip
    }
  }

  protected override onDeactivate(): void {
    try {
      this.#observer?.disconnect();
    } catch {
      // observe-only
    }
    this.#observer = null;
  }
}

export function createBrowserReportSource(
  env: BrowserReportEnv = {},
): Interceptor<{ report: BrowserReportDetail }> {
  const ctor =
    env.ReportingObserver ??
    hostRead(() => (globalThis as { ReportingObserver?: unknown }).ReportingObserver);
  return new BrowserReportSourceImpl(
    typeof ctor === 'function' ? (ctor as ReportingObserverCtor) : undefined,
  );
}

/** Identity of a report for the repeat / volume cap. */
export function browserReportKey(detail: BrowserReportDetail): string {
  return [
    detail.type,
    detail.id,
    detail.message,
    detail.sourceFile,
    detail.lineNumber,
    detail.columnNumber,
  ].join('\u0000');
}

/** The breadcrumb for one report: a `warning` in category `browser.<type>`. */
export function browserReportBreadcrumb(detail: BrowserReportDetail): BreadcrumbInput {
  const where =
    detail.sourceFile === ''
      ? ''
      : ` at ${detail.sourceFile}:${detail.lineNumber}:${detail.columnNumber}`;
  return {
    type: 'system',
    category: `browser.${detail.type}`,
    level: 'warning',
    message: `${detail.type === 'deprecation' ? 'Deprecation' : 'Intervention'}: ${detail.message}${where}`,
    data: {
      id: detail.id,
      message: detail.message,
      sourceFile: detail.sourceFile,
      lineNumber: detail.lineNumber,
      columnNumber: detail.columnNumber,
      ...(detail.anticipatedRemoval === ''
        ? {}
        : { anticipatedRemoval: detail.anticipatedRemoval }),
    },
  };
}

/** Pumps a report source into `client.addBreadcrumb`; gated by `captureBreadcrumbs`. */
class BrowserReportProvider extends CaptureProviderBase {
  readonly name = 'browser-reports';
  readonly controllingOption = BugseeOption.CaptureBreadcrumbs;
  readonly #source: BrowserReportSource;
  readonly #sink: (breadcrumb: BreadcrumbInput) => void;
  readonly #deduper: CspViolationDeduper;
  #off: (() => void) | null = null;

  constructor(
    source: BrowserReportSource,
    sink: (breadcrumb: BreadcrumbInput) => void,
    deduper: CspViolationDeduper,
  ) {
    super();
    this.#source = source;
    this.#sink = sink;
    this.#deduper = deduper;
  }

  protected onStart(): void {
    this.#off = this.#source.on('report', (detail) => {
      if (!this.#deduper.seen(browserReportKey(detail))) {
        this.#sink(browserReportBreadcrumb(detail));
      }
    });
  }

  protected override onStop(): void {
    this.#off?.();
    this.#off = null;
  }
}

/** A deprecation fires on every call of the API: a repeat within a minute is dropped (+ the deduper's 20-per-10 s cap). */
const REPEAT_WINDOW_MS = 60_000;

export function createBrowserReportProvider(
  source: BrowserReportSource,
  sink: (breadcrumb: BreadcrumbInput) => void,
  deduper: CspViolationDeduper = createCspViolationDeduper(REPEAT_WINDOW_MS),
): CaptureProvider {
  return new BrowserReportProvider(source, sink, deduper);
}
