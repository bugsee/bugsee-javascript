// @bugsee/web-adapter — shared plumbing for the web framework adapters.
export type { Bugsee } from '@bugsee/browser';
// The app-recovery-path seam (#697): the call-site stack is taken at the hook, the report filed once the app's handler settles.
export { captureCallSiteStack } from '@bugsee/core';
export type { PerformanceApi } from '@bugsee/performance';
// `settleThenReport` is @internal (shared by the adapters; not public API; see its definition in @bugsee/util).
// Re-exported so every render-span integration (React Profiler / Vue mixin / Angular tracker / Svelte
// init-span) resolves `performance.timeOrigin` through the ONE policy, instead of each restating its own
// `?? 0` (which admits NaN and a same-clock-in-1970 timeOrigin, mis-anchoring a span nested inside a
// real-epoch transaction) — see `@bugsee/util`'s `resolveTimeOrigin` for the full reasoning.
// `readCallerOptions`: the one guarded read of an application-supplied options argument (round 20), for every adapter entry.
export { readCallerOptions, resolveTimeOrigin, settleThenReport } from '@bugsee/util';
export {
  type AdapterClientOptions,
  type AdapterMechanism,
  detectsWindowRejections,
  getPerformanceApi,
  guarded,
  hasClientOrPendingLaunch,
  isErrorLike,
  isObtainableViewName,
  neverThrow,
  plainRejectionValue,
  type ReportErrorOptions,
  type RouteNamingOptions,
  rejectionLabel,
  rejectionOf,
  reportError,
  resolveClient,
  runWithClient,
  setRouteName,
  setViewName,
  unlocatedRejectionLine,
} from './adapter';
export {
  RENDER_DURATION_ATTRIBUTE,
  RENDER_PHASE_ATTRIBUTE,
  RENDER_SPAN_OP,
  type RenderSpanInput,
  recordRenderSpan,
} from './render-span';
