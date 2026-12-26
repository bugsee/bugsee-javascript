import { afterEach, describe, expect, it, vi } from 'vitest';
import { launchFrame, launchFrameWithSeams } from './frame';
import type { FrameCapture, FrameCaptureConfig, startFrameCapture } from './frame-capture';

// Sub-frame NETWORK capture wired into the frame script (#828). Masking is the frame script's reason to exist and starts FIRST and on its
// own: nothing capture does (invalid options, a start that throws) may touch it.

const secureEl = {
  getBoundingClientRect: () => ({ top: 1, left: 2, bottom: 3, right: 4 }),
};
const fakeDoc = () => ({
  querySelectorAll: (sel: string) => (sel.includes('password') ? [secureEl] : []) as never,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  body: {},
});
const subWindow = (postMessage = vi.fn()) => {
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
  vi.restoreAllMocks();
});

const fakeCapture = () => {
  const stop = vi.fn();
  const start = vi.fn<typeof startFrameCapture>(
    (): FrameCapture => ({ frameId: '0123456789abcdef', stop }),
  );
  return { start, stop };
};

describe('the frame script starts capture only when native passes `capture`', () => {
  it('without `capture`: no capture, `capturing` is false, masking runs', () => {
    const { w, postMessage } = subWindow();
    const { start } = fakeCapture();
    const frame = launchFrameWithSeams({ window: w, document: fakeDoc(), startCapture: start });
    live.push(frame);
    expect(frame.active).toBe(true);
    expect(frame.capturing).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalled();
  });

  it('with a valid `capture`: masking has ALREADY started when capture starts, and the config is the validated one', () => {
    const { w, postMessage } = subWindow();
    let maskedBeforeCapture = false;
    const start = vi.fn<typeof startFrameCapture>((config: FrameCaptureConfig): FrameCapture => {
      maskedBeforeCapture = postMessage.mock.calls.length > 0;
      expect(config).toMatchObject({ transport: 'android', sanitize: true });
      return { frameId: 'x', stop: () => undefined };
    });
    const frame = launchFrameWithSeams({
      window: w,
      document: fakeDoc(),
      capture: { transport: 'android' },
      startCapture: start,
    });
    live.push(frame);
    expect(frame.capturing).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    expect(maskedBeforeCapture).toBe(true);
  });

  it('unknown keys inside `capture` (captureResourceTiming from a newer native) change nothing: capture starts, nothing is reported', () => {
    const { w } = subWindow();
    const errors: unknown[] = [];
    const { start } = fakeCapture();
    const frame = launchFrameWithSeams({
      window: w,
      document: fakeDoc(),
      capture: { transport: 'webkit', captureResourceTiming: true, future: 1 } as never,
      onError: (e) => errors.push(e),
      startCapture: start,
    });
    live.push(frame);
    expect(frame.capturing).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
  });

  it('stop() stops capture and masking, and is safe twice; capture stops once', () => {
    const { w } = subWindow();
    const { start, stop } = fakeCapture();
    const frame = launchFrameWithSeams({
      window: w,
      document: fakeDoc(),
      capture: { transport: 'webkit' },
      startCapture: start,
    });
    frame.stop();
    frame.stop();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('a capture start that THROWS never touches masking: it is told, masking stays active and keeps posting', () => {
    const { w, postMessage } = subWindow();
    const errors: unknown[] = [];
    const frame = launchFrameWithSeams({
      window: w,
      document: fakeDoc(),
      capture: { transport: 'android' },
      onError: (e) => errors.push(e),
      startCapture: () => {
        throw new Error('capture exploded');
      },
    });
    live.push(frame);
    expect(frame.active).toBe(true);
    expect(frame.capturing).toBe(false);
    expect((errors[0] as Error).message).toBe('capture exploded');
    const before = postMessage.mock.calls.length;
    expect(before).toBeGreaterThan(0);
    frame.stop();
    expect(() => frame.stop()).not.toThrow();
  });

  it('a capture whose stop throws is told and never fails stop(); masking is still stopped', () => {
    const { w } = subWindow();
    const errors: unknown[] = [];
    const frame = launchFrameWithSeams({
      window: w,
      document: fakeDoc(),
      capture: { transport: 'android' },
      onError: (e) => errors.push(e),
      startCapture: () => ({
        frameId: 'x',
        stop: () => {
          throw new Error('stop failed');
        },
      }),
    });
    expect(() => frame.stop()).not.toThrow();
    expect((errors[0] as Error).message).toBe('stop failed');
    // masking really stopped: the frame can be launched again
    const again = launchFrameWithSeams({ window: w, document: fakeDoc() });
    live.push(again);
    expect(again.active).toBe(true);
  });

  it('an invalid `capture` is reported, capture stays off and masking runs', () => {
    const { w, postMessage } = subWindow();
    const errors: unknown[] = [];
    const { start } = fakeCapture();
    for (const [bad, told] of [
      ['yes', true],
      [null, true],
      [{}, true],
      [{ transport: 'probe' }, true],
      [{ transport: 'webkit', captureNetwork: false }, false],
    ] as const) {
      postMessage.mockClear();
      errors.length = 0;
      const frame = launchFrameWithSeams({
        window: w,
        document: fakeDoc(),
        capture: bad as never,
        onError: (e) => errors.push(e),
        startCapture: start,
      });
      expect(frame.active).toBe(true);
      expect(frame.capturing).toBe(false);
      expect(postMessage).toHaveBeenCalled(); // masking really started
      expect(errors.length > 0).toBe(told);
      frame.stop();
    }
    expect(start).not.toHaveBeenCalled();
  });

  it('is never started in the TOP frame (the full bundle owns capture there), nor with no window', () => {
    const top: Record<string, unknown> = { document: fakeDoc() };
    top.top = top;
    const { start } = fakeCapture();
    const frame = launchFrameWithSeams({
      window: top,
      document: fakeDoc(),
      capture: { transport: 'android' },
      startCapture: start,
    });
    expect(frame.active).toBe(false);
    expect(frame.capturing).toBe(false);
    expect(
      launchFrameWithSeams({ capture: { transport: 'android' }, startCapture: start }).capturing,
    ).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it('a repeat launch cannot start a second capture, and its handle says it is not capturing', () => {
    const { w } = subWindow();
    const { start } = fakeCapture();
    const first = launchFrameWithSeams({
      window: w,
      document: fakeDoc(),
      capture: { transport: 'android' },
      startCapture: start,
    });
    live.push(first);
    const second = launchFrameWithSeams({
      window: w,
      document: fakeDoc(),
      capture: { transport: 'android' },
      startCapture: start,
    });
    expect(second.capturing).toBe(false);
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe('launchFrame (page-reachable) and capture', () => {
  const setGlobal = (name: string, value: unknown): (() => void) => {
    const g = globalThis as unknown as Record<string, unknown>;
    const had = Object.getOwnPropertyDescriptor(g, name);
    Object.defineProperty(g, name, { value, configurable: true, writable: true });
    return () => {
      if (had) Object.defineProperty(g, name, had);
      else delete g[name];
    };
  };

  it('reads `capture` from the options, but a page cannot hand it a starter (the seam is stripped)', () => {
    const { w } = subWindow();
    (w as { document?: unknown }).document = fakeDoc();
    const restore = setGlobal('window', w);
    const g = globalThis as unknown as { fetch?: unknown; __BUGSEE__?: unknown };
    const realFetch = g.fetch;
    const rows: string[] = [];
    const restoreSink = setGlobal('BugseeFrame', {
      postMessage: (raw: string) => rows.push(raw),
    });
    try {
      const planted = vi.fn();
      const frame = launchFrame({
        capture: { transport: 'android' },
        startCapture: planted,
      } as never);
      live.push(frame);
      expect(frame.capturing).toBe(true);
      expect(planted).not.toHaveBeenCalled();
    } finally {
      g.fetch = realFetch;
      delete g.__BUGSEE__;
      restoreSink();
      restore();
    }
  });

  it('a throwing `capture` getter is REPORTED through onError (capture off, masking on)', () => {
    const { w } = subWindow();
    (w as { document?: unknown }).document = fakeDoc();
    const restore = setGlobal('window', w);
    try {
      const told: unknown[] = [];
      const frame = launchFrame({
        onError: (e: unknown) => told.push(e),
        get capture(): never {
          throw new Error('capture getter');
        },
      } as never);
      live.push(frame);
      expect(frame.active).toBe(true);
      expect(frame.capturing).toBe(false);
      expect((told[0] as Error).message).toBe('capture getter');
    } finally {
      restore();
    }
  });

  it('survives a hostile `capture` getter and a revoked proxy: masking is unaffected', () => {
    const { w } = subWindow();
    (w as { document?: unknown }).document = fakeDoc();
    const restore = setGlobal('window', w);
    try {
      const hostile = {
        get capture(): never {
          throw new Error('getter');
        },
      };
      const frame = launchFrame(hostile as never);
      expect(frame.active).toBe(true);
      expect(frame.capturing).toBe(false);
      frame.stop();
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      const frame2 = launchFrame({ capture: proxy } as never);
      expect(frame2.active).toBe(true);
      expect(frame2.capturing).toBe(false);
      frame2.stop();
    } finally {
      restore();
    }
  });
});
