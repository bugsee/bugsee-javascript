// The sub-frame script with NETWORK capture (#828): the masking of `frame-launch.ts` plus `frame-capture.ts`.
import { neverThrow } from '@bugsee/core';
import { parseFrameCapture, startFrameCapture } from './frame-capture';
import {
  type BugseeWebViewFrame,
  type BugseeWebViewFrameOptions,
  type BugseeWebViewFrameSeams,
  type FrameCaptureHook,
  launchMaskingFrame,
  pageSeams,
} from './frame-launch';

export {
  type BugseeWebViewFrame,
  type BugseeWebViewFrameOptions,
  type BugseeWebViewFrameSeams,
  VERSION,
} from './frame-launch';

const startNetworkCapture: FrameCaptureHook = (seams, repeat, onError) => {
  const config = parseFrameCapture(seams.capture, onError);
  return config !== undefined && !repeat
    ? neverThrow(() => (seams.startCapture ?? startFrameCapture)(config, onError), onError)
    : undefined;
};

/** The sub-frame script's launch with the seams honoured. NOT for page-reachable surfaces. */
export function launchFrameWithSeams(seams: BugseeWebViewFrameSeams = {}): BugseeWebViewFrame {
  return launchMaskingFrame(seams, {
    startCapture: startNetworkCapture,
    repeatNote: ': network capture is not started by a second script in this window',
  });
}

/** Launch the sub-frame script (the page-reachable `BugseeWebViewFrame.launch`): see `pageSeams` for what is read. */
export function launchFrame(options: BugseeWebViewFrameOptions = {}): BugseeWebViewFrame {
  return launchFrameWithSeams(pageSeams(options));
}
