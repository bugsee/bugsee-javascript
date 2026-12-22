import type { ReportMarker } from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import {
  isTerminationMarker,
  TERMINATION_PROBABLE,
  terminationRecordIds,
} from './termination-records';

describe('isTerminationMarker / terminationRecordIds', () => {
  const marker = (attributes: unknown, id = 'm'): ReportMarker =>
    ({
      generation: 1,
      request: { id, source: { type: 'crash' }, report: { attributes } },
      attributes: {},
      userIdentifier: null,
    }) as unknown as ReportMarker;

  it('recognises a termination record by its flag, and nothing else', () => {
    expect(isTerminationMarker(marker({ [TERMINATION_PROBABLE]: true }))).toBe(true);
    expect(isTerminationMarker(marker({ [TERMINATION_PROBABLE]: 'yes' }))).toBe(false);
    expect(isTerminationMarker(marker({}))).toBe(false);
    expect(isTerminationMarker(marker(undefined))).toBe(false);
    expect(isTerminationMarker({} as ReportMarker)).toBe(false); // untrusted JSON: no request at all
  });

  it("lists the ids of a store's termination records, not its incidents", () => {
    const list = () => [
      marker({ [TERMINATION_PROBABLE]: true }, 'a'),
      marker({}, 'incident'),
      marker({ [TERMINATION_PROBABLE]: true }, 'b'),
    ];
    expect([...terminationRecordIds({ list })].sort()).toEqual(['a', 'b']);
  });
});
