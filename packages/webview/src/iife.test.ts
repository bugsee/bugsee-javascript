import { describe, expect, it, vi } from 'vitest';
import * as iife from './iife';
import { launch } from './launch';

// The IIFE entry is the surface that becomes the `BugseeWebView` global in the injectable build. The build
// itself (self-contained single-string, node-free, size-budgeted) is guarded in the e2e harness
// (instrumentation-tests/test/webview-bundle.e2e.ts), which bundles this entry with esbuild. Here we just pin
// the entry's exported surface — the global must expose `launch` + a version string.
describe('iife entry (the BugseeWebView global surface)', () => {
  it('re-exports the real launch function', () => {
    expect(iife.launch).toBe(launch);
  });

  it('takes no wrapper stack probe as it is evaluated: a probe waits for the first crash it builds', async () => {
    vi.resetModules();
    await import('./iife');
    const core = await import('@bugsee/core');
    const invoke = vi.fn();
    try {
      core.markSdkWrapper(invoke);
      expect(invoke).not.toHaveBeenCalled();
      core.buildCrashJson(new Error('x'));
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      core.deferSdkProbes(false);
    }
  });

  it('exposes a version string', () => {
    expect(typeof iife.VERSION).toBe('string');
    expect(iife.VERSION.length).toBeGreaterThan(0);
  });
});
