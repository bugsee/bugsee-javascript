import { describe, expect, it } from 'vitest';
import { inpSubParts } from './interaction-timing';

const e = (startTime: number, duration: number, processingStart?: number, processingEnd?: number) =>
  ({
    name: 'click',
    entryType: 'event',
    startTime,
    duration,
    ...(processingStart !== undefined ? { processingStart } : {}),
    ...(processingEnd !== undefined ? { processingEnd } : {}),
  }) as never;

describe('inpSubParts', () => {
  it('aggregates every entry of the interaction (handler time of the later click is processing, not presentation)', () => {
    // pointerdown 100..250 handlers 110-120; click 140..250 handlers 150-230 → input 10, processing 120, presentation 20
    expect(inpSubParts([e(100, 150, 110, 120), e(140, 110, 150, 230)])).toEqual({
      inputDelay: 10,
      processingDuration: 120,
      presentationDelay: 20,
    });
  });

  it('is undefined for no entries or entries without processing timestamps', () => {
    expect(inpSubParts([])).toBeUndefined();
    expect(inpSubParts([e(0, 50)])).toBeUndefined();
  });
});
