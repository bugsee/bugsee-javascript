// @bugsee/rrweb — the single, SWAPPABLE rrweb import point for @bugsee/replay (+ @bugsee/replay-canvas).
//
// The RECORD path comes from the Bugsee-hardened rrweb fork via `@bugsee/rrweb-record` — a prebuilt,
// record-only bundle with the replay player tree-shaken out (~60 KB gzip with the Bugsee line). It is a BUILD-time
// dependency that tsup inlines into this package's dist: as a runtime dependency it was a git ref on
// a private repository, which no customer can install. Swapping the source touches ONLY this file —
// @bugsee/replay stays untouched. The record bundle (labelled 2.4.2) lives in vendor/rrweb-record until bugsee/rrweb
// has a bugsee-dist branch.
//
// The event/option TYPES still come from the published rrweb/@rrweb/types type surface (they match the
// fork's API); `recordOptions` is augmented locally with the fork-only `maskAttributeFn`. Type-only
// imports are erased — no bundle cost.
import type { WorkerScriptURLPolicy } from '@bugsee/rrweb-record';
import type { recordOptions as BaseRecordOptions } from 'rrweb';

// The record function (value) — the Bugsee-hardened fork build.
export { record } from '@bugsee/rrweb-record';
// The core event + handle types.
// `EventType` is an enum; the d.ts inliner (tsup `dts.resolve`) promotes the re-export to a VALUE export,
// which the JS does not have — build/type-only-enum-export.ts rewrites it back to type-only after the build.
export type { EventType, eventWithTime, listenerHandler } from '@rrweb/types';
export type { WorkerScriptURLPolicy };

// Fail-closed attribute-value masker (fork-only): redacts attribute values (placeholder/title/aria-label/
// value) that would otherwise leak into a recording.
export type MaskAttributeFn = (key: string, value: string, element: HTMLElement) => string;

// The record options type — carries the masking/blocking surface (`maskAllInputs`/`blockClass`/
// `maskInputOptions`/`checkoutEveryNms`/`emit`/…) that @bugsee/replay's masking config maps onto,
// augmented with the Bugsee fork's privacy options:
//   • `maskAttributeFn` — redact attribute values (since fork P19 URL and `style` attributes too, already absolute);
//   • `maskAllText` + `unmaskTextClass`/`unmaskTextSelector` — mask-everything with per-element opt-out;
//   • `unblockSelector` — un-block specific media; `unmaskInputSelector` — un-mask specific inputs;
// and with its opt-in performance options (BUGSEE_PORT.md in the fork, P9-P16):
//   • `mutationStorm` — a page-sized batch becomes a checkout; a sustained burst is emitted once per window;
//   • `sliceSnapshot` — a full snapshot is serialized in slices of `budgetMs`, emitted whole when done;
//   • `sliceMutations` — a large mutation batch is walked and emitted in parts of `budgetMs`, each applying on its own;
//     with `afterFrameMinNodes`, a batch adding or moving at least that many nodes is serialized after the next frame;
//   • `moveInPlace` — a moved element is recorded as one add of itself, its subtree kept by the replay.
export type MutationStormOptions = {
  snapshot?: false | { ratio?: number; minNodes?: number; minIntervalMs?: number };
  coalesce?: false | { nodesPerSecond?: number; windowMs?: number };
};
export type recordOptions<T = unknown> = BaseRecordOptions<T> & {
  maskAttributeFn?: MaskAttributeFn;
  maskAllText?: boolean;
  unmaskTextClass?: string | RegExp | null;
  unmaskTextSelector?: string | null;
  unblockSelector?: string | null;
  unmaskInputSelector?: string | null;
  mutationStorm?: MutationStormOptions;
  sliceSnapshot?: { budgetMs?: number; maxDurationMs?: number };
  sliceMutations?: { budgetMs?: number; afterFrameMinNodes?: number };
  moveInPlace?: boolean;
  /** Fork P30: Trusted Types policy (or factory) the canvas snapshot worker's URL goes through; see `record.canBuildCanvasWorker`. */
  workerScriptURLPolicy?: WorkerScriptURLPolicy;
};
