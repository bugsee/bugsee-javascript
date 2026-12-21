import { sanitizeLocationUrl } from '@bugsee/protocol';
import { describe, expect, it } from 'vitest';
import {
  collectLongAnimationFrames,
  type LoafSummary,
  MAX_LOAF_SCRIPTS,
  MAX_LOAF_SPANS,
  MAX_LOAF_STRING_LENGTH,
} from './long-animation-frames';
import type { RecordChildSpanOptions } from './span';
import type { PerformanceEntryLike, WebVitalsEnv } from './web-vitals/env';

type Cb = (list: { getEntries(): PerformanceEntryLike[] }) => void;

function setup(supported: string[] = ['long-animation-frame']) {
  const emitters: ((e: unknown[]) => void)[] = [];
  const queued: PerformanceEntryLike[] = [];
  const observed: unknown[] = [];
  class FakePO {
    static supportedEntryTypes = supported;
    constructor(cb: Cb) {
      emitters.push((e) => cb({ getEntries: () => e as PerformanceEntryLike[] }));
    }
    observe(o: unknown) {
      observed.push(o);
    }
    disconnect() {}
    takeRecords() {
      return queued.splice(0);
    }
  }
  const calls: { op: string; opts: RecordChildSpanOptions }[] = [];
  const span = {
    recordChildSpan: (op: string, opts: RecordChildSpanOptions) => {
      calls.push({ op, opts });
    },
  };
  const env: WebVitalsEnv = {
    PerformanceObserver: FakePO as never,
    performance: { now: () => 0, timeOrigin: 1000, getEntriesByType: () => [] } as never,
    queueMicrotask: (cb) => cb(),
  };
  const frames: LoafSummary[] = [];
  let wanted = true;
  const flush = collectLongAnimationFrames(env, span as never, (f) => {
    frames.push(f);
    return wanted;
  });
  return {
    emitters,
    calls,
    observed,
    frames,
    flush,
    queued,
    stopWanting: () => {
      wanted = false;
    },
  };
}

const frame = (extra: Record<string, unknown> = {}) => ({
  name: 'long-animation-frame',
  entryType: 'long-animation-frame',
  startTime: 100,
  duration: 120,
  ...extra,
});

describe('collectLongAnimationFrames dispose (#535)', () => {
  it('exposes a dispose that disconnects the observer (and is safe when unsupported)', () => {
    let disconnected = 0;
    class PO {
      static supportedEntryTypes = ['long-animation-frame'];
      observe() {}
      disconnect() {
        disconnected += 1;
      }
      takeRecords() {
        return [];
      }
    }
    const span = { recordChildSpan: () => {} } as never;
    const loaf = collectLongAnimationFrames({ PerformanceObserver: PO as never }, span);
    expect(disconnected).toBe(0);
    loaf.dispose();
    expect(disconnected).toBe(1);
    expect(() => collectLongAnimationFrames({}, span).dispose()).not.toThrow();
  });
});

describe('collectLongAnimationFrames dispose stops recording (#535)', () => {
  it('a frame delivered after dispose records no span and no callback', () => {
    const { emitters, calls, frames, flush } = setup();
    (flush as unknown as { dispose(): void }).dispose();
    emitters[0]?.([frame()]);
    expect(calls).toHaveLength(0);
    expect(frames).toHaveLength(0);
  });
});

describe('collectLongAnimationFrames', () => {
  it('self-skips where long-animation-frame is unsupported', () => {
    const { emitters, observed } = setup(['longtask']);
    expect(emitters).toHaveLength(0);
    expect(observed).toHaveLength(0);
  });

  it('records one ui.long-animation-frame span per frame with timing + script attribution', () => {
    const { emitters, calls, observed } = setup();
    expect(observed).toEqual([{ type: 'long-animation-frame', buffered: true }]);
    emitters[0]?.([
      frame({
        blockingDuration: 70.4,
        renderStart: 190.2,
        styleAndLayoutStart: 200.6,
        scripts: [
          {
            invoker: 'BUTTON#go.onclick',
            invokerType: 'event-listener',
            sourceURL: 'https://cdn.example.com/app.js?token=abc#frag',
            sourceFunctionName: 'handleClick',
            sourceCharPosition: 1234,
            duration: 80.6,
            forcedStyleAndLayoutDuration: 12.4,
            pauseDuration: 0,
          },
        ],
      }),
    ]);
    expect(calls).toHaveLength(1);
    const c = calls[0];
    expect(c?.op).toBe('ui.long-animation-frame');
    expect(c?.opts.startTimestampMs).toBe(1100);
    expect(c?.opts.endTimestampMs).toBe(1220);
    expect(c?.opts.attributes).toEqual({
      'loaf.blocking_duration': 70,
      'loaf.render_start_ms': 90,
      'loaf.style_and_layout_start_ms': 101,
      'loaf.script_count': 1,
      'loaf.scripts': [
        {
          invoker: 'BUTTON.onclick',
          invoker_type: 'event-listener',
          source_url: 'https://cdn.example.com/app.js',
          source_function_name: 'handleClick',
          source_char_position: 1234,
          duration: 81,
          forced_style_and_layout_duration: 12,
        },
      ],
    });
  });

  it('omits absent fields and records a frame with no scripts', () => {
    const { emitters, calls } = setup();
    emitters[0]?.([frame()]);
    expect(calls[0]?.opts.attributes).toEqual({});
    emitters[0]?.([frame({ scripts: [{}] })]);
    expect(calls[1]?.opts.attributes).toEqual({ 'loaf.script_count': 1, 'loaf.scripts': [{}] });
  });

  it('ignores non-finite numbers, negative positions and non-string strings', () => {
    const { emitters, calls } = setup();
    emitters[0]?.([
      frame({
        blockingDuration: Number.NaN,
        renderStart: '500',
        scripts: [{ invoker: 3, sourceURL: '', sourceCharPosition: -1, duration: Infinity }],
      }),
    ]);
    expect(calls[0]?.opts.attributes).toEqual({ 'loaf.script_count': 1, 'loaf.scripts': [{}] });
  });

  it('caps scripts per frame (count still reports the real total) and string lengths', () => {
    const { emitters, calls } = setup();
    const long = 'x'.repeat(MAX_LOAF_STRING_LENGTH + 50);
    emitters[0]?.([
      frame({
        scripts: Array.from({ length: MAX_LOAF_SCRIPTS + 3 }, () => ({
          invoker: long,
          sourceFunctionName: long,
        })),
      }),
    ]);
    const attrs = calls[0]?.opts.attributes as Record<string, unknown>;
    const scripts = attrs['loaf.scripts'] as { invoker: string; source_function_name: string }[];
    expect(attrs['loaf.script_count']).toBe(MAX_LOAF_SCRIPTS + 3);
    expect(scripts).toHaveLength(MAX_LOAF_SCRIPTS);
    expect(scripts[0]?.invoker).toHaveLength(MAX_LOAF_STRING_LENGTH);
    expect(scripts[0]?.source_function_name).toHaveLength(MAX_LOAF_STRING_LENGTH);
  });

  it('keeps legitimate zero values (blocking 0, char position 0) and strips query from the URL', () => {
    const { emitters, calls } = setup();
    emitters[0]?.([
      frame({
        blockingDuration: 0,
        scripts: [{ sourceCharPosition: 0, sourceURL: 'https://a.test/x.js?secret=1' }],
      }),
    ]);
    expect(calls[0]?.opts.attributes).toEqual({
      'loaf.blocking_duration': 0,
      'loaf.script_count': 1,
      'loaf.scripts': [{ source_char_position: 0, source_url: 'https://a.test/x.js' }],
    });
  });

  it('sanitizes URLs embedded in invoker, keeps the TOP scripts by duration, caps long URLs, keeps pause', () => {
    const { emitters, calls } = setup();
    const scripts = [
      ...Array.from({ length: MAX_LOAF_SCRIPTS }, (_, i) => ({
        invoker: `s${i}`,
        duration: i + 1,
      })),
      { invoker: 'https://a.test/big.js?sig=SECRET', duration: 999, pauseDuration: 7 },
      { invoker: 'IMG[src="https://a.test/i.png?t=SECRET"].onload', duration: 500 },
      { sourceURL: `https://a.test/${'p'.repeat(400)}`, duration: 400 },
    ];
    emitters[0]?.([frame({ scripts })]);
    const attrs = calls[0]?.opts.attributes as Record<string, unknown>;
    const top = attrs['loaf.scripts'] as Record<string, unknown>[];
    expect(attrs['loaf.script_count']).toBe(scripts.length);
    expect(top).toHaveLength(MAX_LOAF_SCRIPTS);
    expect(top.map((s) => s.duration)).toEqual([999, 500, 400, 5, 4]);
    expect(top[0]).toEqual({ invoker: 'https://a.test/big.js', duration: 999, pause_duration: 7 });
    expect(top[1]?.invoker).toBe('IMG.onload');
    expect((top[2]?.source_url as string).length).toBe(MAX_LOAF_STRING_LENGTH);
  });

  it('bounds invokerType / function name, drops empty strings and non-string values, tolerates NaN durations when sorting', () => {
    const { emitters, calls } = setup();
    const long = 'y'.repeat(MAX_LOAF_STRING_LENGTH + 20);
    emitters[0]?.([
      frame({
        scripts: [
          { invokerType: long, sourceFunctionName: '', duration: Number.NaN },
          { invokerType: 5, sourceFunctionName: 7, duration: 10 },
          { invokerType: '', duration: 'x' },
        ],
      }),
    ]);
    const top = (calls[0]?.opts.attributes as Record<string, unknown>)['loaf.scripts'] as Record<
      string,
      unknown
    >[];
    expect(top[0]).toEqual({ duration: 10 });
    expect(top[1]).toEqual({ invoker_type: 'y'.repeat(MAX_LOAF_STRING_LENGTH) });
    expect(top[2]).toEqual({});
  });

  it('render/style offsets are relative to the frame start and omitted when the frame never rendered (0)', () => {
    const { emitters, calls } = setup();
    emitters[0]?.([
      frame({ renderStart: 0, styleAndLayoutStart: 0 }),
      frame({ startTime: 0, renderStart: 0 }),
      frame({ renderStart: 100, styleAndLayoutStart: 130.4 }),
    ]);
    expect(calls[0]?.opts.attributes).toEqual({});
    expect(calls[1]?.opts.attributes).toEqual({});
    expect(calls[2]?.opts.attributes).toEqual({
      'loaf.render_start_ms': 0,
      'loaf.style_and_layout_start_ms': 30,
    });
  });

  it('tolerates null/undefined entries in scripts', () => {
    const { emitters, calls } = setup();
    emitters[0]?.([frame({ scripts: [null, { duration: 3 }, undefined] })]);
    expect((calls[0]?.opts.attributes as Record<string, unknown>)['loaf.scripts']).toEqual([
      { duration: 3 },
      {},
      {},
    ]);
  });

  it('ignores a non-array scripts value', () => {
    const { emitters, calls } = setup();
    emitters[0]?.([frame({ scripts: 'nope' }), frame({ scripts: [] })]);
    expect(calls[0]?.opts.attributes).toEqual({});
    expect(calls[1]?.opts.attributes).toEqual({});
  });

  it('caps the number of frame spans', () => {
    const { emitters, calls } = setup();
    emitters[0]?.(Array.from({ length: 80 }, () => frame()));
    expect(calls).toHaveLength(50);
    emitters[0]?.([frame()]);
    expect(calls).toHaveLength(50);
  });

  it('invoker is fail-closed for elements: TAG#id / TAG[src=...] reduce to TAG.on<event> (masks cannot be checked)', () => {
    const { emitters, calls } = setup();
    const invokers = [
      'BUTTON#user@mail.com.onclick',
      'IMG[src="https://u:pw@a.test/i.png?token=SECRET"].onload',
      'IMG[src="/x.png?q].token=LEAK1"].onerror',
      'IMG[src="/y.png?a"].token=LEAK4"].onerror',
      'IMG[src=/a.png?token=X\nSECRET3].onload',
      'X-PLAYER[src="/v.mp4?token=SECRET2"].onmy-event',
      'SCRIPT[src="data:text/javascript,SECRETPAYLOAD"].onload',
      'BUTTON#secret-id.onmy.custom.event',
      'IMG[src="/a.png?token=SECRET"].onready.v1',
      'DIV#x]y.onfoo]bar',
      'DIV#only-an-id',
      'A#user.onion@mail.onclick',
      'X.Y#user@mail.com.onclick',
      'MY-é#secret-id.onclick',
      'X.Z[src="/users/bob/secret.png"].onclick',
      'svg:rect[src="/secret/path"].onload',
      `B#i.on${'e'.repeat(MAX_LOAF_STRING_LENGTH)}`,
      '#document.onkeydown',
    ];
    const chunks = Array.from({ length: Math.ceil(invokers.length / 5) }, (_, n) => n);
    emitters[0]?.(
      chunks.map((n) =>
        frame({
          scripts: invokers
            .slice(n * 5, n * 5 + 5)
            .map((invoker, i) => ({ invoker, duration: 100 - i })),
        }),
      ),
    );
    const get = (n: number) =>
      (
        (calls[n]?.opts.attributes as Record<string, unknown>)['loaf.scripts'] as Record<
          string,
          string
        >[]
      ).map((x) => x.invoker);
    expect(chunks.flatMap(get)).toEqual([
      'BUTTON.onclick',
      'IMG.onload',
      'IMG.onerror',
      'IMG.onerror',
      'IMG.onload',
      'X-PLAYER.onmy-event',
      'SCRIPT.onload',
      'BUTTON.onmy.custom.event',
      'IMG.onready.v1',
      'DIV.onfoo]bar',
      'DIV',
      'A.onclick',
      'X.Y.onclick',
      'MY-é.onclick',
      'X.Z.onclick',
      'svg:rect.onload',
      `B.on${'e'.repeat(MAX_LOAF_STRING_LENGTH - 4)}`,
      '#document.onkeydown',
    ]);
  });

  it('bare invoker URLs (any scheme) and source_url run through the shared sanitizer; plain names pass', () => {
    const { emitters, calls } = setup();
    const urls = [
      'https://u:pw@a.test/x.js?sig=SECRET#SECRETFRAG',
      'http://127.0.0.1:8080/s.js?sig=SECRET',
      'file:///Users/bob/app/r.js',
      'blob:https://a.test/0f8fad5b-d9cb-469f-a165-70867728950e',
      'data:text/javascript,var t = "SECRETPAYLOAD"',
      'chrome-extension://abc/x.js?code=SECRET6',
      'https://a.test/x.js?id=1\n2',
      'chrome-extension+v2://abc/x.js?code=SECRET7',
      'my.scheme-1://host/x.js?code=SECRET8',
    ];
    emitters[0]?.([
      frame({
        scripts: urls.slice(0, 5).map((u, i) => ({ invoker: u, sourceURL: u, duration: 50 - i })),
      }),
      frame({
        scripts: [
          ...urls.slice(5).map((u, i) => ({ invoker: u, sourceURL: u, duration: 50 - i })),
          { invoker: 'window.onload', sourceFunctionName: 'f', duration: 1 },
        ],
      }),
    ]);
    const all = [0, 1].flatMap(
      (n) =>
        (calls[n]?.opts.attributes as Record<string, unknown>)['loaf.scripts'] as Record<
          string,
          string
        >[],
    );
    expect(JSON.stringify(all)).not.toMatch(/SECRET|pw|bob|0f8fad5b/);
    const clean = (u: string) => sanitizeLocationUrl(u.replace(/[?#].*$/s, ''));
    urls.forEach((u, i) => {
      expect(all[i]?.invoker).toBe(clean(u));
      expect(all[i]?.source_url).toBe(clean(u));
    });
    expect(all[9]).toEqual({ invoker: 'window.onload', source_function_name: 'f', duration: 1 });
  });

  it('reports each frame to onFrame with the SAME sanitized, capped scripts as the span (and past the span cap)', () => {
    const { emitters, calls, frames } = setup();
    const scripts = Array.from({ length: MAX_LOAF_SCRIPTS + 2 }, (_, i) => ({
      sourceURL: 'https://u:p@a.test/x.js?token=1#h',
      duration: i,
    }));
    emitters[0]?.([frame({ startTime: 10, duration: 20, scripts })]);
    expect(frames[0]).toEqual({
      startTime: 10,
      endTime: 30,
      scripts: calls[0]?.opts.attributes?.['loaf.scripts'],
    });
    expect(frames[0]?.scripts).toHaveLength(MAX_LOAF_SCRIPTS);
    expect(JSON.stringify(frames[0])).not.toMatch(/token|u:p/);
    emitters[0]?.(Array.from({ length: MAX_LOAF_SPANS + 3 }, () => frame())); // ONE batch past the cap
    expect(calls).toHaveLength(MAX_LOAF_SPANS);
    expect(frames).toHaveLength(MAX_LOAF_SPANS + 4);
    expect(frames[1]?.scripts).toEqual([]);
  });

  it('stops all per-frame work (and spans) once onFrame returns false', () => {
    const { emitters, calls, frames, stopWanting } = setup();
    emitters[0]?.([frame()]);
    stopWanting();
    emitters[0]?.([frame(), frame()]); // first of the batch returns false -> done
    emitters[0]?.([frame()]);
    expect(frames).toHaveLength(2);
    expect(calls).toHaveLength(1);
  });

  it('the returned flush drains frames still queued in the observer', () => {
    const { calls, frames, flush, queued } = setup();
    queued.push(frame({ startTime: 7, duration: 3 }) as never);
    flush();
    expect(frames).toEqual([{ startTime: 7, endTime: 10, scripts: [] }]);
    expect(calls).toHaveLength(1);
    flush(); // nothing left
    expect(frames).toHaveLength(1);
  });

  it('the flush is a no-op when long-animation-frame is unsupported', () => {
    const { frames, flush } = setup([]);
    flush();
    expect(frames).toEqual([]);
  });

  it('records every frame as a span when no onFrame callback is given', () => {
    const calls: string[] = [];
    let emit: ((e: unknown[]) => void) | undefined;
    class PO {
      static supportedEntryTypes = ['long-animation-frame'];
      constructor(cb: Cb) {
        emit = (e) => cb({ getEntries: () => e as PerformanceEntryLike[] });
      }
      observe() {}
      takeRecords() {
        return [];
      }
    }
    collectLongAnimationFrames(
      {
        PerformanceObserver: PO as never,
        performance: { now: () => 0, timeOrigin: 1000, getEntriesByType: () => [] } as never,
        queueMicrotask: (cb) => cb(),
      },
      { recordChildSpan: (op: string) => calls.push(op) } as never,
    );
    emit?.([frame(), frame(), frame()]);
    expect(calls).toEqual(Array(3).fill('ui.long-animation-frame'));
  });
});

describe('collectLongAnimationFrames without a transaction (#575)', () => {
  it('feeds onFrame for every frame and records no spans', () => {
    const emitters: ((e: unknown[]) => void)[] = [];
    class PO {
      static supportedEntryTypes = ['long-animation-frame'];
      constructor(cb: (l: { getEntries: () => PerformanceEntryLike[] }) => void) {
        emitters.push((e) => cb({ getEntries: () => e as PerformanceEntryLike[] }));
      }
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
    const frames: LoafSummary[] = [];
    collectLongAnimationFrames(
      { PerformanceObserver: PO as never, queueMicrotask: (cb) => cb() },
      undefined,
      (f) => {
        frames.push(f);
        return true;
      },
    );
    emitters[0]?.([frame({ scripts: [{ sourceFunctionName: 'f' }] }), frame({ startTime: 500 })]);
    expect(frames).toEqual([
      { startTime: 100, endTime: 220, scripts: [{ source_function_name: 'f' }] },
      { startTime: 500, endTime: 620, scripts: [] },
    ]);
  });
});
