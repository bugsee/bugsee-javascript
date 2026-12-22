import type { ReportMarker } from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import {
  isTerminationMarker,
  TERMINATION_ORIGIN,
  terminationRecordIds,
} from './termination-records';

const marker = (source: unknown, id = 'm', attributes: unknown = {}): ReportMarker =>
  ({
    generation: 1,
    request: { id, source, report: { attributes } },
    attributes: {},
    userIdentifier: null,
  }) as unknown as ReportMarker;

describe('isTerminationMarker / terminationRecordIds', () => {
  it('recognises a termination record by the SDK-written source origin, and nothing else', () => {
    expect(isTerminationMarker(marker({ type: 'crash', origin: TERMINATION_ORIGIN }))).toBe(true);
    expect(isTerminationMarker(marker({ type: 'crash', origin: 'window.onerror' }))).toBe(false);
    expect(isTerminationMarker(marker({ type: 'crash' }))).toBe(false);
    expect(isTerminationMarker({} as ReportMarker)).toBe(false); // untrusted JSON: no request at all
  });

  it('an application report attribute cannot make an incident look like a record', () => {
    expect(isTerminationMarker(marker({ type: 'crash' }, 'm', { exit_probable: true }))).toBe(
      false,
    );
  });

  it("lists the ids of a store's termination records, not its incidents", () => {
    const record = { type: 'crash', origin: TERMINATION_ORIGIN };
    const list = () => [
      marker(record, 'a'),
      marker({ type: 'crash' }, 'incident'),
      marker(record, 'b'),
    ];
    expect([...terminationRecordIds({ list })].sort()).toEqual(['a', 'b']);
  });
});
