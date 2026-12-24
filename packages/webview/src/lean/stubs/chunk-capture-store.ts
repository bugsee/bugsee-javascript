import { leanUnavailable } from '../unavailable';

// The ring/part capture store behind the memory and file stores: the WebView always passes its own streaming
// `captureStore` to the client, so neither default store is ever built.
export const createChunkCaptureStore = (): never =>
  leanUnavailable('chunk-capture-store', 'createChunkCaptureStore');
