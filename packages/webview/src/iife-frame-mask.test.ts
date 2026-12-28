import { describe, expect, it } from 'vitest';
import { launchFrameMask, VERSION } from './frame-mask';
import * as iife from './iife-frame-mask';

// The masking-only entry is the same `BugseeWebViewFrame` global as `iife-frame.ts` (#927).
describe('iife-frame-mask entry (the BugseeWebViewFrame global surface)', () => {
  it('exposes exactly launch and VERSION, the masking-only ones', () => {
    expect(Object.keys(iife).sort()).toEqual(['VERSION', 'launch']);
    expect(iife.launch).toBe(launchFrameMask);
    expect(iife.VERSION).toBe(VERSION);
  });
});
