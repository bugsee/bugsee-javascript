import { MathMax, MathMin, NumberIsFinite } from './intrinsics';

// Split one Event Timing interaction into the three INP sub-parts (web-vitals attribution naming):
//   inputDelay        = processingStart − startTime              (main thread busy before the handlers ran)
//   processingDuration = processingEnd − processingStart          (the handlers themselves)
//   presentationDelay = endTime − processingEnd                  (rendering/paint after the handlers)
// All three are clamped to >= 0: `duration` is rounded to 8 ms by the browser and the clocks of an
// inconsistent/synthetic entry may disagree, so a raw difference can go negative. When the entry carries
// no usable processing timestamps (older engines, a non-Event-Timing entry) the split is `undefined` —
// never a fabricated zero.

export interface InteractionSubParts {
  inputDelay: number;
  processingDuration: number;
  presentationDelay: number;
}

/** An interaction's aggregate timing window (ms, one clock): the earliest event start, the latest paint. */
export interface InteractionTimingLike {
  startTime?: number;
  /** When the interaction finished presenting: the latest `startTime + duration` across its entries. */
  endTime?: number;
  /** The earliest `processingStart` across its entries. */
  processingStart?: number;
  /** The latest `processingEnd` across its entries. */
  processingEnd?: number;
}

const isTime = (v: number | undefined): v is number => NumberIsFinite(v);

export function computeInteractionSubParts(
  t: InteractionTimingLike,
): InteractionSubParts | undefined {
  const { startTime, endTime, processingStart, processingEnd } = t;
  if (
    !isTime(startTime) ||
    !isTime(endTime) ||
    !isTime(processingStart) ||
    !isTime(processingEnd)
  ) {
    return undefined;
  }
  const start = MathMax(processingStart, startTime); // handlers cannot begin before the event
  const end = MathMax(processingEnd, start); // nor end before they began
  return {
    inputDelay: start - startTime,
    processingDuration: end - start,
    presentationDelay: MathMax(endTime - end, 0),
  };
}

interface EventTimingFields {
  startTime?: number;
  duration?: number;
  processingStart?: number;
  processingEnd?: number;
}

// `duration` is rounded to 8 ms, so entries presented by the same frame can disagree on their end by up to that.
const SAME_FRAME_TOLERANCE_MS = 8;

const usable = (e: EventTimingFields): e is Required<EventTimingFields> =>
  isTime(e.startTime) && isTime(e.duration) && isTime(e.processingStart) && isTime(e.processingEnd);

/**
 * The timing window of ONE interaction, from its entries (pointerdown / pointerup / click … share an
 * interactionId). The interaction is anchored on its LONGEST entry (the one that defines its latency;
 * the first on a tie) and only entries presented by the SAME frame (end within 8 ms of it) are merged:
 * the window opens at their earliest event, handlers run from the earliest `processingStart` to the
 * latest `processingEnd`, and it ends at the latest `startTime + duration`. Taking one entry alone would
 * book a later event's handler time as presentation delay; merging entries of different frames (keydown
 * … keyup) would book the user's hold time as processing. Entries with unusable timestamps are skipped;
 * none usable → `undefined` (never a fabricated zero).
 */
export function aggregateInteractionTiming(
  entries: readonly EventTimingFields[],
): InteractionTimingLike | undefined {
  const candidates = entries.filter(usable);
  let anchor: Required<EventTimingFields> | undefined;
  for (const e of candidates) {
    if (anchor === undefined || e.duration > anchor.duration) anchor = e;
  }
  if (anchor === undefined) return undefined;
  const anchorEnd = anchor.startTime + anchor.duration;
  let agg: Required<InteractionTimingLike> = {
    startTime: anchor.startTime,
    endTime: anchorEnd,
    processingStart: anchor.processingStart,
    processingEnd: anchor.processingEnd,
  };
  for (const e of candidates) {
    const end = e.startTime + e.duration;
    if (
      e === anchor ||
      end < anchorEnd - SAME_FRAME_TOLERANCE_MS ||
      end > anchorEnd + SAME_FRAME_TOLERANCE_MS
    )
      continue;
    agg = {
      startTime: MathMin(agg.startTime, e.startTime),
      endTime: MathMax(agg.endTime, end),
      processingStart: MathMin(agg.processingStart, e.processingStart),
      processingEnd: MathMax(agg.processingEnd, e.processingEnd),
    };
  }
  return agg;
}
