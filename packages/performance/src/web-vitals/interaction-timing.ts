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
