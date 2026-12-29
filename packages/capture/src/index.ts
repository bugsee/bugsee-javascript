// @bugsee/capture — cross-runtime capture sources + runtime-agnostic providers. Universal interceptors (console/fetch/…) own a global hook and emit to a core hub; the
// runtime-agnostic CaptureProviders consume those hubs. Platform packages compose this and add only
// their runtime-specific sources (XHR, node:http, error/rejection globals).

export {
  type AsyncOrigin,
  type AsyncOriginRecorder,
  type InstallAsyncOriginsOptions,
  installAsyncOrigins,
} from './async-origin';
export {
  type AsyncOriginReporting,
  createAsyncOriginEnricher,
  createAsyncOriginReporting,
  describeOriginTarget,
} from './async-origin-report';
export {
  ASYNC_ORIGIN_EXTRAS,
  ASYNC_ORIGIN_TABLE,
  type AsyncOriginMode,
  type AsyncOriginRow,
  rowTargets,
} from './async-origin-table';
export { type CaptureStateName, CaptureStateProducer } from './capture-state-producer';
// `absolutizeUrl`/`resolveBaseUrl`/`UrlBaseGlobals` (./absolutize-url) are an internal helper of
// network-provider.ts (imported directly, not via this barrel) — no external consumer, not re-exported
export {
  type ConsoleInterceptorOptions,
  type ConsoleStageMap,
  createConsoleInterceptor,
  formatConsoleArgs,
} from './console-interceptor';
export * from './deferred-writes';
export { sanitizeDetectorUrl } from './detector-url-sanitizer';
export {
  createFetchInterceptor,
  type FetchInterceptorOptions,
  type FetchTarget,
} from './fetch-interceptor';
export {
  createHttpErrorDetectionProvider,
  type HttpErrorProviderOptions,
} from './http-error-provider';
// `InputSource`/`InputProviderOptions` (./input-provider) are structural-typing helpers with no external
// consumer — callers pass a value that satisfies `InputSource` (e.g. browser's `BrowserInputSource`)
// without ever naming the type, and no caller passes provider options. Not re-exported.
// `createInputProvider`/`InputEventDetail` ARE genuinely cross-package (browser + webview both consume
// them) and stay.
export { createInputProvider, type InputEventDetail } from './input-provider';
export {
  type InstallNetworkCaptureOptions,
  installNetworkCapture,
  type NetworkCapture,
  type ResourceTimingCapture,
} from './install-network-capture';
export { createLogCaptureProvider } from './log-provider';
export { createNetworkInterceptor } from './network-interceptor';
export {
  createNetworkCaptureProvider,
  createNetworkSourceProvider,
  type DefaultNetworkSanitizer,
  getDefaultNetworkSanitizer,
  type NetworkSource,
} from './network-provider';
export {
  installRejectionOrigins,
  mergeOriginRecorders,
  type RejectionOriginOptions,
} from './rejection-origin';
export {
  createRequestDecoratorRegistry,
  type OutgoingRequest,
  type RequestDecoratable,
  type RequestDecorator,
  type RequestDecoratorRegistry,
} from './request-decorator';
export {
  type ResourceTimingInstallInput,
  resolveResourceTimingInstall,
} from './resource-timing-options';
export {
  createResourceTimingSource,
  defaultResourceTimingEnv,
  isResourceTimingSupported,
  type ResourceTimingEnv,
  type ResourceTimingSource,
  type ResourceTimingSourceOptions,
  resourceRowsPerSecond,
} from './resource-timing-source';
export { ScreenProducer, type ScreenSource } from './screen-producer';
export { sanitizeServerText } from './server-text';
// `createSendBeaconInterceptor`/`SendBeaconInterceptorOptions`/`SendBeaconTarget` (./send-beacon-interceptor)
// are wired internally by install-network-capture.ts (imported directly, not via this barrel) — every
// platform reaches sendBeacon capture only through `installNetworkCapture()`, never by constructing the
// interceptor itself. No external consumer, not re-exported.
export {
  createSseInterceptor,
  type SseInterceptorOptions,
  type SseTarget,
} from './sse-interceptor';
export {
  createSystemEventsProvider,
  type SystemEvent,
  type SystemEventSource,
  type SystemEventsProviderOptions,
} from './system-events-provider';
export {
  createSystemTracesProvider,
  deriveRefreshMs,
  type SystemTracesProviderOptions,
  type TraceSample,
  withoutTraceNames,
} from './system-traces-provider';
export {
  type TraceEmitOptions,
  type TraceProducer,
  TraceProducerBase,
  type TraceSink,
} from './trace-producer';
export {
  createTraceSuppression,
  isTraceSuppression,
  sanitizeTraceNames,
  type TraceSuppression,
  WEBVIEW_HOST_OWNED_TRACES,
} from './trace-suppression';
export {
  createTraceparentDecorator,
  type ParsedTraceparent,
  type PropagationTarget,
  parseTraceparent,
  type TraceContextSource,
  type TraceparentDecoratorOptions,
  type UrlPatternInitLike,
  type UrlPatternLike,
} from './traceparent';
export {
  type BugseeTraceState,
  decodeBugseeState,
  encodeBugseeState,
  parseTracestate,
  serializeTracestate,
  setTracestateEntry,
  type TracestateEntry,
} from './tracestate';
// `VideoAuxSource`/`VideoAuxProviderOptions` are structural-typing helpers with no external consumer,
// like `InputSource` above. `createVideoAuxProvider`/`VideoAuxEventDetail` are consumed by the browser
// tier, which owns the DOM source that feeds them.
export { createVideoAuxProvider, type VideoAuxEventDetail } from './video-aux-provider';
export {
  createWebSocketInterceptor,
  type WebSocketInterceptorOptions,
  type WebSocketTarget,
} from './web-socket-interceptor';
export {
  createWebTransportInterceptor,
  type WebTransportInterceptorOptions,
  type WebTransportTarget,
} from './web-transport-interceptor';
export {
  createXhrInterceptor,
  type XhrInterceptorOptions,
  type XhrTarget,
} from './xhr-interceptor';
