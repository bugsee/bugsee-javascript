import { ArrayIsArray } from '@bugsee/util';
import type { ReportingRequest } from './reporting';

// Declarative report filter (`ignoreErrors`, the Sentry-style list): drop a crash/error report whose message
// matches a string (substring) or a RegExp (anchor it for an exact match). It runs at report entry, BEFORE the
// marker, assembly and upload, so a dropped report leaves no state behind. It sees what the report would have
// carried, including an opaque cross-origin "Script error." (the report is built first, then filtered).

/** A rule in its serialisable form: a substring, or a RegExp as `{ source, flags }` (it travels in `sdk.options`). */
export type IgnoreErrorRule = string | { source: string; flags: string };

/** A RegExp (any realm) or its `{ source, flags }` form: an object with string `source` and `flags`. */
const isRuleObject = (value: unknown): value is { source: string; flags: string } =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { source?: unknown }).source === 'string' &&
  typeof (value as { flags?: unknown }).flags === 'string';

/**
 * Validate the `ignoreErrors` option: an array of non-empty strings, RegExps and `{ source, flags }` objects. Any other value, or any bad
 * entry, makes the WHOLE option invalid (`undefined`; the resolver then reports it and nothing is ignored, so
 * reports still flow). An empty string is refused because it would match every report.
 */
export function normalizeIgnoreErrors(value: unknown): IgnoreErrorRule[] | undefined {
  try {
    if (!ArrayIsArray(value)) {
      return undefined;
    }
    const rules: IgnoreErrorRule[] = [];
    for (const entry of value as unknown[]) {
      if (typeof entry === 'string' && entry !== '') {
        rules.push(entry);
      } else if (
        isRuleObject(entry) &&
        entry.source !== '' &&
        entry.source !== '(?:)' &&
        compile({ source: entry.source, flags: entry.flags }) !== undefined
      ) {
        // A RegExp, or its serialised `{ source, flags }` (what survives JSON through an adapter's config). An
        // empty pattern would match every report, like the empty string.
        rules.push({ source: entry.source, flags: entry.flags });
      } else {
        return undefined;
      }
    }
    return rules;
  } catch {
    return undefined; // a hostile entry/array (throwing getter, Proxy) is just an invalid value
  }
}

/**
 * Longest text a RegExp rule is run against. A user RegExp runs synchronously on the report path, so a message
 * longer than this is never handed to one (the report is SENT, failing open) rather than truncated, which would
 * change what `$` and negative lookaheads mean. String rules are linear and always see the full text. This bounds
 * only the polynomial cost on a huge message; it cannot make a catastrophic pattern (`/(a+)+$/`) safe, which is the
 * pattern author's responsibility.
 */
export const MAX_MATCH_LENGTH = 1000;

/** Only crash and error reports are ever filtered: a user-initiated report (bug, upload, dialog, shake) never is. */
export const isFilterableReport = (request: ReportingRequest): boolean =>
  request.report.type === 'crash' || request.report.type === 'error';

type Matcher = (text: string) => boolean;

const compile = (rule: IgnoreErrorRule): Matcher | undefined => {
  if (typeof rule === 'string') {
    return (text) => text.includes(rule);
  }
  try {
    if (typeof rule.source !== 'string' || typeof rule.flags !== 'string') {
      return undefined; // a malformed rule must never become the match-everything RegExp(undefined)
    }
    const pattern = new RegExp(rule.source, rule.flags);
    return (text) => {
      if (text.length > MAX_MATCH_LENGTH) {
        return false;
      }
      // g/y keep a lastIndex between calls: start every match from 0 so the result never depends on history
      // (and a sticky rule keeps its meaning: it matches at the start only).
      pattern.lastIndex = 0;
      return pattern.test(text);
    };
  } catch {
    return undefined; // an uncompilable rule is skipped; the others still apply
  }
};

/**
 * The distinct texts a rule is matched against: the summary, the exception reason, and `Name: reason`. Only STRINGS: a forwarded or
 * `before`-edited request can hold `null` (JSON's "absent") or anything else in these fields, and a throw here failed the filter open,
 * sending a report the application asked to drop.
 */
const candidates = (request: ReportingRequest): Set<string> => {
  const { summary, crash } = request.report as { summary?: unknown; crash?: unknown };
  const texts = new Set<string>();
  if (typeof summary === 'string') {
    texts.add(summary);
  }
  // Any value but null/undefined reads safely (a primitive just has no such property).
  const exception: unknown =
    crash != null ? (crash as { exception?: unknown }).exception : undefined;
  if (exception != null) {
    const { name, reason } = exception as { name?: unknown; reason?: unknown };
    if (typeof reason === 'string') {
      texts.add(reason);
      if (typeof name === 'string') {
        texts.add(`${name}: ${reason}`);
      }
    }
  }
  return texts;
};

/** Build the predicate: true when a crash/error report matches any rule. A user-initiated bug report never does. */
export function createReportIgnorer(
  rules: readonly IgnoreErrorRule[],
): (request: ReportingRequest) => boolean {
  const matchers = rules.flatMap((rule) => compile(rule) ?? []);
  if (matchers.length === 0) {
    return () => false;
  }
  return (request) => {
    if (!isFilterableReport(request)) {
      return false;
    }
    const texts = [...candidates(request)];
    return matchers.some((matches) => texts.some(matches));
  };
}
