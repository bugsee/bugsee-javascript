import { createMultiKeyEmitter } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import type { PerformanceApi } from './controller';
import { MAX_RECENT_LOAFS } from './inp-loaf-link';
import { collectInteractions, type InteractionDetailLike } from './interactions';
import type { Transaction } from './span';
import type { PerformanceEntryLike, WebVitalsEnv } from './web-vitals/env';

// #575: LoAF script attribution on per-interaction `ui.interaction` spans.
const KEY = 'ui.interaction_loaf_scripts';

function setup(supported = ['long-animation-frame']) {
  let deliver: ((e: PerformanceEntryLike[]) => void) | undefined;
  const queued: PerformanceEntryLike[] = [];
  const disconnect = vi.fn();
  class PO {
    static supportedEntryTypes = supported;
    constructor(cb: (l: { getEntries: () => PerformanceEntryLike[] }) => void) {
      deliver = (e) => cb({ getEntries: () => e });
    }
    observe() {}
    disconnect() {
      disconnect();
    }
    takeRecords() {
      return queued.splice(0);
    }
  }
  let hidden = false;
  const hiddenListeners: Array<() => void> = [];
  const env = {
    PerformanceObserver: PO,
    performance: { now: () => 0, timeOrigin: 0, getEntriesByType: () => [] },
    queueMicrotask: (cb: () => void) => cb(),
    document: {
      addEventListener: (_t: string, l: () => void) => hiddenListeners.push(l),
      removeEventListener() {},
      get visibilityState() {
        return hidden ? 'hidden' : 'visible';
      },
    },
    window: { addEventListener() {}, removeEventListener() {} },
  } as unknown as WebVitalsEnv;

  const started: Transaction[] = [];
  const attrs: Array<Map<string, unknown>> = [];
  const api = {
    startTransaction: vi.fn(() => {
      const m = new Map<string, unknown>();
      let done = false;
      attrs.push(m);
      const t = {
        getOperation: () => 'ui.interaction',
        // Like the real span, a write after finish never reaches the wire.
        setAttribute: vi.fn((k: string, v: unknown) => {
          if (!done) m.set(k, v);
          return t;
        }),
        finish: vi.fn(() => {
          done = true;
        }),
        isFinished: () => false,
        getStatus: () => 'OK',
        setStatus: vi.fn(),
      } as unknown as Transaction;
      started.push(t);
      return t;
    }),
    getActiveSpan: () => started[started.length - 1],
  } as unknown as PerformanceApi;
  const source = createMultiKeyEmitter<{ interact: InteractionDetailLike }>();
  const stop = collectInteractions({
    source,
    api,
    env,
    timer: { setTimeout: () => 1, clearTimeout: () => {} },
  });
  const interact = (ps?: number, pe?: number) =>
    source.emit('interact', {
      interactionType: 'click',
      duration: 50,
      interactionId: 1,
      ...(ps !== undefined ? { processingStart: ps } : {}),
      ...(pe !== undefined ? { processingEnd: pe } : {}),
    });
  const hide = () => {
    hidden = true;
    for (const l of hiddenListeners) l();
  };
  return {
    hide,
    deliver: (e: PerformanceEntryLike[]) => deliver?.(e),
    queued,
    interact,
    attrs,
    stop,
    disconnect,
  };
}

const frame = (startTime: number, duration: number, fn = 'handler') =>
  ({
    name: 'long-animation-frame',
    entryType: 'long-animation-frame',
    startTime,
    duration,
    scripts: [
      { sourceFunctionName: fn, sourceURL: 'https://a.test/x.js?token=secret#h', duration: 40 },
    ],
  }) as unknown as PerformanceEntryLike;

describe('ui.interaction LoAF link (#575)', () => {
  it('frame delivered before the interaction links its sanitized scripts', () => {
    const t = setup();
    t.deliver([frame(100, 80)]);
    t.interact(110, 170);
    expect(t.attrs[0]?.get(KEY)).toEqual([
      { source_function_name: 'handler', source_url: 'https://a.test/x.js', duration: 40 },
    ]);
  });

  it('frame still queued in the observer is drained at interaction time', () => {
    const t = setup();
    t.queued.push(frame(100, 80));
    t.interact(110, 170);
    expect(t.attrs[0]?.get(KEY)).toHaveLength(1);
  });

  it('frame delivered after the interaction links too', () => {
    const t = setup();
    t.interact(110, 170);
    expect(t.attrs[0]?.has(KEY)).toBe(false);
    t.deliver([frame(100, 80)]);
    expect(t.attrs[0]?.get(KEY)).toHaveLength(1);
  });

  it('two overlapping frames are ambiguous: nothing attached, and a late second frame clears the link', () => {
    const t = setup();
    t.deliver([frame(100, 30), frame(130, 80)]);
    t.interact(110, 170);
    expect(t.attrs[0]?.has(KEY)).toBe(false);

    const u = setup();
    u.interact(110, 170);
    u.deliver([frame(100, 80, 'one')]);
    expect(u.attrs[0]?.get(KEY)).toHaveLength(1);
    u.deliver([frame(120, 30, 'two')]);
    expect(u.attrs[0]?.get(KEY)).toBeUndefined();
  });

  it('a non-overlapping frame attaches nothing', () => {
    const t = setup();
    t.deliver([frame(500, 50)]);
    t.interact(110, 170);
    expect(t.attrs[0]?.has(KEY)).toBe(false);
  });

  it('an evicted frame attaches nothing (no wrongly-unique survivor)', () => {
    const t = setup();
    t.deliver([frame(100, 20, 'evicted'), frame(110, 5, 'survivor')]);
    for (let i = 0; i < MAX_RECENT_LOAFS - 1; i++) t.deliver([frame(1000 + i * 10, 5)]);
    t.interact(105, 115);
    expect(t.attrs[0]?.has(KEY)).toBe(false);
  });

  it('an interaction without a processing window attaches nothing', () => {
    const t = setup();
    t.deliver([frame(100, 80)]);
    t.interact();
    t.interact(110);
    expect(t.attrs.every((m) => !m.has(KEY))).toBe(true);
  });

  it('each interaction gets its own frame; the next one does not inherit the previous link', () => {
    const t = setup();
    t.deliver([frame(100, 80, 'a'), frame(400, 80, 'b')]);
    t.interact(110, 170);
    t.interact(410, 470);
    expect(t.attrs[0]?.get(KEY)).toEqual([expect.objectContaining({ source_function_name: 'a' })]);
    expect(t.attrs[1]?.get(KEY)).toEqual([expect.objectContaining({ source_function_name: 'b' })]);
    t.interact(900, 950); // no frame: must not carry over
    expect(t.attrs[2]?.has(KEY)).toBe(false);
  });

  it('a late frame stamps only the current interaction; the superseded one keeps its value', () => {
    const t = setup();
    t.deliver([frame(100, 80, 'a')]);
    t.interact(110, 170);
    t.interact(600, 650);
    t.deliver([frame(610, 20, 'b')]);
    expect(t.attrs[0]?.get(KEY)).toEqual([expect.objectContaining({ source_function_name: 'a' })]);
    expect(t.attrs[1]?.get(KEY)).toEqual([expect.objectContaining({ source_function_name: 'b' })]);
  });

  it('a frame queued for the outgoing interaction still links it when a new one supersedes it', () => {
    const t = setup();
    t.interact(110, 170);
    t.queued.push(frame(100, 80, 'a'));
    t.interact(600, 650);
    expect(t.attrs[0]?.get(KEY)).toEqual([expect.objectContaining({ source_function_name: 'a' })]);
    expect(t.attrs[1]?.has(KEY)).toBe(false);
  });

  it('a frame queued when the tab is hidden still links the in-flight interaction before it is cancelled', () => {
    const t = setup();
    t.interact(110, 170);
    t.queued.push(frame(100, 80, 'a'));
    t.hide();
    expect(t.attrs[0]?.get(KEY)).toEqual([expect.objectContaining({ source_function_name: 'a' })]);
  });

  it('stop() disconnects the observer and later frames stamp nothing', () => {
    const t = setup();
    t.interact(110, 170);
    t.stop();
    expect(t.disconnect).toHaveBeenCalledTimes(1);
    t.deliver([frame(100, 80)]);
    expect(t.attrs[0]?.has(KEY)).toBe(false);
  });

  it('engines without LoAF: no observer, no attribute, no throw', () => {
    const t = setup([]);
    t.interact(110, 170);
    expect(t.attrs[0]?.has(KEY)).toBe(false);
    expect(() => t.stop()).not.toThrow();
  });
});
