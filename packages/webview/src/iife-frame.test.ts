import { describe, expect, it } from 'vitest';
import { launchFrame, VERSION } from './frame';
import * as iife from './iife-frame';

// The sub-frame IIFE entry is the `BugseeWebViewFrame` global. The build (size, boot in a sub-frame) is guarded by the
// e2e `webview-bundle` and `webview-shipped-boot` tests; here the entry's surface is pinned.
describe('iife-frame entry (the BugseeWebViewFrame global surface)', () => {
  it('exposes exactly launch and VERSION, the real ones', () => {
    expect(Object.keys(iife).sort()).toEqual(['VERSION', 'launch']);
    expect(iife.launch).toBe(launchFrame);
    expect(iife.VERSION).toBe(VERSION);
  });
});
