import { FRAMEWORK_REPORT_MECHANISMS } from '@bugsee/protocol';
import { ArrayIsArray } from '@bugsee/util';
import { isEngineFile, isExtensionFile, isOwnExtensionFile } from './crash';
import { type IgnoreErrorRule, MAX_MATCH_LENGTH } from './report-ignore';
import type { ReportingRequest } from './reporting';
import { sharedRegistry } from './shared-registry';

// URL-based report filters, the sibling of the message-based `ignoreErrors` (report-ignore.ts). Two rules share one judgment, "does
// EVERY script frame of this DETECTED report come from a source the application does not own?":
//   - built in (`ignoreExtensionErrors`, default on): the source is a browser extension (`chrome-extension://…`);
//   - the application's own (`ignoreScriptUrls`): a string (substring) or RegExp matched against the frame's script URL.
// ALL frames, never the top one: an application error that merely passes THROUGH a widget's or an extension's frame (its callback, a
// patched `fetch`) is still the application's to fix, and only a stack with nothing of the application's in it is noise. Frames with no
// script (the engine's `[native code]` / a lineless `<anonymous>`) say nothing either way and are skipped; a frame with a file that does
// not match keeps the report, and so does a report with no judgeable frame at all (fail open: it is sent).

/** Mechanisms of a DETECTED error that carry a script stack (`http-error` carries none, an application's `logException` is its own data). */
const DETECTED_STACK_MECHANISMS: readonly unknown[] = [
  'uncaught',
  'unhandledrejection',
  ...FRAMEWORK_REPORT_MECHANISMS,
];

const URL_FILTERED = sharedRegistry('urlFiltered', () => new WeakSet<object>());
/**
 * Mark a request as already judged by the URL filters of the client that built it: a client that FORWARDS its reports (an Electron
 * renderer to main) applied its own `ignoreScriptUrls` / `ignoreExtensionErrors`, and the receiver's defaults must not decide again.
 * Returns the request.
 */
export function markUrlFiltered<T extends ReportingRequest>(request: T): T {
  URL_FILTERED.add(request);
  return request;
}
/** Did the URL filters already judge this request (see {@link markUrlFiltered})? */
export const isUrlFiltered = (request: ReportingRequest): boolean => URL_FILTERED.has(request);

const URL_EXEMPT = sharedRegistry('urlExempt', () => new WeakSet<object>());
/**
 * Exempt a request from BOTH URL filters: a crash built from the report the application logged itself (`catch (e) { logException(e);
 * throw e }`) stands for an incident an explicit call already reported, and an explicit call is never URL-filtered. Returns the request.
 */
export function exemptFromUrlFilters<T extends ReportingRequest>(request: T): T {
  URL_EXEMPT.add(request);
  return request;
}
/** Is this request exempt from the URL filters (see {@link exemptFromUrlFilters})? */
export const isUrlExempt = (request: ReportingRequest): boolean => URL_EXEMPT.has(request);

/** Is this report an automatically captured error with a script stack? An application's own `logException` never is. */
export function isDetectedScriptReport(request: ReportingRequest): boolean {
  return (
    (request.report.type === 'crash' || request.report.type === 'error') &&
    DETECTED_STACK_MECHANISMS.includes(request.source.mechanism)
  );
}

/** V8's async promise-combinator pseudo-frame (`at async Promise.all (index 0)`): no script behind it. */
const COMBINATOR_LOCATION = /^index \d+$/;

/** The most frames judged: a longer list (a handler can leave a million) is not judged, so the report is sent. */
const MAX_JUDGED_FRAMES = 1024;

/** How many links of the `cause` chain are judged with the exception itself. */
const MAX_JUDGED_CAUSES = 10;

/** One link's script URLs, appended to `urls`; `false`: the link cannot be judged (not a list, too long). */
function collectUrls(frames: unknown, urls: string[]): boolean {
  if (frames == null) return true; // a link with no frames says nothing
  if (!ArrayIsArray(frames) || frames.length > MAX_JUDGED_FRAMES) return false;
  for (const frame of frames as {
    user?: unknown;
    data?: { source?: unknown; line?: unknown } | null;
  }[]) {
    const source = frame?.data?.source;
    if (typeof source !== 'string') continue;
    // The SDK's own frames (its rejection-origin hook's `instrumented` / `Object.construct`, in the application's bundle) and the
    // runtime's are `user: false` and say nothing about whose error this is. A FOREIGN extension's frames are `user: false` too: they count (the own extension's SDK frames are the SDK's, skipped).
    if (frame.user === false && !(isExtensionFile(source) && !isOwnExtensionFile(source))) continue;
    if (
      isEngineFile(source, frame.data?.line as number | undefined) ||
      COMBINATOR_LOCATION.test(source)
    )
      continue;
    urls.push(source);
  }
  return true;
}

/**
 * The script URLs the exception's frames AND those of its `cause` chain run in (engine-native frames left out): a widget that wraps an
 * application error (`new Error('widget failed', { cause: appError })`) has only its own frames on the outer stack, and the application's
 * are on the cause. `undefined`: nothing judgeable, a chain that cannot be judged, or a report that cannot be read (a revoked Proxy, a
 * throwing getter): the filter fails open and says nothing, the report path tells what it cannot read.
 */
function scriptUrls(request: ReportingRequest): string[] | undefined {
  try {
    const crash = request.report.crash;
    let link = crash != null ? (crash as { exception?: unknown }).exception : undefined;
    const urls: string[] = [];
    for (let depth = 0; link != null && depth <= MAX_JUDGED_CAUSES; depth++) {
      const { frames, cause } = link as { frames?: unknown; cause?: unknown };
      if (!collectUrls(frames, urls)) return undefined;
      link = cause;
    }
    if (link != null) return undefined; // a chain longer than the bound: not judged
    return urls.length === 0 ? undefined : urls;
  } catch {
    return undefined;
  }
}

/** Does every script frame of the report satisfy `matches`? False for a report with none to judge. */
export function allScriptFramesMatch(
  request: ReportingRequest,
  matches: (url: string) => boolean,
): boolean {
  const urls = scriptUrls(request);
  return urls?.every(matches) === true;
}

/** The built-in rule: every script frame is a browser extension's. */
export const isExtensionOnlyReport = (request: ReportingRequest): boolean =>
  allScriptFramesMatch(request, (url) => isExtensionFile(url) && !isOwnExtensionFile(url));

const compileUrlRule = (rule: IgnoreErrorRule): ((url: string) => boolean) | undefined => {
  if (typeof rule === 'string') return (url) => url.includes(rule);
  try {
    const pattern = new RegExp(rule.source, rule.flags);
    return (url) => {
      if (url.length > MAX_MATCH_LENGTH) return false;
      pattern.lastIndex = 0; // g/y keep state between calls
      return pattern.test(url);
    };
  } catch {
    return undefined;
  }
};

/** The predicate of the `ignoreScriptUrls` rules (already validated by `normalizeIgnoreErrors`): true when every script frame matches a rule. */
export function createScriptUrlIgnorer(
  rules: readonly IgnoreErrorRule[],
): (request: ReportingRequest) => boolean {
  const matchers = rules.flatMap((rule) => compileUrlRule(rule) ?? []);
  if (matchers.length === 0) return () => false;
  return (request) =>
    isDetectedScriptReport(request) &&
    allScriptFramesMatch(request, (url) => matchers.some((matches) => matches(url)));
}
