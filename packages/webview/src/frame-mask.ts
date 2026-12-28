// The sub-frame script that ONLY masks (#927), for a host that takes no capture in frames: the masking of `frame-launch.ts` and
// none of the capture code, so every frame parses and keeps less. A host that may turn capture on has to inject `frame.ts`'s
// script from the start.
import { neverThrow } from '@bugsee/core';
import {
  type BugseeWebViewFrame,
  type BugseeWebViewFrameOptions,
  type BugseeWebViewFrameSeams,
  type FrameCaptureHook,
  launchMaskingFrame,
  pageSeams,
} from './frame-launch';

export { VERSION } from './frame-launch';

const refuseCapture: FrameCaptureHook = (seams, _repeat, onError) => {
  if (seams.capture !== undefined) {
    neverThrow(
      () =>
        onError?.(
          new Error(
            'BugseeWebViewFrame.launch: this script only masks, so `capture` is ignored; inject bugsee-webview-frame.iife.js to capture',
          ),
        ),
      undefined,
    );
  }
  return undefined;
};

export function launchFrameMaskWithSeams(seams: BugseeWebViewFrameSeams = {}): BugseeWebViewFrame {
  return launchMaskingFrame(seams, { startCapture: refuseCapture, repeatNote: '' });
}

/** The page-reachable `BugseeWebViewFrame.launch` of the masking-only script. */
export function launchFrameMask(options: BugseeWebViewFrameOptions = {}): BugseeWebViewFrame {
  return launchFrameMaskWithSeams(pageSeams(options));
}
