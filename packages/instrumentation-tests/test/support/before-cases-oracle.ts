// What the shared `before` cases (`app/before-fail-open.ts`) must have uploaded, in any runtime (node, bun, the browsers): every report
// that is not vetoed is sent once; a handler that returned or left no report sends a minimal one (round 13: nothing is put back), whose
// crash is the MINIMAL crash (round 17: nothing of the original; round 18: `Error` and one constant marker frame, so the worker signs
// every such report of an app alike); and NO scrub case's secret appears anywhere in any bundle (request.json, crash.json, manifest.json,
// every capture and attachment file).
import { type ParsedBundle, readJson } from '@bugsee/e2e-kit';
import { strFromU8 } from '@bugsee/util';
import { expect } from 'vitest';
import { BEFORE_CASES, SCRUB_CASES, SCRUB_SECRET } from '../../app/before-fail-open';

interface Request {
  summary?: string;
  labels?: string[];
  signatures?: string[];
}
const reasonOf = (bundle: ParsedBundle): string | undefined =>
  bundle.files['crash.json'] === undefined
    ? undefined
    : readJson<{ exception: { reason?: string } }>(bundle, 'crash.json').exception.reason;
const labelsOf = (bundle: ParsedBundle): string[] => (bundle.request as Request).labels ?? [];
/** The minimal crash's exception, exactly (written out here, not imported: the oracle is independent of the SDK). */
const MINIMAL_EXCEPTION = {
  name: 'Error',
  frames: [
    { trace: 'at <unusable crash> (<unknown>)', user: true, data: { member: '<unusable crash>' } },
  ],
};
const exceptionOf = (bundle: ParsedBundle): unknown =>
  readJson<{ exception: unknown }>(bundle, 'crash.json').exception;

/** How many bundles the cases upload. */
export const BEFORE_CASE_UPLOADS =
  BEFORE_CASES.filter(([, sent]) => sent).length + SCRUB_CASES.length;

/** Assert the uploads of the before cases, and the `onError` diagnostics (`told`, one string per call). */
export function judgeBeforeCases(bundles: readonly ParsedBundle[], told: readonly string[]): void {
  expect(bundles).toHaveLength(BEFORE_CASE_UPLOADS);
  // The leak oracle: the secret is nowhere, in any file of any bundle.
  for (const bundle of bundles) {
    for (const [name, bytes] of Object.entries(bundle.files)) {
      expect(strFromU8(bytes).includes(SCRUB_SECRET), `${SCRUB_SECRET} in ${name}`).toBe(false);
    }
  }
  const scrubbed = new Map(
    SCRUB_CASES.map(([, label]) => [label, bundles.filter((b) => labelsOf(b).includes(label))]),
  );
  for (const [label, found] of scrubbed) expect(found, label).toHaveLength(1);
  const [copyBad, inPlace, copyListAttributes] = SCRUB_CASES.map(
    ([, label]) => (scrubbed.get(label) as ParsedBundle[])[0] as ParsedBundle,
  ) as [ParsedBundle, ParsedBundle, ParsedBundle];
  // A copy with one bad field: the copy is sent, the bad field (signatures = 5) left out.
  expect((copyBad.request as Request).summary).toBe('[R]');
  expect((copyBad.request as Request).signatures).toBeUndefined();
  expect(reasonOf(copyBad)).toBe('[R]');
  // In place, the crash and the summary of the wrong type: the default summary and the MINIMAL crash, exactly (round 17: nothing of the
  // original, whose frames a handler may have scrubbed in place; round 18: the constant marker frame).
  expect((inPlace.request as Request).summary).toBe('Error');
  expect(exceptionOf(inPlace)).toEqual(MINIMAL_EXCEPTION);
  // A copy whose attributes are a list: sent, scrubbed, with no report attributes in the manifest.
  expect((copyListAttributes.request as Request).summary).toBe('[R]');
  expect(reasonOf(copyListAttributes)).toBe('[R]');
  expect(JSON.stringify(readJson(copyListAttributes, 'manifest.json'))).not.toContain('[R]');

  const rest = bundles.filter((b) => !SCRUB_CASES.some(([, label]) => labelsOf(b).includes(label)));
  const content = BEFORE_CASES.filter(([, sent, kind]) => sent && kind === 'content').map(
    ([message]) => message as string,
  );
  const minimal = BEFORE_CASES.filter(([, sent, kind]) => sent && kind === 'minimal').length;
  expect(
    rest
      .map(reasonOf)
      .filter((r) => r !== undefined)
      .sort(),
  ).toEqual([...content].sort());
  // A minimal report: the SDK's defaults and the MINIMAL crash, exactly (nothing of the original's names or frames, which the handler may
  // have scrubbed before it broke the request; the constant marker frame).
  const bare = rest.filter((b) => reasonOf(b) === undefined);
  expect(bare).toHaveLength(minimal);
  for (const bundle of bare) {
    expect((bundle.request as Request).summary).toBe('Error');
    expect(exceptionOf(bundle)).toEqual(MINIMAL_EXCEPTION);
  }
  const thrown = rest.find((b) => reasonOf(b) === 'e2e before throws') as ParsedBundle;
  expect(labelsOf(thrown)).toContain('half-scrubbed');

  // Told once per misbehaving handler (the veto is not one), a throw twice (round 14: the throw itself, then what was sent): the promise,
  // and every return that is not a request (undefined, {}, an array, the deleted report, and the three scrub cases).
  expect(told, JSON.stringify(told)).toHaveLength(10);
  expect(told.filter((e) => e.includes('e2e scrubber bug'))).toHaveLength(1);
  expect(told.filter((e) => e.includes('ReportHandler.before threw'))).toHaveLength(1);
  expect(told.filter((e) => e.includes('ReportHandler.before returned a promise'))).toHaveLength(1);
  expect(
    told.filter((e) => e.includes('ReportHandler.before must return the request')),
  ).toHaveLength(7);
}
