import type { recordOptions } from 'rrweb';
import type { eventWithTime, listenerHandler } from '@rrweb/types';

/**
 * Bugsee-hardened rrweb record function (record path only; the replay player is tree-shaken out).
 * Adds `maskAttributeFn` to the standard record options for fail-closed attribute-value masking (it receives every
 * attribute, URL and `style` attributes included, already made absolute: fork P19), and the fork's
 * opt-in performance options (`mutationStorm`, `sliceSnapshot`, `sliceMutations`, `moveInPlace`; see the fork's
 * BUGSEE_PORT.md, P9-P16).
 */
export declare function record<T = eventWithTime>(
  options?: recordOptions<T> & {
    maskAttributeFn?: (key: string, value: string, element: HTMLElement) => string;
    maskAllText?: boolean;
    unmaskTextClass?: string | RegExp | null;
    unmaskTextSelector?: string | null;
    unblockSelector?: string | null;
    unmaskInputSelector?: string | null;
    mutationStorm?: {
      snapshot?: false | { ratio?: number; minNodes?: number; minIntervalMs?: number };
      coalesce?: false | { nodesPerSecond?: number; windowMs?: number };
    };
    sliceSnapshot?: { budgetMs?: number; maxDurationMs?: number };
    sliceMutations?: { budgetMs?: number; afterFrameMinNodes?: number };
    moveInPlace?: boolean;
  },
): listenerHandler | undefined;

export declare namespace record {
  /**
   * Bugsee P17: emit now, in full, every mutation batch the recorder holds for a later task (sliced, waiting for the next
   * frame, coalesced); the interactions that waited for it follow. Recording goes on. What a sliced snapshot in progress
   * holds is not emitted. A no-op when not recording.
   */
  function flush(): void;
  /**
   * Bugsee P26: the main-thread time (ms) the recorder spent on the last full snapshot: every slice of a sliced pass, its
   * revalidation and its Meta (the sink's handling of the Meta included), without the time yielded between slices. Set
   * right before the FullSnapshot reaches `emit`, so a sink reads it there. `undefined` before the first snapshot, after a
   * failed pass and once recording stopped.
   */
  function lastSnapshotCost(): number | undefined;
}
