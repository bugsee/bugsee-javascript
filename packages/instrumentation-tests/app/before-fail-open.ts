// `ReportHandler.before` FAILS OPEN (owner decision 2026-12-06, Android-canonical): a handler that throws, returns garbage or is async
// never loses the report; only an explicit `null` vetoes. Shared by the node/bun scenario (`app/scenario.ts`, `before-fail-open`) and the
// browser page (`app/stackless-followup-scenario.ts`, `?case=before`): one `logException` per case, each case picked by its message.
// Round 13 (async-origin-capture.md §15): what is sent is built ONLY from what the handler produced, never put back from the request as
// it was. So a returned object that is not a request (`{}`) and a request whose report was deleted send a MINIMAL report (the SDK's own
// defaults, and a MINIMAL crash: `Error` with one constant marker frame, round 18): nothing the handler removed comes back. The SCRUB
// cases below hold the privacy promise in a real runtime.
import type { ReportHandler, ReportingRequest } from '@bugsee/core';

/**
 * The cases, by the message of the error logged for each: whether its report must reach the collector, and whether it is sent with its
 * content (`'content'`, crash.json with that message) or as a minimal report (`'minimal'`: the handler returned or left no report).
 */
export const BEFORE_CASES = [
  ['e2e before throws', true, 'content'],
  ['e2e before async', true, 'content'],
  ['e2e before returns undefined', true, 'content'],
  ['e2e before returns an empty object', true, 'minimal'],
  ['e2e before returns an array', true, 'content'],
  ['e2e before deletes the report', true, 'minimal'],
  ['e2e before vetoes with null', false, 'content'],
] as const;

/** The marker every scrub case's error carries: it must appear NOWHERE in an uploaded bundle. */
export const SCRUB_SECRET = 'SECRET-PII-4111';

/**
 * Scrubbers that return something broken (round 13's leak rows): each scrubs every field that holds the error's message (summary,
 * description with the stack, crash reason) and breaks one more. Each is told by the label it leaves (`scrub-…`), which it sets
 * to a valid list so it is sent.
 */
export const SCRUB_CASES = [
  ['e2e scrub copy with one bad field', 'scrub-copy-bad-field'],
  ['e2e scrub in place, crash and summary of the wrong type', 'scrub-in-place-bad-types'],
  ['e2e scrub copy with the attributes a list', 'scrub-copy-list-attributes'],
] as const;

type Crash = { exception?: Record<string, unknown> };
const redacted = (crash: unknown): unknown =>
  crash && {
    ...(crash as Crash),
    exception: { ...(crash as Crash).exception, reason: '[R]', frames: [] },
  };

/** The `before` that misbehaves as the report's summary says. */
export const failOpenBefore: NonNullable<ReportHandler['before']> = (request) => {
  const summary = String(request.report.summary ?? '');
  const is = (text: string): boolean => summary.includes(text);
  if (is('e2e before throws')) {
    request.report.labels.push('half-scrubbed'); // an in-place edit made before the throw: sent with it
    throw new Error('e2e scrubber bug');
  }
  if (is('e2e before async')) {
    return (async () => request)() as unknown as ReportingRequest;
  }
  if (is('e2e before returns undefined')) return undefined as unknown as ReportingRequest;
  if (is('e2e before returns an empty object')) return {} as ReportingRequest;
  if (is('e2e before returns an array')) return [] as unknown as ReportingRequest;
  if (is('e2e before deletes the report')) {
    delete (request as unknown as Record<string, unknown>).report;
    return request;
  }
  if (is('e2e before vetoes with null')) return null;
  const report = request.report as unknown as Record<string, unknown>;
  if (is(SCRUB_CASES[0][0])) {
    return {
      ...request,
      report: {
        ...report,
        summary: '[R]',
        description: '[R]',
        crash: redacted(report.crash),
        labels: [SCRUB_CASES[0][1]],
        signatures: 5, // the one bad field: sent empty
      },
    } as unknown as ReportingRequest;
  }
  if (is(SCRUB_CASES[1][0])) {
    report.summary = 0; // wrong type: the SDK's default summary is sent, never the message
    report.crash = '[REDACTED]'; // wrong type: the MINIMAL crash is sent (`Error`, the marker frame), never the original crash
    report.description = '[R]';
    report.labels = [SCRUB_CASES[1][1]];
    return request;
  }
  if (is(SCRUB_CASES[2][0])) {
    return {
      ...request,
      report: {
        ...report,
        attributes: ['[R]'], // not an object (round 14: a removed one is none, untold; a list is told): sent as none
        summary: '[R]',
        description: '[R]',
        crash: redacted(report.crash),
        labels: [SCRUB_CASES[2][1]],
      },
    } as unknown as ReportingRequest;
  }
  return request;
};

/** Install the handler and log one error per case, in order (the scrub cases' errors carry {@link SCRUB_SECRET}). */
export async function fireBeforeCases(client: {
  setReportHandler(handler: ReportHandler | null): void;
  logException(error: Error): Promise<unknown>;
}): Promise<void> {
  client.setReportHandler({ before: failOpenBefore });
  for (const [message] of BEFORE_CASES) await client.logException(new Error(message));
  for (const [message] of SCRUB_CASES) {
    await client.logException(new Error(`${message}: card ${SCRUB_SECRET}`));
  }
}
