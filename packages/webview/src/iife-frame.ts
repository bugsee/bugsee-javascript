// The IIFE entry of the SUB-FRAME script: `BugseeWebViewFrame.launch(options?)`.
// Hosts inject the full bundle (`bugsee-webview.iife.js`) into the TOP frame only and this much smaller script into every
// other frame: cross-origin frames (ads, OAuth, payment) then parse only the masking, not the SDK. Same masking code as the
// full bundle's sub-frame path (composer + source + shadow-root tracker); it carries no client, bridge or capture.
export { launchFrame as launch, VERSION } from './frame';

import { deferSdkProbes } from '@bugsee/core';
import { getShadowTracker } from './shadow-roots';

// This script never builds a crash, so it takes no wrapper stack probe up front (#922): another copy of the SDK in this frame takes them
// if it builds one.
deferSdkProbes();

// Document start: wrap `attachShadow` NOW, as the script is evaluated (see iife.ts).
getShadowTracker();
