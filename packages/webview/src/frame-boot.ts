// What both sub-frame scripts do as they are evaluated. A function the entries CALL: the package is `sideEffects: false`, so a
// bare side-effect import would be dropped from the build.
import { deferSdkProbes } from '@bugsee/core';
import { getShadowTracker } from './shadow-roots';

export function bootFrame(): void {
  // These scripts never build a crash, so they take no wrapper stack probe up front (#922): another copy of the SDK in this frame
  // takes them if it builds one.
  deferSdkProbes();
  // Document start: wrap `attachShadow` NOW, as the script is evaluated (see iife.ts).
  getShadowTracker();
}
