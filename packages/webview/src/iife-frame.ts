// The IIFE entry of the SUB-FRAME script: `BugseeWebViewFrame.launch(options?)`.
// Hosts inject the full bundle (`bugsee-webview.iife.js`) into the TOP frame only and this much smaller script into every
// other frame: cross-origin frames (ads, OAuth, payment) then parse only the masking, not the SDK. Same masking code as the
// full bundle's sub-frame path (composer + source + shadow-root tracker); it carries no client, bridge or capture.
export { launchFrame as launch, VERSION } from './frame';

import { getShadowTracker } from './shadow-roots';

// Document start: wrap `attachShadow` NOW, as the script is evaluated (see iife.ts).
getShadowTracker();
