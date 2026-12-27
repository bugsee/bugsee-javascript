import { BugseeOption } from '@bugsee/protocol';
import {
  ArrayIsArray,
  NumberIsFinite,
  ObjectCreate,
  ObjectHasOwn,
  reportGuarded,
} from '@bugsee/util';
import type { OptionGate } from './capture-coordinator';
import type { OptionsContainer } from './contracts';
import { parseLogLevelName } from './log-level';
import { normalizeIgnoreErrors } from './report-ignore';
import { parseSeverityName } from './reporting';

// Default OptionsContainer over a plain values map (Android OptionsContainer parity): the launch
// options bag passed to a component's start(options) so it (re)configures behavior per launch.
// Presence is decided by OWN keys (Object.hasOwn) so a key explicitly set to `undefined` is honored
// and inherited prototype members (toString, …) are never mistaken for options.
export function createOptionsContainer(values: Record<string, unknown> = {}): OptionsContainer {
  return {
    get<T>(key: string, fallback: T): T {
      return ObjectHasOwn(values, key) ? (values[key] as T) : fallback;
    },
    has(key: string): boolean {
      return ObjectHasOwn(values, key);
    },
  };
}

// Friendly-name → canonical-identifier option scheme (Android com.bugsee.option.* parity). Users pass idiomatic friendly names at launch; each maps to a canonical dotted identifier
// (the cross-SDK + wire identity). resolveLaunchOptions turns the friendly bag into the canonical
// form once: the OptionsContainer providers read (keyed by identifier), the gate the coordinators
// query, and the canonical record platforms serialize into environment.sdk.options (via optionsToWire).

/** One launch option: its public friendly name, canonical dotted identifier, and default value. */
export interface OptionDefinition {
  /** Public, friendly launch-option name (e.g. 'captureNetwork'). */
  readonly friendly: string;
  /** Canonical dotted identifier — the cross-SDK / wire identity (com.bugsee.option.*). */
  readonly key: string;
  /** Value applied when the user omits the friendly name. */
  readonly default: unknown;
  /**
   * Validates/normalizes a SUPPLIED value (never called for `undefined`). Returns the value in effect, or
   * `undefined` when invalid (the default then applies and `onError` is told, naming `expected`).
   */
  readonly normalize?: (value: unknown) => unknown;
  /** What `normalize` accepts, for the error message (e.g. `a boolean`). */
  readonly expected?: string;
  /**
   * The value in effect when the SUPPLIED value is invalid, if that must differ from {@link default}. Absent:
   * an invalid value falls back to the default. Present (even `false`): used instead - the FAIL-CLOSED
   * rule for an option that captures data and is on by default, where a malformed value (`0`, `null`,
   * `''`, `'false'`) must mean "off", never "the default, on".
   */
  readonly invalid?: unknown;
}

const normalizeBoolean = (value: unknown): unknown =>
  typeof value === 'boolean' ? value : undefined;
const normalizeLogLevel = (value: unknown): unknown => parseLogLevelName(value);
const normalizeSeverity = (value: unknown): unknown => parseSeverityName(value);

const normalizeFlushDelay = (value: unknown): unknown =>
  typeof value === 'number' && NumberIsFinite(value) && value >= 0 ? value : undefined;

/**
 * A boolean option. An invalid value (anything but `true`/`false`) falls back to the DEFAULT and is
 * reported. Right for options that are OFF by default (only boolean `true` turns them on) and for ones
 * whose default is the safe side (the default sanitizer, crash detection).
 */
export const BOOLEAN_OPTION = { normalize: normalizeBoolean, expected: 'a boolean' } as const;
/**
 * A boolean option that CAPTURES data and is ON by default: an invalid value turns it OFF (and is
 * reported) rather than silently leaving it on. Privacy fails closed.
 */
export const FAIL_CLOSED_BOOLEAN_OPTION = {
  normalize: normalizeBoolean,
  expected: 'a boolean',
  invalid: false,
} as const;
/**
 * A boolean option that PROTECTS (it hides or blocks data) where ON is the safe side, e.g. `startInBlackout`,
 * performance `sanitizeSpans`: an invalid value (`'true'`, `1`, `null`, `0`, ...) turns
 * it ON and is reported, never silently OFF. Only boolean `false` switches it off.
 */
export const FAIL_ON_BOOLEAN_OPTION = {
  normalize: normalizeBoolean,
  expected: 'a boolean',
  invalid: true,
} as const;

/** A plain option bag (`{...}`): an object that is neither `null` nor an array. */
const isOptionBag = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && !ArrayIsArray(value);
// An option bag is reduced to `true` (it is the host's way to say "on, configured"): the resolved record stays
// serialisable (it goes to the wire as sdk.options) and the launch code reads the bag itself from the host's options.
const normalizeBooleanOrBag = (value: unknown): unknown =>
  typeof value === 'boolean' ? value : isOptionBag(value) ? true : undefined;

/**
 * `boolean | {…option bag}` that collects MORE data and is off by default (`captureLocalVariables`,
 * `captureSourceContext`): only `true` or a bag turns it on; anything else (`0`, `null`, `''`, `'false'`) is OFF
 * and reported. The bag itself is NOT stored in the resolved record (it is recorded as `true`).
 */
export const FAIL_CLOSED_BOOLEAN_OR_BAG_OPTION = {
  normalize: normalizeBooleanOrBag,
  expected: 'a boolean or an options object',
  invalid: false,
} as const;

/**
 * `boolean | {…option bag}` whose default is the SAFE side: an invalid value keeps the default and is reported;
 * it must never throw (`replay: null`).
 */
export const BOOLEAN_OR_BAG_OPTION = {
  normalize: normalizeBooleanOrBag,
  expected: 'a boolean or an options object',
} as const;

/**
 * The value of a {@link FAIL_ON_BOOLEAN_OPTION} read outside `resolveLaunchOptions` (the Electron renderer reads
 * the app's raw options): `undefined` is `fallback`, boolean `false` is off, EVERYTHING else is on.
 */
export function resolveFailOnBoolean(value: unknown, fallback: boolean): boolean {
  return value === undefined ? fallback : value !== false;
}

/**
 * The value of a {@link FAIL_CLOSED_BOOLEAN_OPTION} read outside `resolveLaunchOptions` (framework adapters whose
 * options are read by the adapter itself): `undefined` is `fallback`, a boolean is itself, EVERYTHING else
 * (`null`, `0`, `''`, `'false'`, `'true'`, `1`) is OFF. The caller reports the non-boolean value.
 */
export function resolveFailClosedBoolean(value: unknown, fallback: boolean): boolean {
  return value === undefined ? fallback : value === true;
}

/**
 * Canonical identifier of the (JS-only, every runtime) `ignoreErrors` option: no cross-SDK identity. Held in the
 * resolved record as a serialisable rule list (a RegExp becomes `{ source, flags }`).
 */
export const IGNORE_ERRORS_OPTION_KEY = 'com.bugsee.option.js.ignore-errors';

/**
 * Canonical identifier of the (JS-only) `ignoreScriptUrls` option: drop a DETECTED error whose every script frame matches a URL rule
 * (`script-url-filter.ts`). Held like `ignoreErrors`, as a serialisable rule list.
 */
export const IGNORE_SCRIPT_URLS_OPTION_KEY = 'com.bugsee.option.js.ignore-script-urls';

/**
 * Canonical identifier of the (JS-only) `ignoreExtensionErrors` option: drop a DETECTED error whose every script frame is a browser
 * extension's. Boolean, default `true`.
 */
export const IGNORE_EXTENSION_ERRORS_OPTION_KEY = 'com.bugsee.option.js.ignore-extension-errors';

/**
 * Canonical identifier of the (JS-only, every runtime) `reportUnhandledRejectionsAsHandled` option: an unhandled promise rejection
 * is reported with `handled: true` instead of `false` (it stays an error report, never a crash). Boolean, default `false`.
 */
export const REPORT_UNHANDLED_REJECTIONS_AS_HANDLED_OPTION_KEY =
  'com.bugsee.option.js.report-unhandled-rejections-as-handled';

/**
 * Canonical identifier of the (JS-only, every runtime) `limitDetectedReports` option: flood control of detected reports
 * (`detected-report-limiter.ts`). Held in the resolved record as a boolean; the bag's fields are read by the client from the
 * host's raw value.
 * @internal
 */
export const DETECTED_REPORT_LIMIT_OPTION_KEY = 'com.bugsee.option.js.limit-detected-reports';

const boolean = BOOLEAN_OPTION;
const failClosed = FAIL_CLOSED_BOOLEAN_OPTION;
const flushDelay = {
  normalize: normalizeFlushDelay,
  expected: 'a number of milliseconds >= 0',
} as const;
const logLevel = {
  normalize: normalizeLogLevel,
  expected: 'one of error | warning | info | debug | verbose, or an integer 1-5',
} as const;
const severity = {
  normalize: normalizeSeverity,
  expected: 'one of verylow | low | medium | high | critical | blocker',
} as const;

export interface ResolvedLaunchOptions {
  /** Canonical identifier → value (defaults applied). Serialize via optionsToWire for the wire. */
  readonly canonical: Record<string, unknown>;
  /** ONLY the options the host supplied, by canonical identifier (no defaults, no unknown names). */
  readonly host: Record<string, unknown>;
  /** Launch options keyed by canonical identifier, passed to each provider's start(). */
  readonly options: OptionsContainer;
  /** A boolean option is enabled unless explicitly set to false (an unknown key defaults enabled). */
  readonly isEnabled: OptionGate;
}

/** `String(value)` that cannot throw (a null-prototype object or Symbol inside an array, a hostile toString). */
function describe(value: unknown): string {
  try {
    return String(value);
  } catch {
    return typeof value;
  }
}

function reportInvalid(
  onError: ((error: Error) => void) | undefined,
  def: OptionDefinition,
  supplied: unknown,
  effective: unknown,
): void {
  // a throwing or rejecting onError must not break launch
  reportGuarded(
    onError,
    new Error(
      `${def.friendly} must be ${def.expected ?? 'valid'} (got ${describe(supplied)}); using ${describe(effective)}`,
    ),
  );
}

/** Resolve a friendly launch-options bag against `definitions` into canonical form + gate. */
export function resolveLaunchOptions(
  values: Record<string, unknown>,
  definitions: readonly OptionDefinition[],
  onError?: (error: Error) => void,
): ResolvedLaunchOptions {
  // Null-prototype results and a counted loop (#859): these hold the launch options, nonces included. An assignment to a key that is not there yet on a plain
  // `{}` runs a setter a page planted on `Object.prototype`, and `for...of` runs the page-owned array iterator, which can yield a definition of its own.
  const canonical = ObjectCreate(null) as Record<string, unknown>;
  const host = ObjectCreate(null) as Record<string, unknown>;
  for (let index = 0; index < definitions.length; index += 1) {
    const def = definitions[index] as OptionDefinition;
    // An option passed as `undefined` is NOT supplied (so `{ captureNetworkDefaultSanitizer: undefined }`
    // keeps the default-on redaction instead of storing `undefined`, which a consumer could read as off).
    const supplied = ObjectHasOwn(values, def.friendly) ? values[def.friendly] : undefined;
    if (supplied === undefined) {
      canonical[def.key] = def.default;
      continue;
    }
    // The value IN EFFECT is what is stored (and sent as sdk.options), not the raw host input.
    const value = def.normalize === undefined ? supplied : def.normalize(supplied);
    if (value === undefined) {
      if ('invalid' in def) {
        // Fail closed: the value in effect is the host's (invalid) answer resolved to the safe side.
        canonical[def.key] = def.invalid;
        host[def.key] = def.invalid;
        reportInvalid(onError, def, supplied, def.invalid);
      } else {
        canonical[def.key] = def.default;
        reportInvalid(onError, def, supplied, def.default);
      }
      continue;
    }
    host[def.key] = value;
    canonical[def.key] = value;
  }
  return {
    canonical,
    host,
    options: createOptionsContainer(canonical),
    isEnabled: (key) => canonical[key] !== false,
  };
}

/**
 * The cross-platform launch options every JS runtime shares.
 *
 * Boolean options and what an INVALID value (not `true`/`false`: `0`, `null`, `''`, `'false'`, `1`...) does:
 * - OFF + reported (fail-closed, data capture on by default): captureLogs, captureNetwork,
 *   captureNetworkBodies, captureSystemTraces, captureSystemEvents, captureBreadcrumbs.
 * - default kept + reported: captureNetworkDefaultSanitizer (default ON: redaction stays on),
 *   detectCrashes (ON), captureNetworkBodyWithoutType and detectHttpErrors (OFF: only boolean `true` enables).
 * Platform packages apply the same rules to their own booleans (see `FAIL_CLOSED_BOOLEAN_OPTION`).
 * Platform packages append their own. */
export const COMMON_OPTION_DEFINITIONS: readonly OptionDefinition[] = [
  { friendly: 'captureLogs', key: BugseeOption.CaptureLogs, default: true, ...failClosed },
  { friendly: 'captureNetwork', key: BugseeOption.CaptureNetwork, default: true, ...failClosed },
  {
    friendly: 'captureNetworkBodies',
    key: BugseeOption.CaptureNetworkBodies,
    default: true,
    ...failClosed,
  },
  {
    friendly: 'maxNetworkBodySize',
    key: BugseeOption.CaptureNetworkBodySizeLimit,
    default: 20480,
  },
  {
    friendly: 'captureNetworkBodyWithoutType',
    key: BugseeOption.CaptureNetworkBodyWithoutType,
    default: false,
    ...boolean,
  },
  {
    friendly: 'captureSystemTraces',
    key: BugseeOption.CaptureSystemTraces,
    default: true,
    ...failClosed,
  },
  {
    friendly: 'captureSystemEvents',
    key: BugseeOption.CaptureSystemEvents,
    default: true,
    ...failClosed,
  },
  { friendly: 'detectCrashes', key: BugseeOption.DetectCrash, default: true, ...boolean },
  { friendly: 'maxRecordingTime', key: BugseeOption.Duration, default: 60 },
  // Mobile-parity options (Android OptionsDescriptors). `captureBreadcrumbs` deliberately defaults to TRUE
  // here although mobile defaults it to false.
  {
    friendly: 'captureLogsLevel',
    key: BugseeOption.CaptureLogsLevel,
    default: 'verbose',
    ...logLevel,
  },
  {
    friendly: 'captureBreadcrumbs',
    key: BugseeOption.CaptureBreadcrumbs,
    default: true,
    ...failClosed,
  },
  { friendly: 'detectHttpErrors', key: BugseeOption.DetectHttpErrors, default: false, ...boolean },
  {
    friendly: 'captureNetworkDefaultSanitizer',
    key: BugseeOption.CaptureNetworkDefaultSanitizer,
    default: true,
    ...boolean,
  },
  {
    friendly: 'reportDefaultCrashPriority',
    key: BugseeOption.ReportingDefaultCrashPriority,
    default: 'blocker',
    ...severity,
  },
  {
    friendly: 'reportDefaultErrorPriority',
    key: BugseeOption.ReportingDefaultErrorPriority,
    default: 'high',
    ...severity,
  },
  // Android applies this to EVERY bug report (an upload, a shake, the report dialog), so it is common, not
  // browser-only. Core applies it to derived bug severities; the browser dialog pre-selects it.
  {
    friendly: 'reportDefaultBugPriority',
    key: BugseeOption.ReportingDefaultBugPriority,
    default: 'high',
    ...severity,
  },
  // Drop crash/error reports whose message matches (string = substring, RegExp = search; anchor for exact). An
  // invalid value ignores nothing (reports keep flowing) and is reported.
  {
    friendly: 'ignoreErrors',
    key: IGNORE_ERRORS_OPTION_KEY,
    default: undefined, // absent from sdk.options unless the host supplied rules
    normalize: normalizeIgnoreErrors,
    expected:
      'an array of non-empty strings, RegExps and { source, flags } objects with a valid pattern',
  },
  // Drop a DETECTED error whose every script frame's URL matches (string = substring, RegExp = search): a third-party widget's own errors.
  {
    friendly: 'ignoreScriptUrls',
    key: IGNORE_SCRIPT_URLS_OPTION_KEY,
    default: undefined,
    normalize: normalizeIgnoreErrors,
    expected:
      'an array of non-empty strings, RegExps and { source, flags } objects with a valid pattern',
  },
  // Drop a DETECTED error whose every script frame is a browser extension's (not the application's to fix). On by default.
  {
    friendly: 'ignoreExtensionErrors',
    key: IGNORE_EXTENSION_ERRORS_OPTION_KEY,
    default: true,
    ...boolean,
  },
  // An unhandled rejection is `handled: false` (an error report, never a crash); this reports it as handled instead (Bugsnag precedent).
  {
    friendly: 'reportUnhandledRejectionsAsHandled',
    key: REPORT_UNHANDLED_REJECTIONS_AS_HANDLED_OPTION_KEY,
    default: false,
    ...boolean,
  },
  // Flood control of DETECTED reports (a per-signature budget + a long-window cap, both sliding windows). Default ON; only boolean `false`
  // turns it off, and an invalid scalar keeps it ON (the safe side). A bag tunes it (`{ perSignature, perSignatureWindowMs,
  // maxReports, maxReportsWindowMs }`, all sliding windows); the bag is recorded as `true` and its fields are read by the client
  // from the host's raw value.
  {
    friendly: 'limitDetectedReports',
    key: DETECTED_REPORT_LIMIT_OPTION_KEY,
    default: true,
    ...BOOLEAN_OR_BAG_OPTION,
  },
  // `notify()` batching window in ms (Android `NotifyFlushDelay`); 0 = send as soon as the tick ends.
  {
    friendly: 'notifyFlushDelay',
    key: BugseeOption.NotifyFlushDelay,
    default: 0,
    ...flushDelay,
  },
];
