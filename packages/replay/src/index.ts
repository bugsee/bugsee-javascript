// @bugsee/replay — session replay (browser). Lazy-loaded via the `replay` launch option;
// never in the errors-only bundle. Composes a rrweb recorder capture-provider + a ReplayEncoder service.
export { encodeReplay } from './encoder';
export {
  CANVAS_SELECTOR,
  MEDIA_SELECTOR,
  type ReplayMaskingOptions,
  type ResolvedReplayMasking,
  resolveReplayMaskingOptions,
} from './masking';
export {
  type AdaptiveCheckoutOptions,
  type CanvasRecordConfig,
  createReplayCaptureProvider,
  RECORDER_PERFORMANCE,
  type RecorderPerformance,
  type ReplayCaptureProviderOptions,
  type ReplayRecorder,
  type ReplayRecordFn,
} from './recorder';
export {
  canBuildCanvasWorker,
  type RegisterReplayOptions,
  type ReplayClientLike,
  type ReplayFileEncoders,
  type ReplayStreamEncoders,
  registerReplay,
} from './register';
export { createReplayStreamEncoder } from './stream-encoder';
