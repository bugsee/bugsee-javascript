import { leanUnavailable } from '../unavailable';

// The streaming zip assembler: the WebView never builds a bundle (every report crosses to native as a message), so the
// client's own trigger pipeline, the only caller, is never constructed (`launch()` always passes `triggerPipeline`).
export const assembleBundleStream = (): never =>
  leanUnavailable('bundle-stream-assembler', 'assembleBundleStream');
