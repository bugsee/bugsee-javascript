import { MathMax } from '@bugsee/util';
import type { LoafSummary } from './long-animation-frames';

// Ties the INP interaction to the Long Animation Frame that blocked it (engines without LoAF deliver no frames, so no link).
// Match = the interaction's PROCESSING window (processingStart..processingEnd) overlaps the frame window; exactly
// one overlapping frame attaches its already-sanitized, already-capped scripts, zero or several attach nothing
// (ambiguous, as the resource matcher does). The INP value may finalize before or after the frame entries arrive, so
// both sides call `refresh`; only a small ring of recent frames is kept, never the raw entries.

export const MAX_RECENT_LOAFS = 32;

export interface InpProcessingWindow {
  readonly start: number;
  readonly end: number;
}

export interface InpLoafLink {
  /** The current INP interaction's processing window; `undefined` (none usable) clears the link. */
  setInteraction(window: InpProcessingWindow | undefined): void;
  addFrame(frame: LoafSummary): void;
}

export function createInpLoafLink(
  stamp: (scripts: readonly Record<string, unknown>[] | undefined) => void,
): InpLoafLink {
  const frames: LoafSummary[] = [];
  let window: InpProcessingWindow | undefined;
  // The window may have matched a frame already dropped from the ring: unknowable, so attach nothing rather than a
  // wrongly-unique survivor.
  let blind = false;
  // Latest end among frames pushed out of the ring.
  let evictedUpTo = Number.NEGATIVE_INFINITY;
  let stamped: readonly Record<string, unknown>[] | undefined;

  const refresh = (force: boolean): void => {
    let match: LoafSummary | undefined;
    let ambiguous = false;
    let anyOverlap = false;
    if (window !== undefined && !blind) {
      for (const f of frames) {
        if (f.startTime < window.end && window.start < f.endTime) {
          anyOverlap = true;
          if (match !== undefined) ambiguous = true;
          match = f;
        }
      }
    }
    const scripts =
      match !== undefined && !ambiguous && match.scripts.length > 0 ? match.scripts : undefined;
    // A link already made outlives its frame leaving the ring (nothing overlaps any more: that is not a mismatch).
    if (!force && !anyOverlap && stamped !== undefined) return;
    // Frames keep arriving all session; re-stamp only when the linked frame changed (a new interaction always stamps).
    if (!force && scripts === stamped) return;
    stamped = scripts;
    stamp(scripts);
  };

  return {
    setInteraction(w) {
      // The same window again (the finalize re-derive) changes nothing: keep an established link whose frame left the ring.
      if (
        w !== undefined &&
        window !== undefined &&
        w.start === window.start &&
        w.end === window.end
      )
        return;
      window = w;
      blind = w !== undefined && w.start < evictedUpTo;
      refresh(true);
    },
    addFrame(frame) {
      frames.push(frame);
      if (frames.length > MAX_RECENT_LOAFS) {
        const dropped = frames.shift() as LoafSummary;
        evictedUpTo = MathMax(evictedUpTo, dropped.endTime);
        // Once a frame that reached the window is gone, the window can no longer be judged (a lone survivor would be a
        // wrong "unique" match). An established link is kept regardless: `refresh` never clears it for lack of overlap.
        if (window !== undefined && window.start < dropped.endTime) blind = true;
      }
      refresh(false);
    },
  };
}
