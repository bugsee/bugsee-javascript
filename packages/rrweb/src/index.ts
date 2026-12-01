// @bugsee/rrweb — the single, SWAPPABLE rrweb import point for @bugsee/replay (+ @bugsee/replay-canvas).
//
// The RECORD path comes from the Bugsee-hardened rrweb fork via `@bugsee/rrweb-record` — a prebuilt,
// record-only bundle with the replay player tree-shaken out (~61 KB gzip on 2.2.2). It is a BUILD-time
// dependency that tsup inlines into this package's dist: as a runtime dependency it was a git ref on
// a private repository, which no customer can install. Swapping the source touches ONLY this file —
// @bugsee/replay stays untouched. The 2.2.2 rebuild lives in vendor/rrweb-record until bugsee/rrweb
// has bugsee-dist-2.2.2 .
//
// The event/option TYPES still come from the published rrweb/@rrweb/types type surface (they match the
// fork's API); `recordOptions` is augmented locally with the fork-only `maskAttributeFn`. Type-only
// imports are erased — no bundle cost.
import type { recordOptions as BaseRecordOptions } from 'rrweb';

// The record function (value) — the Bugsee-hardened fork build.
export { record } from '@bugsee/rrweb-record';

// The core event + handle types.
import type { EventType as RrwebEventType } from '@rrweb/types';

export type { eventWithTime, listenerHandler } from '@rrweb/types';
// An alias + type-only namespace, NOT a `export type { EventType } from`: the d.ts inliner (tsup
// `dts.resolve`) drops the `type` modifier on a re-export of the enum, and the d.ts would then promise a
// runtime `EventType` value the JS does not have. The non-instantiated namespace keeps member access in
// type position (`EventType.FullSnapshot`) working for consumers without emitting any value.
export type EventType = RrwebEventType;
// biome-ignore lint/style/noNamespace: type-only namespace merge (see above)
export declare namespace EventType {
  type DomContentLoaded = RrwebEventType.DomContentLoaded;
  type Load = RrwebEventType.Load;
  type FullSnapshot = RrwebEventType.FullSnapshot;
  type IncrementalSnapshot = RrwebEventType.IncrementalSnapshot;
  type Meta = RrwebEventType.Meta;
  type Custom = RrwebEventType.Custom;
  type Plugin = RrwebEventType.Plugin;
  type Asset = RrwebEventType.Asset;
  type Annotation = RrwebEventType.Annotation;
}

// Fail-closed attribute-value masker (fork-only): redacts attribute values (placeholder/title/aria-label/
// value) that would otherwise leak into a recording.
export type MaskAttributeFn = (key: string, value: string, element: HTMLElement) => string;

// The record options type — carries the masking/blocking surface (`maskAllInputs`/`blockClass`/
// `maskInputOptions`/`checkoutEveryNms`/`emit`/…) that @bugsee/replay's masking config maps onto,
// augmented with the Bugsee fork's privacy options:
//   • `maskAttributeFn` — redact attribute values;
//   • `maskAllText` + `unmaskTextClass`/`unmaskTextSelector` — mask-everything with per-element opt-out;
//   • `unblockSelector` — un-block specific media; `unmaskInputSelector` — un-mask specific inputs.
export type recordOptions<T = unknown> = BaseRecordOptions<T> & {
  maskAttributeFn?: MaskAttributeFn;
  maskAllText?: boolean;
  unmaskTextClass?: string | RegExp | null;
  unmaskTextSelector?: string | null;
  unblockSelector?: string | null;
  unmaskInputSelector?: string | null;
};
