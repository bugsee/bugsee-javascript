// The size check through `bugsee-cli build size-check` (#438, bugsee-cli >= 0.10.0). The CLI owns the HTTP stack
// (proxy variables, retries, redaction of the app token in its errors), the baseline lookup and the verdict; the plugin
// only maps its options onto flags and the CLI's `--json` verdict + exit code back onto the plugin's own types.
//
// Contract (bugsee-cli `src/cli/build.rs`):
//   exit 0   pass | warn | skipped (an outage is `skipped` / `baseline_unavailable`)   40  fail (JSON still on stdout)
//   exit 20  invalid input    21 | 30 | 31  only with --fail-on-error: token rejected | server error | network
//   exit 2   usage error (clap): on a CLI older than 0.10.0 the whole `build` subcommand is "unrecognized"

import type { RunFn } from './orchestrate';
import { BugseeCliError, parseJsonObject } from './run-cli';
import {
  type Baseline,
  describeValue,
  evaluateSizeCheck,
  formatSizeCheckMessage,
  type SizeCheckResult,
  type SizeCheckThresholds,
} from './size-check';

/**
 * Upper bound for one CLI size check. The check is advisory and runs before the registration, so a black-holed host
 * (the CLI alone allows ~4 minutes: 2 attempts of 120 s) must not stall the build for that long; the old direct
 * lookup gave up after 15 s. Past this the CLI is killed and the check is skipped like any outage.
 */
const TIMEOUT_MS = 60_000;

/** The smallest percent gate bugsee-cli can represent (`MIN_PCT`). */
const MIN_PERCENT = 1e-12;

/** Largest byte threshold sent: well above any artifact, and exactly representable (the CLI parses an i64). */
const MAX_BYTES = Number.MAX_SAFE_INTEGER;

export interface CliSizeCheckInput {
  appToken: string;
  endpoint: string | undefined;
  packageId: string;
  buildConfiguration?: string;
  /** The build about to be registered: never its own baseline (a re-run of a failed build). */
  excludeUuid: string;
  artifactSize: number;
  thresholds: SizeCheckThresholds;
  /** The plugin's `failOnError`: an outage then exits 21/30/31 instead of reporting `skipped`. */
  failOnError: boolean;
}

interface CliVerdict {
  kind: 'verdict';
  result: SizeCheckResult;
  message: string;
  /** What the CLI compared with (internal: used to word the message; dropped by `refined`). */
  baseline?: Baseline;
}

export type CliSizeCheck =
  | CliVerdict
  /** Nothing was compared. `notice` is what to tell the user (absent for a first build). */
  | {
      kind: 'skipped';
      reason: 'no-baseline' | 'no-threshold' | 'lookup-failed';
      notice?: string;
    }
  /** The check could not be completed. `malformed`: the CLI was reached but its answer / our input was unusable. */
  | { kind: 'error'; error: string; malformed?: true }
  /** A bugsee-cli without the `build size-check` subcommand (older than 0.10.0). */
  | { kind: 'unsupported' };

/** One line of CLI text with the app token (and any `/apps/<token>` path segment) masked; safe for a build log. */
export function sanitizeCliText(text: string, appToken: string): string {
  let out = text;
  if (appToken !== '') {
    out = out.split(appToken).join('***');
  }
  return out
    .replace(/\/apps\/[^/\s]+/g, '/apps/***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/** The stderr line that says what went wrong: the CLI's own `error:` line (clap adds usage/help lines after it). */
function lastLine(stderr: string, appToken: string): string {
  const lines = stderr.split('\n').filter((line) => line.trim() !== '');
  const line = lines.find((l) => l.startsWith('error:')) ?? lines[lines.length - 1] ?? '';
  return sanitizeCliText(line, appToken);
}

/** A gate that is off is sent as `0`, which the CLI reads as disabled: it must not fall back to its own env var. */
function flags(thresholds: SizeCheckThresholds): string[] {
  const pct = (value: number | undefined): string =>
    // Below 1e-12 percent the CLI refuses the flag (exit 20) and would drop the other gates with it: off, as its env var is.
    value !== undefined && Number.isFinite(value) && value >= MIN_PERCENT ? String(value) : '0';
  const bytes = (value: number | undefined): string =>
    value !== undefined && Number.isFinite(value) && value > 0
      ? String(Math.min(Math.ceil(value), MAX_BYTES))
      : '0';
  return [
    '--warning-pct',
    pct(thresholds.warningPercent),
    '--fail-pct',
    pct(thresholds.failPercent),
    '--warning-bytes',
    bytes(thresholds.warningBytes),
    '--fail-bytes',
    bytes(thresholds.failBytes),
  ];
}

const REASONS: Record<string, 'no-baseline' | 'no-threshold' | 'lookup-failed'> = {
  no_baseline: 'no-baseline',
  baseline_has_no_size: 'no-baseline',
  no_thresholds: 'no-threshold',
  baseline_unavailable: 'lookup-failed',
};

/** `Bugsee size check skipped — baseline unavailable: upload failed: <why> — baseline lookup failed (...)` -> `<why>`. */
function unavailableDetail(message: string): string {
  return message
    .replace(/^.*baseline unavailable: /, '')
    .replace(/^upload failed: /, '')
    .replace(/ — baseline lookup failed \(non-2xx or error response\)$/, '');
}

/** Read the verdict document. `undefined` when it is not the object this module understands. */
function readVerdict(stdout: string, appToken: string): CliSizeCheck | undefined {
  const doc = parseJsonObject(stdout);
  if (doc === undefined) {
    return undefined;
  }
  const message =
    typeof doc.message === 'string'
      ? sanitizeCliText(doc.message, appToken).replace(/^warning: /, '')
      : undefined;
  if (doc.verdict === 'skipped') {
    const reason = typeof doc.reason === 'string' ? REASONS[doc.reason] : undefined;
    if (reason === undefined) {
      return undefined;
    }
    return {
      kind: 'skipped',
      reason,
      ...(reason === 'lookup-failed'
        ? {
            // "Bugsee size check skipped — baseline unavailable: <why>" -> the plugin's own wording.
            notice: `size check skipped: the baseline lookup failed (${unavailableDetail(message ?? String(doc.reason))})`,
          }
        : reason === 'no-threshold'
          ? { notice: `size check skipped: ${message ?? doc.reason}` }
          : {}),
    };
  }
  const outcome = doc.verdict;
  if (outcome !== 'pass' && outcome !== 'warn' && outcome !== 'fail') {
    return undefined;
  }
  const { delta_bytes: deltaBytes, delta_pct: deltaPercent, triggered_by: triggeredBy } = doc;
  if (
    typeof deltaBytes !== 'number' ||
    !Number.isFinite(deltaBytes) ||
    typeof deltaPercent !== 'number' ||
    !Number.isFinite(deltaPercent)
  ) {
    return undefined;
  }
  return {
    kind: 'verdict',
    message: message ?? `Bugsee size check: ${outcome}`,
    result: {
      outcome,
      deltaBytes,
      deltaPercent,
      ...(typeof triggeredBy === 'string' ? { triggeredBy } : {}),
    },
    baseline: readBaseline(doc.baseline),
  };
}

function readBaseline(value: unknown): Baseline | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { artifact_size: size, version, build } = value as Record<string, unknown>;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1) {
    return undefined;
  }
  return {
    artifactSize: size,
    ...(typeof version === 'string' && version !== '' ? { version } : {}),
    ...(typeof build === 'string' && build !== '' ? { build } : {}),
  };
}

/**
 * The CLI's verdict is the authority, but its text rounds a percent to one decimal (a 0.27% gate reads 0.3%, a
 * 0.04% growth reads +0.0%). When the plugin's own evaluator, given the same numbers, reaches the SAME verdict, its
 * message (full threshold precision, same wording) is used; when it does not, the CLI's own message stands.
 */
function refined(read: CliVerdict, input: CliSizeCheckInput): CliVerdict {
  const { baseline, ...rest } = read;
  if (baseline === undefined) {
    return rest;
  }
  const local = evaluateSizeCheck(input.artifactSize, baseline.artifactSize, input.thresholds);
  if (local.outcome !== read.result.outcome) {
    return rest;
  }
  return {
    ...rest,
    result: local,
    message: formatSizeCheckMessage(Math.trunc(input.artifactSize), baseline, local),
  };
}

/** Run `bugsee-cli build size-check` and read what it concluded. Never throws. */
export async function runCliSizeCheck(run: RunFn, input: CliSizeCheckInput): Promise<CliSizeCheck> {
  const { appToken } = input;
  const args = [
    'build',
    'size-check',
    // `--flag=value`: a value that starts with `-` would otherwise be read by clap as another flag.
    `--package-id=${input.packageId}`,
    '--format',
    'js',
    ...(input.buildConfiguration !== undefined && input.buildConfiguration !== ''
      ? [`--build-configuration=${input.buildConfiguration}`]
      : []),
    '--artifact-size',
    String(Math.trunc(input.artifactSize)),
    '--exclude-uuid',
    input.excludeUuid,
    ...flags(input.thresholds),
    ...(input.failOnError ? ['--fail-on-error'] : []),
    '--json',
  ];
  try {
    // The token travels in the child's environment (as for every other call), never on argv.
    const done = await run(args, {
      token: appToken,
      endpoint: input.endpoint,
      timeoutMs: TIMEOUT_MS,
    });
    const read = readVerdict(done.stdout, appToken);
    if (read?.kind === 'verdict') {
      return refined(read, input);
    }
    return (
      read ?? {
        kind: 'error',
        error: 'bugsee-cli build size-check printed no usable verdict',
        malformed: true,
      }
    );
  } catch (error) {
    if (!(error instanceof BugseeCliError)) {
      return {
        kind: 'error',
        error: sanitizeCliText(
          error instanceof Error ? error.message : describeValue(error),
          appToken,
        ),
      };
    }
    if (error.code === 40) {
      // The verdict is the exit code; the JSON only adds the numbers, so a missing document still fails the build.
      const read = readVerdict(error.stdout, appToken);
      if (read?.kind === 'verdict' && read.result.outcome === 'fail') {
        return refined(read, input);
      }
      return {
        kind: 'verdict',
        message:
          lastLine(error.stderr, appToken).replace(/^error: /, '') || 'Bugsee size check failed',
        result: { outcome: 'fail', deltaBytes: 0, deltaPercent: 0 },
      };
    }
    if (error.code === 2 && /unrecognized subcommand/i.test(error.stderr)) {
      return { kind: 'unsupported' };
    }
    const detail = lastLine(error.stderr, appToken);
    const named =
      { 20: 'invalid input', 21: 'app token rejected', 30: 'server error', 31: 'network failure' }[
        error.code
      ] ?? 'failed';
    return {
      kind: 'error',
      error: `bugsee-cli build size-check ${named} (exit ${error.code})${detail !== '' ? `: ${detail}` : ''}`,
      // Exit 20 / 2 are about our input or a version mismatch, not about Bugsee being unreachable.
      ...(error.code === 20 || error.code === 2 ? { malformed: true as const } : {}),
    };
  }
}
