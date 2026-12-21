import {
  aggregateInteractionTiming,
  computeInteractionSubParts,
  type InteractionSubParts,
} from '@bugsee/util';
import type { PerformanceEntryLike } from './env';

/** The sub-parts of an INP interaction (all of its entries, see `aggregateInteractionTiming`). */
export function inpSubParts(
  entries: readonly PerformanceEntryLike[],
): InteractionSubParts | undefined {
  const timing = aggregateInteractionTiming(entries);
  return timing === undefined ? undefined : computeInteractionSubParts(timing);
}

/** The processing window (`processingStart`..`processingEnd`) of an INP interaction, for matching a LoAF frame. */
export function inpProcessingWindow(
  entries: readonly PerformanceEntryLike[],
): { start: number; end: number } | undefined {
  const t = aggregateInteractionTiming(entries);
  if (t === undefined) return undefined;
  return { start: t.processingStart as number, end: t.processingEnd as number }; // aggregate always carries all four
}
