// The IIFE entry of the masking-only SUB-FRAME script (#927): the same global and the same `launch` as `iife-frame.ts`, without
// the capture code.
export { launchFrameMask as launch, VERSION } from './frame-mask';

import { bootFrame } from './frame-boot';

bootFrame();
