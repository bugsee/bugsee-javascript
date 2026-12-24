import { leanUnavailable } from '../unavailable';

// Rebuilding a bundle from a persisted capture: the WebView persists nothing, so there is nothing to recover.
export const assembleFromSnapshot = (): never =>
  leanUnavailable('recovered-bundle', 'assembleFromSnapshot');
export const enqueueOwningBody = (): never =>
  leanUnavailable('recovered-bundle', 'enqueueOwningBody');
