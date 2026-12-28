import { afterEach, describe, expect, it, vi } from 'vitest';
import { launchFrameMask, launchFrameMaskWithSeams, VERSION } from './frame-mask';
import { SDK_VERSION } from './launch';

// #927: the sub-frame script without capture. The masking is the full script's (frame-launch.ts, tested in frame.test.ts);
// here: what it does with `capture`.
const secureEl = { getBoundingClientRect: () => ({ top: 1, left: 2, bottom: 3, right: 4 }) };
const doc = () => ({
  querySelectorAll: (sel: string) => (sel.includes('password') ? [secureEl] : []) as never,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  body: {},
});
const subWindow = () => {
  const postMessage = vi.fn();
  const w: Record<string, unknown> = {
    top: { other: true },
    parent: { postMessage },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  w.self = w;
  return { w, postMessage };
};

const live: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const f of live.splice(0)) f.stop();
});
const launch = (extra: Record<string, unknown> = {}) => {
  const { w, postMessage } = subWindow();
  const onError = vi.fn();
  const frame = launchFrameMaskWithSeams({ window: w, document: doc(), onError, ...extra });
  live.push(frame);
  return { frame, w, postMessage, onError };
};
const CAPTURE = { transport: 'android' as const, captureNetworkBodies: true };

describe('the masking-only sub-frame script (#927)', () => {
  it('shares the full bundle version', () => {
    expect(VERSION).toBe(SDK_VERSION);
  });

  it('masks and says nothing when it is handed no `capture`', () => {
    const { frame, postMessage, onError } = launch();
    expect(frame).toMatchObject({ active: true, capturing: false });
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('handed `capture`: tells onError, masks as usual, and captures nothing', () => {
    const plain = launch();
    plain.frame.stop();
    const native = globalThis.fetch; // capture patches the realm's global, not the `window` seam
    const { frame, postMessage, onError } = launch({ capture: CAPTURE });
    expect(frame).toMatchObject({ active: true, capturing: false });
    expect(postMessage.mock.calls[0]?.[0]).toMatchObject({
      areas: plain.postMessage.mock.calls[0]?.[0].areas,
    });
    expect(globalThis.fetch).toBe(native); // nothing was patched
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'BugseeWebViewFrame.launch: this script only masks, so `capture` is ignored; inject bugsee-webview-frame.iife.js to capture',
    );
  });

  it('contains a throwing onError on that report', () => {
    const { w } = subWindow();
    const frame = launchFrameMaskWithSeams({
      window: w,
      document: doc(),
      capture: CAPTURE,
      onError: () => {
        throw new Error('host');
      },
    });
    live.push(frame);
    expect(frame.active).toBe(true);
  });

  it('run again in the same window (a rewritten document), says so without a word about capture', async () => {
    const first = launch();
    vi.resetModules(); // a second evaluation of the script
    const copy = await import('./frame-mask');
    const onError = vi.fn();
    const second = copy.launchFrameMaskWithSeams({ window: first.w, document: doc(), onError });
    live.push(second);
    expect(second.active).toBe(true);
    expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
      'BugseeWebViewFrame.launch was called again in this window',
    ]);
  });

  it('the page-reachable launch reads `capture` from its options, and reports it', () => {
    const { w, postMessage } = subWindow();
    const onError = vi.fn();
    vi.stubGlobal('window', Object.assign(w, { document: doc() }));
    try {
      const frame = launchFrameMask({ onError, capture: CAPTURE });
      live.push(frame);
      expect(frame).toMatchObject({ active: true, capturing: false });
      expect(postMessage).toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
