import type { ReportingRequest } from './reporting';

// Declarative report filter (`ignoreErrors`, the Sentry-style list): drop a crash/error report whose message
// matches a string (substring) or a RegExp (anchor it for an exact match). It runs at report entry, BEFORE the
// marker, assembly and upload, so a dropped report leaves no state behind. It sees what the report would have
// carried, including an opaque cross-origin "Script error." (the report is built first, then filtered).

/** A rule in its serialisable form: a substring, or a RegExp as `{ source, flags }` (it travels in `sdk.options`). */
export type IgnoreErrorRule = string | { source: string; flags: string };

const isRegExp = (value: unknown): value is RegExp =>
  Object.prototype.toString.call(value) === '[object RegExp]';

/**
 * Validate the `ignoreErrors` option: an array of non-empty strings and RegExps. Any other value, or any bad
 * entry, makes the WHOLE option invalid (`undefined`; the resolver then reports it and nothing is ignored, so
 * reports still flow). An empty string is refused because it would match every report.
 */
export function normalizeIgnoreErrors(value: unknown): IgnoreErrorRule[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const rules: IgnoreErrorRule[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry === 'string' && entry !== '') {
      rules.push(entry);
    } else if (isRegExp(entry)) {
      rules.push({ source: entry.source, flags: entry.flags });
    } else {
      return undefined;
    }
  }
  return rules;
}

type Matcher = (text: string) => boolean;

const compile = (rule: IgnoreErrorRule): Matcher | undefined => {
  if (typeof rule === 'string') {
    return (text) => text.includes(rule);
  }
  try {
    // Without g/y the RegExp keeps no lastIndex, so a match never depends on the previous call.
    const pattern = new RegExp(rule.source, rule.flags.replace(/[gy]/g, ''));
    return (text) => pattern.test(text);
  } catch {
    return undefined; // an uncompilable rule is skipped; the others still apply
  }
};

/** The texts a rule is matched against: the summary, the exception reason, and `Name: reason`. */
const candidates = (request: ReportingRequest): string[] => {
  const { summary, crash } = request.report;
  const texts: string[] = [];
  if (summary !== undefined) {
    texts.push(summary);
  }
  if (crash !== undefined && 'exception' in crash) {
    const { name, reason } = crash.exception;
    if (reason !== undefined) {
      texts.push(reason, `${name}: ${reason}`);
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
    const { type } = request.report;
    if (type !== 'crash' && type !== 'error') {
      return false;
    }
    const texts = candidates(request);
    return matchers.some((matches) => texts.some(matches));
  };
}
