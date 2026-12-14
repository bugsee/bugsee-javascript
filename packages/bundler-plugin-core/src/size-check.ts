// The size-check gate (#405): compare this build's `artifact_size` with the previous build of the same lineup and
// warn or fail the BUILD when it grew past a threshold. Same option names, env vars, endpoint, trigger rule and
// summary line as the iOS agent / `bugsee-cli` (the Android plugin differs only in how it names the gate; the CLI prefixes
// a WARN with `warning: `, which a bundler's own logging makes redundant), so one CI config and one log grep for
// `Bugsee size check` work across platforms:
//
//   GET /v2/apps/<token>/builds/baseline?package_id=&format=js&build_configuration=&exclude_uuid=   -> { build: {...} | null }
//
// Off by default. Every infrastructure problem (no baseline yet, server unreachable, bad status) is "skip" and never
// fails the build — the one exception is the user's own `failOnError`, which already means "stop me when Bugsee
// cannot be reached". Only real growth past a FAIL threshold fails a build otherwise.
import type { EnvRecord } from './run-cli';

/** The user-facing options (`BugseePluginOptions.sizeCheck`). Each gate is independent; `0`/unset disables it. */
export interface SizeCheckOptions {
  /** Master switch. Falls back to `BUGSEE_SIZE_CHECK_ENABLED`. Default `false`. */
  enabled?: boolean;
  /** Warn when the artifact grew by at least this percent. Falls back to `BUGSEE_SIZE_CHECK_WARNING_PCT`. */
  warningPercent?: number;
  /** Fail the build when it grew by at least this percent. Falls back to `BUGSEE_SIZE_CHECK_FAIL_PCT`. */
  failPercent?: number;
  /** Warn when it grew by at least this many bytes. Falls back to `BUGSEE_SIZE_CHECK_WARNING_BYTES`. */
  warningBytes?: number;
  /** Fail the build when it grew by at least this many bytes. Falls back to `BUGSEE_SIZE_CHECK_FAIL_BYTES`. */
  failBytes?: number;
}

/** The gates that are actually active: each is absent when unset, zero, negative or not a finite number. */
export interface SizeCheckThresholds {
  warningPercent?: number;
  failPercent?: number;
  warningBytes?: number;
  failBytes?: number;
}

export interface ResolvedSizeCheck extends SizeCheckThresholds {
  enabled: boolean;
  /**
   * Settings that were given but are not a number (`BUGSEE_SIZE_CHECK_FAIL_PCT=10..0`), each as a sentence for the
   * user. Their gate is disabled, which would otherwise be silent. Absent when there are none.
   */
  invalid?: string[];
}

const DEFAULT_ENDPOINT = 'https://api.bugsee.com';
const TIMEOUT_MS = 15_000;

function isBlank(value: unknown): boolean {
  return typeof value === 'string' && value.trim() === '';
}

/** `String(value)` that cannot throw (`{ toString: null }`, a null-prototype object): a diagnostic must not abort. */
export function describeValue(value: unknown): string {
  try {
    return String(value);
  } catch {
    return `[unprintable ${typeof value}]`;
  }
}

/**
 * A positive finite number from an option (a number) or a variable (text); anything else disables the gate.
 * A value that is present but not a finite number (`abc`, `10..0`, `Infinity`) is also written to `invalid`:
 * disabling a gate the user configured must not be silent. Zero and negatives are the documented "off" and are not.
 */
function gate(
  name: string,
  option: unknown,
  variable: string | undefined,
  invalid: string[],
): number | undefined {
  // A blank option is no option, like a blank variable.
  const given = isBlank(option) ? undefined : option;
  const raw = given !== undefined ? given : variable?.trim() === '' ? undefined : variable?.trim();
  const value = typeof raw === 'string' ? Number(raw) : raw;
  if (raw !== undefined && !(typeof value === 'number' && Number.isFinite(value))) {
    invalid.push(
      `ignoring ${name}=${describeValue(raw)}: not a finite number; that size-check threshold is disabled`,
    );
  }
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function truthy(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes(value?.trim().toLowerCase() ?? '');
}

/** Options over environment over defaults, setting by setting. Never throws. */
export function resolveSizeCheck(
  options: SizeCheckOptions | undefined,
  env: EnvRecord,
): ResolvedSizeCheck {
  const invalid: string[] = [];
  const read = (setting: keyof SizeCheckThresholds, variable: string): number | undefined =>
    gate(
      isBlank(options?.[setting]) || options?.[setting] === undefined
        ? variable
        : `sizeCheck.${setting}`,
      options?.[setting],
      env[variable],
      invalid,
    );
  const found: SizeCheckThresholds = {
    warningPercent: read('warningPercent', 'BUGSEE_SIZE_CHECK_WARNING_PCT'),
    failPercent: read('failPercent', 'BUGSEE_SIZE_CHECK_FAIL_PCT'),
    warningBytes: read('warningBytes', 'BUGSEE_SIZE_CHECK_WARNING_BYTES'),
    failBytes: read('failBytes', 'BUGSEE_SIZE_CHECK_FAIL_BYTES'),
  };
  return {
    enabled:
      typeof options?.enabled === 'boolean'
        ? options.enabled
        : // A string (a value read straight from process.env) is read as the variable is; a blank one is unset.
          truthy(
            typeof options?.enabled === 'string' && !isBlank(options.enabled)
              ? options.enabled
              : env.BUGSEE_SIZE_CHECK_ENABLED,
          ),
    // Only the gates that exist, so an inactive one is absent rather than `undefined`.
    ...Object.fromEntries(Object.entries(found).filter(([, value]) => value !== undefined)),
    ...(invalid.length > 0 ? { invalid } : {}),
  };
}

export type SizeCheckOutcome = 'pass' | 'warn' | 'fail';

export interface SizeCheckResult {
  outcome: SizeCheckOutcome;
  /** Signed: negative when the artifact shrank. */
  deltaBytes: number;
  deltaPercent: number;
  /** The gate that decided a warn/fail, e.g. `fail threshold 10%`. */
  triggeredBy?: string;
  /** The percent threshold that fired, when it was a percent gate (the message shows the delta at its precision). */
  triggerPercent?: number;
}

/** Byte counts as the dashboard and the mobile tools write them, so one number reads the same everywhere. */
export function formatBytes(bytes: number): string {
  const abs = Math.abs(bytes);
  if (abs < 1024) {
    return `${bytes} B`;
  }
  if (abs < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (abs < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * The measured delta: a whole percent without a decimal, otherwise one decimal place; below 0.1% two decimals (never exponent
 * notation, which a very large artifact's tiny growth would otherwise print). When a percent gate fired, at least as
 * many fraction digits as that threshold has, so the delta never reads below the threshold it reached.
 */
function formatPercent(percent: number, threshold?: number): string {
  if (Number.isInteger(percent)) {
    return `${percent}%`;
  }
  if (threshold !== undefined) {
    const text = String(threshold);
    const digits = text.includes('e') ? MAX_FRACTION_DIGITS : (text.split('.')[1]?.length ?? 0);
    return `${Number(percent.toFixed(Math.min(MAX_FRACTION_DIGITS, Math.max(1, digits))))}%`;
  }
  return Math.abs(percent) < 0.1 ? `${percent.toFixed(2)}%` : `${percent.toFixed(1)}%`;
}

/** Digits of a threshold's fraction that count; more are truncated (as in `bugsee-cli`). */
const MAX_FRACTION_DIGITS = 12;

/**
 * Inclusive percent gate: `deltaBytes * 100 >= percent * baselineSize`, in exact integer math on the threshold's
 * shortest decimal form. The derived `delta / base * 100` rounds (29% of 10000 -> 12900 gives 28.999999999999996),
 * an f64 product rounds (0.27 * 1640000 = 442800.00000000006), and so does scaling to a fixed unit (1.0000006 is not
 * an integer number of millionths). `String(number)` is the shortest decimal that round-trips, which is what the user
 * wrote, so it is split into an integer numerator and a power-of-ten denominator and compared as BigInts, the same as
 * `bugsee-cli` (`reaches_pct`). Up to 12 fractional digits are honoured (the rest are truncated); BigInt does not
 * overflow, so a huge threshold simply never fires.
 */
function reachesPercent(localSize: number, baselineSize: number, percent: number): boolean {
  // `percent` is a finite positive number here (`evaluateSizeCheck` ignores any other threshold, as `bugsee-cli` does).
  const threshold = thresholdParts(percent);
  // Both sizes are whole numbers here (`evaluateSizeCheck` truncates them), which BigInt requires.
  const base = BigInt(baselineSize);
  return (
    (BigInt(localSize) - base) * 100n * 10n ** BigInt(threshold.scale) >= threshold.digits * base
  );
}

/**
 * A percent threshold as the gate compares it: `digits / 10^scale`, the shortest decimal form cut to
 * `MAX_FRACTION_DIGITS`. For a finite positive number (the only kind that reaches it).
 */
function thresholdParts(percent: number): { digits: bigint; scale: number } {
  // `String` of a finite positive number: `123`, `0.27`, `1e-7`, `1e+21`, `1.5e-10`.
  const [, whole = '0', fraction = '', exponent = '0'] =
    /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(String(percent)) ?? [];
  let digits = BigInt(`${whole}${fraction}`);
  // Fractional digits after applying the exponent; negative means whole powers of ten to multiply by.
  let scale = fraction.length - Number(exponent);
  if (scale > MAX_FRACTION_DIGITS) {
    digits /= 10n ** BigInt(scale - MAX_FRACTION_DIGITS);
    scale = MAX_FRACTION_DIGITS;
  } else if (scale < 0) {
    digits *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { digits, scale };
}

/**
 * The threshold the gate actually compared (so `0.07` is not reported as `0.1%`, and a digit past the 12 it honours,
 * in either notation, is not claimed): plain decimal, trailing zeros dropped.
 */
function formatThreshold(percent: number): string {
  const parts = thresholdParts(percent);
  const padded = parts.digits.toString().padStart(parts.scale + 1, '0');
  const whole = padded.slice(0, padded.length - parts.scale);
  const fraction = padded.slice(padded.length - parts.scale).replace(/0+$/, '');
  return `${whole}${fraction === '' ? '' : `.${fraction}`}%`;
}

/**
 * FAIL if `deltaPercent >= failPercent` or `deltaBytes >= failBytes`, else WARN under the same shape on the
 * warning gates (fail wins; percent is checked before bytes). A build that did not grow never triggers anything:
 * this guards against growth, not against improvement.
 */
export function evaluateSizeCheck(
  measuredSize: number,
  recordedSize: number,
  thresholds: SizeCheckThresholds,
): SizeCheckResult {
  // Sizes are byte counts: a non-finite one is no measurement (pass, never a throw out of a build), and a fraction
  // is truncated once, here, so every guard and the exact percent gate below see the same whole numbers.
  if (!Number.isFinite(measuredSize) || !Number.isFinite(recordedSize)) {
    return { outcome: 'pass', deltaBytes: 0, deltaPercent: 0 };
  }
  const localSize = Math.trunc(measuredSize);
  const baselineSize = Math.trunc(recordedSize);
  if (baselineSize <= 0) {
    return { outcome: 'pass', deltaBytes: 0, deltaPercent: 0 };
  }
  const deltaBytes = localSize - baselineSize;
  const deltaPercent = (deltaBytes / baselineSize) * 100;
  const measured = { deltaBytes, deltaPercent };
  if (deltaBytes <= 0) {
    return { outcome: 'pass', ...measured };
  }
  const on = isActiveThreshold;
  const { failPercent, failBytes, warningPercent, warningBytes } = thresholds;
  const reaches = (percent: number): boolean => reachesPercent(localSize, baselineSize, percent);
  const hit = (
    outcome: 'warn' | 'fail',
    triggeredBy: string,
    triggerPercent?: number,
  ): SizeCheckResult => ({
    outcome,
    ...measured,
    triggeredBy,
    ...(triggerPercent !== undefined ? { triggerPercent } : {}),
  });
  if (on(failPercent) && reaches(failPercent)) {
    return hit('fail', `fail threshold ${formatThreshold(failPercent)}`, failPercent);
  }
  if (on(failBytes) && deltaBytes >= failBytes) {
    return hit('fail', `fail threshold ${formatBytes(failBytes)}`);
  }
  if (on(warningPercent) && reaches(warningPercent)) {
    return hit('warn', `warning threshold ${formatThreshold(warningPercent)}`, warningPercent);
  }
  if (on(warningBytes) && deltaBytes >= warningBytes) {
    return hit('warn', `warning threshold ${formatBytes(warningBytes)}`);
  }
  return { outcome: 'pass', ...measured };
}

/** The previous build's recorded size, and what to call it in the log. */
export interface Baseline {
  artifactSize: number;
  version?: string;
  build?: string;
}

/** The log line, in the wording the Android plugin and the iOS tools use. */
export function formatSizeCheckMessage(
  localSize: number,
  baseline: Baseline,
  result: SizeCheckResult,
): string {
  const label =
    [
      baseline.version !== undefined ? `version ${baseline.version}` : undefined,
      baseline.build !== undefined ? `(${baseline.build})` : undefined,
    ]
      .filter((part) => part !== undefined)
      .join(' ') || 'previous build';
  const sign = result.deltaBytes >= 0 ? '+' : '';
  const head =
    `Bugsee size check: ${formatBytes(baseline.artifactSize)} → ${formatBytes(localSize)} ` +
    `(${sign}${formatPercent(result.deltaPercent, result.triggerPercent)}, ${sign}${formatBytes(result.deltaBytes)}) vs ${label}`;
  if (result.outcome === 'pass') {
    return head;
  }
  return `${head} — exceeds ${result.triggeredBy ?? `${result.outcome === 'fail' ? 'fail' : 'warning'} threshold`}`;
}

/** A threshold that can fire: zero, negative and non-finite are the documented "off". */
export const isActiveThreshold = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value > 0;

/** What a baseline lookup found. `error` is infrastructure trouble, which callers skip; `none` is a first build. */
export type BaselineLookup =
  | { kind: 'baseline'; baseline: Baseline }
  | { kind: 'none' }
  /** `malformed`: the server answered 200 but the body was unusable (it was reached, unlike a network/HTTP failure). */
  | { kind: 'error'; error: string; malformed?: true };

export interface Lineup {
  packageId: string;
  buildConfiguration?: string;
  /** The build about to be registered; never returned as its own baseline (a CI re-run of a failed build). */
  excludeUuid?: string;
}

/** `GET /v2/apps/<token>/builds/baseline`, tolerating an endpoint written with `/v1`, `/v2` or a trailing slash. */
export function baselineUrl(
  endpoint: string | undefined,
  appToken: string,
  lineup: Lineup,
): string {
  // A blank endpoint (`BUGSEE_ENDPOINT=` left in a CI template) is no endpoint: the CLI treats it as unset too.
  const given =
    endpoint === undefined || endpoint.trim() === '' ? DEFAULT_ENDPOINT : endpoint.trim();
  const base = withoutApiVersion(given);
  const query = new URLSearchParams({ package_id: lineup.packageId, format: 'js' });
  if (lineup.buildConfiguration !== undefined && lineup.buildConfiguration !== '') {
    query.set('build_configuration', lineup.buildConfiguration);
  }
  // A blank value is a 400 server-side, so it is sent only when there is something to exclude.
  const exclude = lineup.excludeUuid?.trim() ?? '';
  if (exclude !== '') {
    query.set('exclude_uuid', exclude);
  }
  return `${base}/v2/apps/${encodeURIComponent(appToken)}/builds/baseline?${query.toString()}`;
}

/**
 * The API version (`/v1`, `/v2`) and trailing slashes are stripped from the PATH only: a host that happens to be
 * called `v2` (`https://v2`) keeps its name. A value that does not parse as `scheme://host` is treated as text.
 */
function withoutApiVersion(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    if (url.host !== '') {
      const path = trimTrailingSlashes(url.pathname).replace(/\/v[12]$/, '');
      return `${url.protocol}//${url.host}${path}`;
    }
  } catch {
    // not a URL: fall through to the textual form
  }
  return trimTrailingSlashes(endpoint).replace(/\/v[12]$/, '');
}

/** Trailing `/` removed without a backtracking regex (the input is a user-supplied endpoint). */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Look the baseline up. Never throws: every failure is `{ kind: 'error' }`. */
export async function fetchBaseline(
  endpoint: string | undefined,
  appToken: string,
  lineup: Lineup,
  fetchImpl: typeof fetch = fetch,
  options: { timeoutMs?: number } = {},
): Promise<BaselineLookup> {
  try {
    const response = await fetchImpl(baselineUrl(endpoint, appToken, lineup), {
      method: 'GET',
      signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined); // do not hold the connection until the timeout
      return { kind: 'error', error: `baseline lookup returned HTTP ${response.status}` };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return {
        kind: 'error',
        error: 'baseline lookup returned a body that is not JSON',
        malformed: true,
      };
    }
    if (typeof body !== 'object' || body === null) {
      return {
        kind: 'error',
        error: 'baseline lookup returned an unexpected body',
        malformed: true,
      };
    }
    // v2 wraps the payload in `result`; tolerate the flat shape too.
    const wrapped = (body as { result?: unknown }).result;
    const payload = wrapped ?? body;
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      return {
        kind: 'error',
        error: 'baseline lookup returned an unexpected body',
        malformed: true,
      };
    }
    const build = (payload as { build?: unknown }).build;
    if (build === undefined) {
      return { kind: 'error', error: 'baseline lookup returned no build field', malformed: true };
    }
    if (build === null) {
      return { kind: 'none' }; // `{ build: null }`: no eligible earlier build
    }
    if (typeof build !== 'object' || Array.isArray(build)) {
      return {
        kind: 'error',
        error: 'baseline lookup returned an unexpected build',
        malformed: true,
      };
    }
    const record = build as Record<string, unknown>;
    const size = record.artifact_size;
    // A legacy build without a size (absent, null or 0) is not comparable: the same as no baseline. A size that is
    // PRESENT but not a positive whole byte count is a malformed response, said so rather than skipped silently.
    if (size === undefined || size === null || size === 0) {
      return { kind: 'none' };
    }
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      return {
        kind: 'error',
        error: 'baseline lookup returned an unusable artifact_size',
        malformed: true,
      };
    }
    const version = text(record.version);
    const build_ = text(record.build);
    return {
      kind: 'baseline',
      baseline: {
        artifactSize: size,
        ...(version !== undefined ? { version } : {}),
        ...(build_ !== undefined ? { build: build_ } : {}),
      },
    };
  } catch (error) {
    return { kind: 'error', error: error instanceof Error ? error.message : describeValue(error) };
  }
}
