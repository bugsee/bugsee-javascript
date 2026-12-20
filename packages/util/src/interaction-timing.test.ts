import { describe, expect, it } from 'vitest';
import { aggregateInteractionTiming, computeInteractionSubParts } from './interaction-timing';

const w = (startTime: number, processingStart: number, processingEnd: number, endTime: number) => ({
  startTime,
  processingStart,
  processingEnd,
  endTime,
});
const ev = (
  startTime: number,
  duration: number,
  processingStart: number,
  processingEnd: number,
) => ({
  startTime,
  duration,
  processingStart,
  processingEnd,
});

describe('computeInteractionSubParts', () => {
  it('splits a consistent window into input delay / processing / presentation', () => {
    expect(computeInteractionSubParts(w(100, 110, 190, 220))).toEqual({
      inputDelay: 10,
      processingDuration: 80,
      presentationDelay: 30,
    });
  });

  it('allows zero-length parts', () => {
    expect(computeInteractionSubParts(w(100, 100, 100, 100))).toEqual({
      inputDelay: 0,
      processingDuration: 0,
      presentationDelay: 0,
    });
  });

  it('clamps presentation delay to 0 when the window ends before processingEnd (8ms rounding)', () => {
    expect(computeInteractionSubParts(w(100, 110, 200, 196))).toEqual({
      inputDelay: 10,
      processingDuration: 90,
      presentationDelay: 0,
    });
  });

  it('clamps input delay to 0 when processingStart precedes startTime', () => {
    expect(computeInteractionSubParts(w(100, 90, 150, 200))).toEqual({
      inputDelay: 0,
      processingDuration: 50,
      presentationDelay: 50,
    });
  });

  it('clamps processing to 0 when processingEnd precedes processingStart; presentation from the clamped end', () => {
    expect(computeInteractionSubParts(w(100, 140, 120, 200))).toEqual({
      inputDelay: 40,
      processingDuration: 0,
      presentationDelay: 60,
    });
  });

  it('never returns a negative part for fully inconsistent values', () => {
    expect(computeInteractionSubParts(w(100, 10, 5, 50))).toEqual({
      inputDelay: 0,
      processingDuration: 0,
      presentationDelay: 0,
    });
  });

  it.each([
    ['startTime', { startTime: undefined }],
    ['endTime', { endTime: undefined }],
    ['processingStart', { processingStart: undefined }],
    ['processingEnd', { processingEnd: undefined }],
    ['startTime NaN', { startTime: Number.NaN }],
    ['endTime Infinity', { endTime: Number.POSITIVE_INFINITY }],
    ['processingStart NaN', { processingStart: Number.NaN }],
    ['processingEnd Infinity', { processingEnd: Number.POSITIVE_INFINITY }],
  ])('returns undefined when %s is unusable', (_label, over) => {
    expect(computeInteractionSubParts({ ...w(100, 110, 190, 220), ...over })).toBeUndefined();
  });
});

describe('aggregateInteractionTiming', () => {
  it('a single entry maps to its own window', () => {
    expect(aggregateInteractionTiming([ev(100, 120, 130, 190)])).toEqual(w(100, 130, 190, 220));
  });

  it('spans earliest start / earliest processingStart / latest processingEnd / latest end', () => {
    // pointerdown (short handler) then click (long handler): processing covers both.
    expect(
      aggregateInteractionTiming([
        ev(100, 150, 110, 120),
        ev(140, 110, 150, 230),
        ev(120, 90, 125, 130),
      ]),
    ).toEqual(w(100, 110, 230, 250));
  });

  it('does not merge entries painted by a different frame (the hold between keydown and keyup)', () => {
    // keydown 0..64 handlers 2-50; keyup 200..248 handlers 202-210 → only the longest (keydown) frame counts.
    expect(aggregateInteractionTiming([ev(0, 64, 2, 50), ev(200, 48, 202, 210)])).toEqual(
      w(0, 2, 50, 64),
    );
  });

  it('merges entries whose end is within 8ms of the anchor, on either side, but not beyond', () => {
    const anchor = ev(100, 150, 110, 120); // ends 250
    expect(aggregateInteractionTiming([anchor, ev(140, 118, 150, 230)])).toEqual(
      w(100, 110, 230, 258),
    ); // +8 in
    expect(aggregateInteractionTiming([anchor, ev(140, 119, 150, 230)])).toEqual(
      w(100, 110, 120, 250),
    ); // +9 out
    expect(aggregateInteractionTiming([anchor, ev(140, 102, 150, 230)])).toEqual(
      w(100, 110, 230, 250),
    ); // -8 in
    expect(aggregateInteractionTiming([anchor, ev(140, 101, 150, 230)])).toEqual(
      w(100, 110, 120, 250),
    ); // -9 out
  });

  it('anchors on the first of equally long entries', () => {
    expect(aggregateInteractionTiming([ev(0, 100, 5, 10), ev(300, 100, 305, 310)])).toEqual(
      w(0, 5, 10, 100),
    );
  });

  it('skips entries with unusable timestamps; none usable → undefined', () => {
    expect(
      aggregateInteractionTiming([{ startTime: 1, duration: 5 }, ev(100, 120, 130, 190)]),
    ).toEqual(w(100, 130, 190, 220));
    expect(aggregateInteractionTiming([ev(Number.NaN, 1, 1, 1)])).toBeUndefined();
    expect(
      aggregateInteractionTiming([{ startTime: 1, duration: 5, processingStart: 2 }]),
    ).toBeUndefined();
    expect(aggregateInteractionTiming([])).toBeUndefined();
  });

  it('each field is individually validated', () => {
    for (const k of ['startTime', 'duration', 'processingStart', 'processingEnd'] as const) {
      expect(aggregateInteractionTiming([{ ...ev(1, 2, 3, 4), [k]: Number.NaN }])).toBeUndefined();
    }
  });
});
