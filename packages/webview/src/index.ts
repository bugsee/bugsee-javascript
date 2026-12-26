// @bugsee/webview — the advanced JS SDK for embedded native WebViews (Android-first).
// It reuses @bugsee/browser capture but swaps the CaptureStore for a
// HostBridgeCaptureStore that streams each entry across the WebView boundary to the hosting native Bugsee SDK
// (native is the ring buffer + the bundler). `launch(appToken, options)` returns the started client; it opens a
// `hello` handshake, streams console→log + network capture across the bridge, and exposes `__bugsee_bridge`
// for native→JS control (incl. a synchronous secure-area `snapshot()` pull). Obscuring (secure-area pixel
// masking rects) is built in so the advanced SDK fully replaces the legacy masking script. Redaction provenance,
// the IIFE build + the e2e conformance harness land in later slices.

// API parity with the umbrella entries: the same VALUE surface, thin re-exports, EXCEPT
// `getStatus` and `relaunch`, deliberately absent here. In a WebView the process carrier holds only a
// resolver-only FACADE of the client (see launch.ts: native, not the page, is the owner of the session), which
// has no status to read and no remembered launch to re-run, so a process-level `getStatus()` would throw and
// `relaunch()` could never find a token. Use the launched client's own `getStatus()`.
export { type DefaultNetworkSanitizer, getDefaultNetworkSanitizer } from '@bugsee/capture';
export {
  addReportAttachment,
  BugseeStatus,
  LifecycleEvents,
  type LifecycleEventsListener,
  type LifecycleEventType,
  type ReportAttachmentInput,
} from '@bugsee/core';
export {
  createHostBridge,
  DEFAULT_MAX_BUFFER,
  type EndableHostBridge,
  type HeldRowsOverflow,
  type HostBridge,
  type HostBridgeTransport,
  type StaleRowsDropped,
} from './host-bridge';
export {
  createHostBridgeCaptureStore,
  type HostBridgeCaptureStoreOptions,
} from './host-bridge-capture-store';
export {
  type BridgeControl,
  type BridgeControlConfig,
  createBridgeControl,
} from './host-bridge-control';
export type { LatePortRejected } from './late-port';
export { type Bugsee, type BugseeWebViewLaunchOptions, launch, launchWithSeams } from './launch';
export {
  createObscuringChannel,
  type ObscuringChannel,
  type ObscuringChannelOptions,
} from './obscuring-channel';
export {
  type ComposerDocument,
  type ComposerWindow,
  createObscuringComposer,
  type ObscuringComposer,
} from './obscuring-composer';
export {
  collectSecureAreas,
  createObscuringSource,
  type MutationObserverCtor,
  type ObscuringSource,
  type SecureDocument,
  type SecureWindow,
} from './obscuring-source';
export {
  type BatchMessage,
  type BridgeMessageKind,
  type ByeMessage,
  batchMessage,
  byeMessage,
  type ControlConfig,
  type ControlMessage,
  type EntryMessage,
  encode,
  entryMessage,
  type FrameMessage,
  frameMessage,
  type HelloMessage,
  helloMessage,
  PROTOCOL_VERSION,
  parseControl,
  type ReportMessage,
  reportMessage,
  type SecureArea,
  type SecureMessage,
  secureMessage,
  type TraceRef,
} from './protocol';
export {
  createRedactionProvenance,
  type RedactionProvenance,
} from './redaction-provenance';
export {
  createWebViewReportPipeline,
  type WebViewReportPipeline,
  type WebViewReportPipelineOptions,
} from './webview-report-pipeline';
