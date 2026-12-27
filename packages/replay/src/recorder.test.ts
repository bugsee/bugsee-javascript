import {
  type BlackoutGate,
  type CaptureDataEntry,
  type CaptureProviderInit,
  createBlackoutState,
} from '@bugsee/core';
import type { eventWithTime, recordOptions } from '@bugsee/rrweb';
import { describe, expect, it, vi } from 'vitest';
import { resolveReplayMaskingOptions } from './masking';
import { createReplayCaptureProvider, type ReplayRecordFn } from './recorder';

/** A fake rrweb `record`: captures the options it was called with + lets a test drive `emit`. */
function fakeRecord() {
  let options: recordOptions<eventWithTime> | undefined;
  const stop = vi.fn();
  const record: ReplayRecordFn = vi.fn((o) => {
    options = o;
    return stop;
  });
  return {
    record,
    stop,
    getOptions: () => options,
    emit: (event: eventWithTime) => (options?.emit as (e: eventWithTime) => void)(event),
    latestEmit: () => options?.emit as (e: eventWithTime) => void,
  };
}

/** A provider init whose aggregator records added entries. */
function fakeInit() {
  const added: CaptureDataEntry[] = [];
  const init = {
    captureAggregator: { addEntry: (e: CaptureDataEntry) => added.push(e) },
  } as unknown as CaptureProviderInit;
  return { init, added };
}

const evt = (timestamp: number): eventWithTime =>
  ({
    type: 3,
    data: { source: 0, adds: [], texts: [], attributes: [], removes: [] },
    timestamp,
  }) as unknown as eventWithTime;

const meta = (href: unknown): eventWithTime =>
  ({ type: 4, data: { href, width: 1, height: 2 }, timestamp: 5 }) as unknown as eventWithTime;

/** The captured entries minus the blackout marker custom events (asserted separately). */
const real = (entries: CaptureDataEntry[]) =>
  entries.filter((e) => (e.data as { type: number }).type !== 5);

const options = () => ({}) as never; // OptionsContainer — unused by the replay provider

describe('createReplayCaptureProvider — <style> text changes are told apart by the recorder mirror (#929)', () => {
  const change = () =>
    ({
      type: 3,
      data: {
        source: 0,
        adds: [],
        attributes: [],
        removes: [],
        texts: [{ id: 7, value: 'a{b:url(/u?key=SECRET)}' }],
      },
      timestamp: 1,
    }) as unknown as eventWithTime;
  const captured = (mirror: ReplayRecordFn['mirror']) => {
    const f = fakeRecord();
    const { init, added } = fakeInit();
    const provider = createReplayCaptureProvider({
      record: f.record,
      masking: resolveReplayMaskingOptions(),
    });
    provider.init(init);
    provider.start(options());
    f.record.mirror = mirror; // read when the event arrives, not when the provider is built
    f.emit(change());
    return JSON.stringify(added.map((entry) => entry.data));
  };

  it('scrubs the change when the node is in a <style>', () => {
    const getNode = vi.fn(() => ({ nodeName: '#text', parentNode: { nodeName: 'STYLE' } }));
    expect(captured({ getNode })).not.toContain('SECRET');
    expect(getNode).toHaveBeenCalledWith(7);
  });

  it('keeps it when the node is in a paragraph', () => {
    const mirror = { getNode: () => ({ parentNode: { nodeName: 'P' } }) };
    expect(captured(mirror)).toContain('url(/u?key=SECRET)');
  });

  it('scrubs it, to be safe, when the record function has no mirror', () => {
    expect(captured(undefined)).not.toContain('SECRET');
  });
});

describe('createReplayCaptureProvider — checkout() (a fresh snapshot after an unpersisted gap)', () => {
  const started = () => {
    const f = fakeRecord();
    const { init, added } = fakeInit();
    const provider = createReplayCaptureProvider({
      record: f.record,
      masking: resolveReplayMaskingOptions(),
    });
    provider.init(init);
    return { f, provider, added };
  };

  it('stops the running recorder and starts a new one (a fresh Meta + FullSnapshot), with NO blackout marker', () => {
    const { f, provider, added } = started();
    provider.start(options());
    const firstEmit = f.latestEmit();
    provider.checkout();
    expect(f.record).toHaveBeenCalledTimes(2);
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(added.filter((e) => (e.data as { type: number }).type === 5)).toEqual([]);
    // the old session's late callbacks are dead; the new session's emit records
    firstEmit(evt(1));
    f.emit(evt(2));
    expect(real(added).map((e) => e.timestamp)).toEqual([2]);
  });

  it('is a no-op before start, after stop, and while blacked out', () => {
    const idle = started();
    idle.provider.checkout();
    expect(idle.f.record).not.toHaveBeenCalled();

    const stopped = started();
    stopped.provider.start(options());
    stopped.provider.stop();
    stopped.provider.checkout();
    expect(stopped.f.record).toHaveBeenCalledTimes(1);

    const dark = started();
    dark.provider.start(options());
    dark.provider.startBlackout();
    dark.provider.checkout();
    expect(dark.f.record).toHaveBeenCalledTimes(1);
  });
});

describe('createReplayCaptureProvider', () => {
  it('sanitizes the href of the opening Meta event (the raw location is not DOM, so masking never saw it)', () => {
    const { record, emit } = fakeRecord();
    const { init, added } = fakeInit();
    const provider = createReplayCaptureProvider({
      record,
      masking: resolveReplayMaskingOptions(),
    });
    provider.init(init);
    provider.start(options());
    emit(meta('https://u:pw@a.com/cb?code=C&tab=1#access_token=T'));
    expect(added[0]?.data).toEqual({
      type: 4,
      data: {
        href: 'https://u:%3Credacted%3E@a.com/cb?code=%3Credacted%3E&tab=1#access_token=%3Credacted%3E',
        width: 1,
        height: 2,
      },
      timestamp: 5,
    });
  });

  it('redacts `key` and `code` in the opening Meta href (query, fragment, matrix, nested URL)', () => {
    const { record, emit } = fakeRecord();
    const { init, added } = fakeInit();
    const provider = createReplayCaptureProvider({
      record,
      masking: resolveReplayMaskingOptions(),
    });
    provider.init(init);
    provider.start(options());
    emit(meta('https://a.com/p;key=S1?KEY=S2&next=https%3A%2F%2Fb.com%2F%3Fcode%3DS3#code=S4'));
    const href = (added[0]?.data as { data: { href: string } }).data.href;
    expect(href).not.toMatch(/S[1-4]/);
    expect(href).toContain('%3Credacted%3E');
  });

  it('marks only an ACCEPTED FullSnapshot as an anchor (the base the store keeps), never Meta or an incremental', () => {
    const { record, emit } = fakeRecord();
    const { init, added } = fakeInit();
    const provider = createReplayCaptureProvider({
      record,
      masking: resolveReplayMaskingOptions(),
    });
    provider.init(init);
    provider.start(options());
    emit(meta('https://a.com/'));
    emit({
      type: 2,
      data: { node: {}, initialOffset: { top: 0, left: 0 } },
      timestamp: 6,
    } as never);
    emit(evt(7));
    emit({ type: 5, data: { tag: 'x', payload: {} }, timestamp: 8 } as never);
    expect(added.map((e) => e.anchor === true)).toEqual([false, true, false, false]);
  });

  it('a FullSnapshot the guard drops leaves its Meta unanchored (no base without a snapshot)', () => {
    const { record, emit } = fakeRecord();
    const { init, added } = fakeInit();
    const provider = createReplayCaptureProvider({
      record,
      masking: resolveReplayMaskingOptions(),
    });
    provider.init(init);
    provider.start(options());
    emit(meta('https://a.com/'));
    emit({ type: 2, data: {}, timestamp: 6 } as never); // no node tree: the guard drops it as malformed
    expect(added.some((e) => e.anchor === true)).toBe(false);
  });

  it('passes every other event, and a Meta event without a string href, through as the same object', () => {
    const { record, emit } = fakeRecord();
    const { init, added } = fakeInit();
    const provider = createReplayCaptureProvider({
      record,
      masking: resolveReplayMaskingOptions(),
    });
    provider.init(init);
    provider.start(options());
    const plain = evt(1);
    const noHref = meta(undefined);
    const notMeta = { type: 5, data: { href: 'https://a.com/?code=C' }, timestamp: 2 } as never;
    emit(plain);
    emit(noHref);
    emit(notMeta);
    expect(added.map((e) => e.data)).toEqual([plain, noHref, notMeta]);
    expect(added[0]?.data).toBe(plain);
  });

  it('starts rrweb record with the masking config + checkoutEveryNms + no cross-origin iframes', () => {
    const { record, getOptions } = fakeRecord();
    const masking = resolveReplayMaskingOptions();
    const provider = createReplayCaptureProvider({ record, masking, checkoutEveryNms: 30_000 });
    provider.init(fakeInit().init);
    provider.start(options());

    const o = getOptions();
    expect(record).toHaveBeenCalledTimes(1);
    expect(o?.maskAllInputs).toBe(true); // masking spread in
    expect(o?.maskAllText).toBe(true);
    expect(o?.checkoutEveryNms).toBe(30_000);
    expect(o?.recordCrossOriginIframes).toBe(false);
    expect(o?.slimDOMOptions).toEqual({ comment: true });
    expect(typeof o?.emit).toBe('function');
  });

  it('defaults checkoutEveryNms to 60000 (bounds the ring window)', () => {
    const { record, getOptions } = fakeRecord();
    const provider = createReplayCaptureProvider({
      record,
      masking: resolveReplayMaskingOptions(),
    });
    provider.init(fakeInit().init);
    provider.start(options());
    expect(getOptions()?.checkoutEveryNms).toBe(60_000);
  });

  it('routes each rrweb event to the aggregator as a `replay` entry (type + timestamp + data)', () => {
    const rec = fakeRecord();
    const { init, added } = fakeInit();
    const provider = createReplayCaptureProvider({
      record: rec.record,
      masking: resolveReplayMaskingOptions(),
    });
    provider.init(init);
    provider.start(options());

    const event = evt(1234);
    rec.emit(event);

    expect(added).toHaveLength(1);
    expect(added[0]?.type).toBe('replay');
    expect(added[0]?.timestamp).toBe(1234);
    expect(added[0]?.data).toBe(event);
  });

  it('DROPS events while blacked out, and resumes after stopBlackout', () => {
    const rec = fakeRecord();
    const { init, added } = fakeInit();
    const provider = createReplayCaptureProvider({
      record: rec.record,
      masking: resolveReplayMaskingOptions(),
    });
    provider.init(init);
    provider.start(options());

    provider.startBlackout();
    rec.emit(evt(1)); // dropped
    expect(real(added)).toHaveLength(0);

    provider.stopBlackout();
    rec.emit(evt(2)); // captured again
    expect(real(added)).toHaveLength(1);
    expect(real(added)[0]?.timestamp).toBe(2);
  });

  describe('blackout (privacy: fail closed)', () => {
    const setup = (blackout?: BlackoutGate) => {
      const rec = fakeRecord();
      const { init, added } = fakeInit();
      const provider = createReplayCaptureProvider({
        record: rec.record,
        masking: resolveReplayMaskingOptions(),
        ...(blackout !== undefined ? { blackout } : {}),
      });
      provider.init(init);
      return { rec, added, provider };
    };

    it('STOPS the rrweb recorder for the whole blackout rather than only muting it', () => {
      const { rec, provider } = setup();
      provider.start(options());
      provider.startBlackout();
      expect(rec.stop).toHaveBeenCalledTimes(1);
      provider.startBlackout(); // idempotent: nothing left to stop
      expect(rec.stop).toHaveBeenCalledTimes(1);
      expect(rec.record).toHaveBeenCalledTimes(1);
    });

    it('resumes by RESTARTING rrweb (a fresh Meta + FullSnapshot), never by un-muting the old session', () => {
      const { rec, provider } = setup();
      provider.start(options());
      provider.startBlackout();
      provider.stopBlackout();
      expect(rec.record).toHaveBeenCalledTimes(2);
      provider.stopBlackout(); // not blacked out → no third session
      expect(rec.record).toHaveBeenCalledTimes(2);
    });

    it('drops a LATE emit from the pre-blackout session even after the recorder restarted', () => {
      const { rec, added, provider } = setup();
      provider.start(options());
      const stale = rec.latestEmit(); // e.g. a throttled scroll sample that fires after the stop
      provider.startBlackout();
      stale(evt(1));
      provider.stopBlackout();
      stale(evt(2)); // the old closure stays dead after the restart
      rec.emit(evt(3));
      expect(real(added).map((e) => e.timestamp)).toEqual([3]);
    });

    it('never records at all when a blackout was already active at start (lazy replay load)', () => {
      const gate = createBlackoutState();
      gate.start();
      const { rec, added, provider } = setup(gate);
      provider.start(options());
      expect(rec.record).not.toHaveBeenCalled();
      expect(added).toHaveLength(0);
    });

    it('follows the gate: pauses on start, restarts on end, and ignores a repeated notification', () => {
      const gate = createBlackoutState();
      const { rec, added, provider } = setup(gate);
      provider.start(options());
      rec.emit(evt(1));
      gate.start();
      expect(rec.stop).toHaveBeenCalledTimes(1);
      gate.end();
      expect(rec.record).toHaveBeenCalledTimes(2);
      rec.emit(evt(2));
      expect(real(added).map((e) => e.timestamp)).toEqual([1, 2]);
    });

    it('starts the deferred recording when the gate ends a blackout that was active at start', () => {
      const gate = createBlackoutState();
      gate.start();
      const { rec, provider } = setup(gate);
      provider.start(options());
      gate.end();
      expect(rec.record).toHaveBeenCalledTimes(1);
    });

    it('stop() unsubscribes from the gate, so a stopped provider never starts recording', () => {
      const real = createBlackoutState();
      const unsubscribed = vi.fn();
      const gate: BlackoutGate = {
        isActive: () => real.isActive(),
        onChange: (listener) => {
          const off = real.onChange(listener);
          return () => {
            unsubscribed();
            off();
          };
        },
      };
      const { rec, provider } = setup(gate);
      provider.start(options());
      provider.stop();
      expect(unsubscribed).toHaveBeenCalledTimes(1);
      real.start();
      real.end();
      expect(rec.record).toHaveBeenCalledTimes(1);
    });

    describe('replay blackout markers (rrweb custom events)', () => {
      const markers = (added: CaptureDataEntry[]) =>
        added
          .map(
            (e) => e.data as { type: number; data: { tag: string; payload: { active: boolean } } },
          )
          .filter((d) => d.type === 5 && d.data.tag === 'bugsee.blackout')
          .map((d) => d.data.payload.active);

      it('emits a custom event at blackout start and another at the end, so the player can show it', () => {
        const gate = createBlackoutState();
        const { rec, added, provider } = setup(gate);
        provider.start(options());
        rec.emit(evt(1));
        gate.start();
        expect(markers(added)).toEqual([true]);
        gate.end();
        expect(markers(added)).toEqual([true, false]);
        const [first] = added;
        expect(first?.type).toBe('replay');
        // The end marker lands BEFORE the fresh Meta + FullSnapshot the restarted recorder opens with.
        expect(added.at(-1)?.data).toMatchObject({ type: 5, data: { payload: { active: false } } });
      });

      it('carries a numeric timestamp on both the event and the entry', () => {
        const gate = createBlackoutState();
        const { added, provider, rec } = setup(gate);
        provider.start(options());
        gate.start();
        const entry = added.at(-1);
        expect(typeof (entry?.data as { timestamp: number }).timestamp).toBe('number');
        expect(entry?.timestamp).toBe((entry?.data as { timestamp: number }).timestamp);
        expect(rec.record).toHaveBeenCalledTimes(1);
      });

      it('emits no marker for a repeated start/stop, nor for a blackout that never recorded anything', () => {
        const gate = createBlackoutState();
        gate.start();
        const { added, provider } = setup(gate);
        provider.start(options()); // started blacked out: never recorded
        expect(markers(added)).toEqual([]);
        provider.startBlackout(); // already blacked out
        expect(markers(added)).toEqual([]);
      });

      it('no ORPHAN end marker: a blackout that began before recording (startInBlackout) ends without one', () => {
        const gate = createBlackoutState();
        gate.start();
        const { added, provider, rec } = setup(gate);
        provider.start(options());
        gate.end();
        expect(markers(added)).toEqual([]);
        expect(rec.record).toHaveBeenCalledTimes(1); // recording begins fresh, with no marker needed
      });

      it('the end marker is emitted only once per start marker (a second end adds none)', () => {
        const gate = createBlackoutState();
        const { added, provider } = setup(gate);
        provider.start(options());
        gate.start();
        gate.end();
        provider.stopBlackout();
        expect(markers(added)).toEqual([true, false]);
      });

      it('a finished cycle leaves no stale start flag: a later blackout that never recorded ends without a marker', () => {
        const gate = createBlackoutState();
        const { added, provider } = setup(gate);
        provider.start(options());
        gate.start();
        gate.end(); // [true, false]
        provider.stop();
        gate.start();
        provider.start(options()); // born inside a blackout: never records
        gate.end();
        expect(markers(added)).toEqual([true, false]);
      });

      it('a later blackout after an orphan-free cycle marks normally (state does not stick)', () => {
        const gate = createBlackoutState();
        gate.start();
        const { added, provider } = setup(gate);
        provider.start(options());
        gate.end();
        gate.start();
        gate.end();
        expect(markers(added)).toEqual([true, false]);
      });

      it('the end marker lands BEFORE the fresh snapshot the restarted recorder emits', () => {
        const gate = createBlackoutState();
        const order: string[] = [];
        let first = true;
        const record: ReplayRecordFn = vi.fn((o) => {
          // A real recorder emits its opening Meta + FullSnapshot synchronously from record().
          if (!first)
            (o.emit as (e: eventWithTime) => void)({
              type: 2,
              timestamp: 9,
              data: { node: { id: 1, type: 0, childNodes: [] } },
            } as never);
          first = false;
          return vi.fn();
        });
        const { init, added } = fakeInit();
        const provider = createReplayCaptureProvider({
          record,
          masking: resolveReplayMaskingOptions(),
          blackout: gate,
        });
        provider.init(init);
        provider.start(options());
        gate.start();
        gate.end();
        for (const e of added) {
          order.push(String((e.data as { type: number }).type));
        }
        expect(order).toEqual(['5', '5', '2']); // start marker, end marker, THEN the snapshot
      });

      it('emits no marker from a provider that was never started', () => {
        const { added, provider } = setup();
        provider.startBlackout();
        provider.stopBlackout();
        expect(added).toHaveLength(0);
      });
    });

    it('a manual stopBlackout() on a provider that was never started does not start recording', () => {
      const { rec, provider } = setup();
      provider.startBlackout();
      provider.stopBlackout();
      expect(rec.record).not.toHaveBeenCalled();
    });
  });

  it('stops the rrweb recorder on stop()', () => {
    const rec = fakeRecord();
    const provider = createReplayCaptureProvider({
      record: rec.record,
      masking: resolveReplayMaskingOptions(),
    });
    provider.init(fakeInit().init);
    provider.start(options());
    provider.stop();
    expect(rec.stop).toHaveBeenCalledTimes(1);
  });

  it('spreads a canvas config into the rrweb record options when provided (opt-in canvas)', () => {
    const { record, getOptions } = fakeRecord();
    const provider = createReplayCaptureProvider({
      record,
      masking: resolveReplayMaskingOptions(),
      canvas: {
        recordCanvas: true,
        sampling: { canvas: 2 },
        dataURLOptions: { type: 'image/webp', quality: 0.6 },
      },
    });
    provider.init(fakeInit().init);
    provider.start(options());

    const o = getOptions();
    expect(o?.recordCanvas).toBe(true);
    expect(o?.sampling?.canvas).toBe(2);
    expect(o?.dataURLOptions).toEqual({ type: 'image/webp', quality: 0.6 });
    expect(o?.maskAllText).toBe(true); // masking still applied alongside canvas
    expect(o?.recordCrossOriginIframes).toBe(false); // canvas does not disturb the other options
  });

  describe('canvas restarts are bounded (rrweb cannot release canvas workers / rAF loops)', () => {
    const canvas = {
      recordCanvas: true as const,
      sampling: { canvas: 2 },
      dataURLOptions: { type: 'image/webp', quality: 0.6 },
    };
    const cycle = (gate: ReturnType<typeof createBlackoutState>, n: number) => {
      for (let i = 0; i < n; i++) {
        gate.start();
        gate.end();
      }
    };

    it('restarts WITH canvas up to the bound, then continues DOM-only and reports once', () => {
      const gate = createBlackoutState();
      const calls: Array<boolean | undefined> = [];
      const record: ReplayRecordFn = vi.fn((o) => {
        calls.push(o.recordCanvas);
        return vi.fn();
      });
      const onError = vi.fn();
      const provider = createReplayCaptureProvider({
        record,
        masking: resolveReplayMaskingOptions(),
        canvas,
        blackout: gate,
        onError,
      });
      provider.init(fakeInit().init);
      provider.start(options());
      cycle(gate, 10);
      // 1 initial + 3 restarts keep canvas; every later start is DOM-only
      expect(calls.slice(0, 4)).toEqual([true, true, true, true]);
      expect(calls.slice(4).every((c) => c === undefined)).toBe(true);
      expect(calls).toHaveLength(11);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(String((onError.mock.calls[0]?.[0] as Error).message)).toMatch(/canvas/i);
    });

    it('a DOM-only recorder is never limited and never reports', () => {
      const gate = createBlackoutState();
      const record: ReplayRecordFn = vi.fn(() => vi.fn());
      const onError = vi.fn();
      const provider = createReplayCaptureProvider({
        record,
        masking: resolveReplayMaskingOptions(),
        blackout: gate,
        onError,
      });
      provider.init(fakeInit().init);
      provider.start(options());
      cycle(gate, 10);
      expect(record).toHaveBeenCalledTimes(11);
      expect(onError).not.toHaveBeenCalled();
    });

    // the bound-reached report went to the raw sink, so a THROWING onError escaped before `record()` ran and
    // left replay off until the next cycle (and the report would repeat or be lost).
    it('a throwing onError sink cannot leave replay off: the restart still happens, DOM-only', () => {
      const gate = createBlackoutState();
      const calls: Array<boolean | undefined> = [];
      const record: ReplayRecordFn = vi.fn((o) => {
        calls.push(o.recordCanvas);
        return vi.fn();
      });
      const onError = vi.fn(() => {
        throw new Error('sink exploded');
      });
      const provider = createReplayCaptureProvider({
        record,
        masking: resolveReplayMaskingOptions(),
        canvas,
        blackout: gate,
        onError,
      });
      provider.init(fakeInit().init);
      provider.start(options());
      expect(() => cycle(gate, 10)).not.toThrow();
      expect(calls).toHaveLength(11); // every restart reached record()
      expect(calls.slice(4).every((c) => c === undefined)).toBe(true); // DOM-only after the bound
      expect(onError).toHaveBeenCalledTimes(1); // reported once, not on every later start
    });

    it('works without an onError sink', () => {
      const gate = createBlackoutState();
      const record: ReplayRecordFn = vi.fn(() => vi.fn());
      const provider = createReplayCaptureProvider({
        record,
        masking: resolveReplayMaskingOptions(),
        canvas,
        blackout: gate,
      });
      provider.init(fakeInit().init);
      provider.start(options());
      expect(() => cycle(gate, 6)).not.toThrow();
    });
  });

  it('records NO canvas by default — recordCanvas/sampling/dataURLOptions stay absent (DOM-only)', () => {
    const { record, getOptions } = fakeRecord();
    const provider = createReplayCaptureProvider({
      record,
      masking: resolveReplayMaskingOptions(),
    });
    provider.init(fakeInit().init);
    provider.start(options());

    const o = getOptions();
    expect(o?.recordCanvas).toBeUndefined();
    expect(o?.sampling).toBeUndefined();
    expect(o?.dataURLOptions).toBeUndefined();
  });
});

describe('createReplayCaptureProvider — blocked-iframe guard on the emit path', () => {
  const frameSnapshot = (leak: string, withDoc = true) =>
    ({
      type: 2,
      timestamp: 10,
      data: {
        node: {
          id: 1,
          type: 0,
          childNodes: [
            {
              id: 2,
              type: 2,
              tagName: 'iframe',
              attributes: { rr_width: '1px', rr_height: '1px' },
              childNodes: withDoc ? [{ id: 3, type: 3, textContent: leak }] : [],
            },
          ],
        },
        initialOffset: { top: 0, left: 0 },
      },
    }) as unknown as eventWithTime;

  const started = (onError?: (e: unknown) => void) => {
    const f = fakeRecord();
    const { init, added } = fakeInit();
    const provider = createReplayCaptureProvider({
      record: f.record,
      masking: resolveReplayMaskingOptions(),
      ...(onError !== undefined ? { onError } : {}),
    });
    provider.init(init);
    provider.start(options());
    return { f, provider, added };
  };

  it('captures a blocked iframe as a placeholder even if the recorder emitted its content, and reports once', () => {
    const onError = vi.fn();
    const { f, added } = started(onError);
    f.emit(frameSnapshot('LEAK-ONE'));
    f.emit({
      type: 3,
      timestamp: 11,
      data: {
        source: 0,
        isAttachIframe: true,
        adds: [{ parentId: 2, nextId: null, node: { id: 4, type: 0, childNodes: [] } }],
        texts: [],
        attributes: [],
        removes: [],
      },
    } as unknown as eventWithTime);
    f.emit({
      type: 3,
      timestamp: 12,
      data: { source: 5, id: 4, text: 'LEAK-TWO', isChecked: false },
    } as unknown as eventWithTime);
    expect(JSON.stringify(added)).not.toContain('LEAK');
    expect(added).toHaveLength(1); // the (stripped) snapshot; the attach and the input were dropped
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('a throwing onError sink does not stop the stream', () => {
    const { f, added } = started(() => {
      throw new Error('sink');
    });
    expect(() => f.emit(frameSnapshot('LEAK'))).not.toThrow();
    expect(added).toHaveLength(1);
  });

  it('works without an onError sink', () => {
    const { f, added } = started();
    f.emit(frameSnapshot('LEAK'));
    expect(JSON.stringify(added)).not.toContain('LEAK');
  });

  it('does not touch a clean stream (the captured event is the emitted one)', () => {
    const { f, added } = started();
    const clean = frameSnapshot('x', false);
    f.emit(clean);
    expect(added[0]?.data).toBe(clean);
  });

  it('starts every recording session with a fresh guard (a restart forgets the previous ids)', () => {
    const onError = vi.fn();
    const { f, provider } = started(onError);
    f.emit(frameSnapshot('LEAK'));
    provider.checkout();
    f.emit(frameSnapshot('LEAK'));
    expect(onError).toHaveBeenCalledTimes(2); // once per session, not once per provider
  });

  it('hands the resolved block rules (not just the placeholder marker) to the guard', () => {
    const frame = (attributes: Record<string, unknown>) =>
      ({
        type: 2,
        timestamp: 10,
        data: {
          node: {
            id: 1,
            type: 2,
            tagName: 'iframe',
            attributes,
            childNodes: [{ id: 2, type: 3, textContent: 'LEAK' }],
          },
        },
      }) as unknown as eventWithTime;
    const run = (attributes: Record<string, unknown>, blockAllMedia = true) => {
      const f = fakeRecord();
      const { init, added } = fakeInit();
      const provider = createReplayCaptureProvider({
        record: f.record,
        masking: resolveReplayMaskingOptions({ blockAllMedia }),
      });
      provider.init(init);
      provider.start(options());
      f.emit(frame(attributes));
      return JSON.stringify(added);
    };
    expect(run({})).not.toContain('LEAK'); // the resolved blockSelector covers iframes
    expect(run({ class: 'rr-block' })).not.toContain('LEAK'); // rrweb's default block class
    expect(run({ class: 'bugsee-show' })).toContain('LEAK'); // the resolved unblockSelector opts it back in
    // media blocking off: a plain iframe is recorded, but rrweb's default block class still blocks one
    expect(run({}, false)).toContain('LEAK');
    expect(run({ class: 'rr-block' }, false)).not.toContain('LEAK');
  });

  it('a report that starts a blackout also stops the event that triggered it from being captured', () => {
    const holder: { provider?: ReturnType<typeof createReplayCaptureProvider> } = {};
    const f = fakeRecord();
    const { init, added } = fakeInit();
    holder.provider = createReplayCaptureProvider({
      record: f.record,
      masking: resolveReplayMaskingOptions(),
      onError: () => holder.provider?.startBlackout(),
    });
    holder.provider.init(init);
    holder.provider.start(options());
    f.emit(frameSnapshot('LEAK'));
    expect(real(added)).toEqual([]);
    expect(JSON.stringify(added)).not.toContain('LEAK');
  });

  it('a report that stops the recorder also stops the event that triggered it from being captured', () => {
    const holder: { provider?: ReturnType<typeof createReplayCaptureProvider> } = {};
    const f = fakeRecord();
    const { init, added } = fakeInit();
    holder.provider = createReplayCaptureProvider({
      record: f.record,
      masking: resolveReplayMaskingOptions(),
      onError: () => holder.provider?.stop(),
    });
    holder.provider.init(init);
    holder.provider.start(options());
    f.emit(frameSnapshot('LEAK'));
    expect(added).toEqual([]);
  });

  it('a report during the opening snapshot (before record() returned) that starts a blackout still stops that recorder', () => {
    const holder: { provider?: ReturnType<typeof createReplayCaptureProvider> } = {};
    const stop = vi.fn();
    const record: ReplayRecordFn = vi.fn((o) => {
      // rrweb emits its opening Meta + FullSnapshot synchronously, before record() returns
      (o.emit as (e: eventWithTime) => void)(frameSnapshot('LEAK'));
      return stop;
    });
    const { init, added } = fakeInit();
    holder.provider = createReplayCaptureProvider({
      record,
      masking: resolveReplayMaskingOptions(),
      onError: () => holder.provider?.startBlackout(),
    });
    holder.provider.init(init);
    holder.provider.start(options());
    expect(stop).toHaveBeenCalledTimes(1); // the handle of the recorder whose session already ended is not lost
    expect(JSON.stringify(added)).not.toContain('LEAK');
  });

  it('the handle of a live recorder is kept (stop() on the provider stops it)', () => {
    const f = fakeRecord();
    const { init } = fakeInit();
    const provider = createReplayCaptureProvider({
      record: f.record,
      masking: resolveReplayMaskingOptions(),
    });
    provider.init(init);
    provider.start(options());
    expect(f.stop).not.toHaveBeenCalled();
    provider.stop();
    expect(f.stop).toHaveBeenCalledTimes(1);
  });
});

describe('createReplayCaptureProvider: probing the rrweb patches once the recorder runs', () => {
  const setup = (blackout?: BlackoutGate) => {
    const f = fakeRecord();
    const { init } = fakeInit();
    const order: string[] = [];
    (f.record as ReturnType<typeof vi.fn>).mockImplementation(() => {
      order.push('record');
      return f.stop;
    });
    // Probes at once (a loaded document), and says so.
    const probePatches = vi.fn((done: () => void): (() => void) => {
      order.push('probe');
      done();
      return () => order.push('cancel');
    });
    const provider = createReplayCaptureProvider({
      record: f.record,
      masking: resolveReplayMaskingOptions(),
      probePatches,
      ...(blackout !== undefined ? { blackout } : {}),
    });
    provider.init(init);
    return { f, provider, probePatches, order };
  };

  it('probes once, right after the first recording started (its patches are in place), never again on a restart', () => {
    const { provider, probePatches, order } = setup();
    expect(probePatches).not.toHaveBeenCalled();
    provider.start(options());
    expect(order).toEqual(['record', 'probe']);
    provider.checkout();
    provider.startBlackout();
    provider.stopBlackout();
    provider.stop();
    expect(probePatches).toHaveBeenCalledTimes(1);
    expect(order).not.toContain('cancel'); // a probe that ran at once is never cancelled after
  });

  it('a recording ended while it was starting (a blackout begun from its opening events) is not probed; the next one is', () => {
    const { f, provider, probePatches, order } = setup();
    (f.record as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      order.push('record');
      provider.startBlackout();
      return f.stop;
    });
    provider.start(options());
    expect(f.stop).toHaveBeenCalledTimes(1); // the ended session's handle is stopped at once
    expect(probePatches).not.toHaveBeenCalled();
    provider.stopBlackout();
    expect(order).toEqual(['record', 'record', 'probe']);
  });

  it('waits for a recording: blacked out at start, it probes when the blackout ends', () => {
    const gate = createBlackoutState();
    gate.start();
    const { provider, probePatches, order } = setup(gate);
    provider.start(options());
    expect(probePatches).not.toHaveBeenCalled();
    gate.end();
    expect(order).toEqual(['record', 'probe']);
  });

  it('a recorder that did not start (no stop handle) is not probed; a throwing probe never stops the recording, nor is retried', () => {
    const { f, provider, probePatches } = setup();
    (f.record as ReturnType<typeof vi.fn>).mockImplementationOnce(() => undefined);
    provider.start(options());
    expect(probePatches).not.toHaveBeenCalled();
    probePatches.mockImplementationOnce(() => {
      throw new Error('probe');
    });
    expect(() => provider.checkout()).not.toThrow();
    expect(f.record).toHaveBeenCalledTimes(2);
    expect(probePatches).toHaveBeenCalledTimes(1);
    provider.checkout();
    expect(probePatches).toHaveBeenCalledTimes(1);
  });

  // A page still loading: the probe waits for `load` (and rrweb's own `load` work). A recording that ends first takes its patches with
  // it, so the waiting probe is cancelled and the NEXT recording is probed instead; only a probe that RAN is final.
  describe('a probe still waiting when its recording ends', () => {
    const deferred = (blackout?: BlackoutGate) => {
      const s = setup(blackout);
      const pending: Array<{ done: () => void; cancel: ReturnType<typeof vi.fn> }> = [];
      s.probePatches.mockImplementation((done) => {
        s.order.push('probe');
        const cancel = vi.fn(() => s.order.push('cancel'));
        pending.push({ done, cancel });
        return cancel;
      });
      return { ...s, pending };
    };

    it('a blackout begun and ended before it ran: cancelled, and the restarted recording is probed', () => {
      const { provider, probePatches, order, pending } = deferred();
      provider.start(options());
      provider.startBlackout();
      provider.stopBlackout();
      expect(order).toEqual(['record', 'probe', 'cancel', 'record', 'probe']);
      expect(pending[0]?.cancel).toHaveBeenCalledTimes(1);
      pending[1]?.done(); // the restarted recording's probe ran
      provider.checkout();
      expect(probePatches).toHaveBeenCalledTimes(2); // never again
      expect(pending[1]?.cancel).not.toHaveBeenCalled(); // a probe that ran is not cancelled by the checkout
    });

    it("stop() cancels it; a checkout re-arms it; a done from a cancelled probe's own past does not stop the next one", () => {
      const { provider, probePatches, pending } = deferred();
      provider.start(options());
      provider.checkout();
      expect(pending[0]?.cancel).toHaveBeenCalledTimes(1);
      expect(probePatches).toHaveBeenCalledTimes(2);
      provider.stop();
      expect(pending[1]?.cancel).toHaveBeenCalledTimes(1);
      provider.start(options());
      expect(probePatches).toHaveBeenCalledTimes(3);
      pending[2]?.done();
      provider.stop();
      expect(pending[2]?.cancel).not.toHaveBeenCalled();
      provider.start(options());
      expect(probePatches).toHaveBeenCalledTimes(3);
    });

    it('a recording that keeps running is probed once, however long its probe waits', () => {
      const { provider, probePatches } = deferred();
      provider.start(options());
      expect(probePatches).toHaveBeenCalledTimes(1);
      provider.start(options()); // a repeat start of a running provider
      expect(probePatches).toHaveBeenCalledTimes(1);
    });

    it('a cancel that throws never stops the recorder', () => {
      const { f, provider, pending } = deferred();
      provider.start(options());
      pending[0]?.cancel.mockImplementation(() => {
        throw new Error('cancel');
      });
      expect(() => provider.checkout()).not.toThrow();
      expect(f.record).toHaveBeenCalledTimes(2);
    });
  });
});

describe('createReplayCaptureProvider: URL attributes (key / code) in the recording', () => {
  const R = '%3Credacted%3E';
  const start = () => {
    const f = fakeRecord();
    const { init, added } = fakeInit();
    const errors: unknown[] = [];
    const provider = createReplayCaptureProvider({
      record: f.record,
      masking: resolveReplayMaskingOptions(),
      onError: (e) => errors.push(e),
    });
    provider.init(init);
    provider.start(options());
    return { f, added, errors };
  };

  it('scrubs a FullSnapshot and a Mutation before they are captured', () => {
    const { f, added } = start();
    f.emit({
      type: 2,
      timestamp: 1,
      data: {
        node: {
          type: 2,
          id: 1,
          tagName: 'img',
          attributes: { src: 'https://maps.googleapis.com/staticmap?key=AIzaSECRET1' },
          childNodes: [],
        },
      },
    } as never);
    f.emit({
      type: 3,
      timestamp: 2,
      data: {
        source: 0,
        texts: [],
        removes: [],
        adds: [],
        attributes: [{ id: 1, attributes: { href: '/cb?code=SECRET2' } }],
      },
    } as never);
    const json = JSON.stringify(added.map((e) => e.data));
    expect(json).not.toMatch(/SECRET/);
    expect(json).toContain(`staticmap?key=${R}`);
  });

  it('drops an event the pass cannot read and reports it', () => {
    const { f, added, errors } = start();
    const hostile = {
      type: 2,
      timestamp: 1,
      data: {
        node: {
          type: 2,
          get attributes(): never {
            throw new Error('boom');
          },
        },
      },
    } as never;
    f.emit(hostile);
    expect(real(added)).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it('a throwing onError sink never reaches the recorder', () => {
    const f = fakeRecord();
    const { init, added } = fakeInit();
    const provider = createReplayCaptureProvider({
      record: f.record,
      masking: resolveReplayMaskingOptions(),
      onError: () => {
        throw new Error('sink');
      },
    });
    provider.init(init);
    provider.start(options());
    expect(() =>
      f.emit({
        type: 2,
        timestamp: 1,
        data: {
          node: {
            get attributes(): never {
              throw new Error('x');
            },
          },
        },
      } as never),
    ).not.toThrow();
    expect(real(added)).toEqual([]);
  });
});

describe('createReplayCaptureProvider — onOpening (the held cold-start report waits for the base)', () => {
  const snap = (timestamp: number): eventWithTime =>
    ({
      type: 2,
      data: { node: { type: 0, childNodes: [], id: 1 } },
      timestamp,
    }) as unknown as eventWithTime;
  const setup = (extra: { blackout?: BlackoutGate; record?: ReplayRecordFn } = {}) => {
    const rec = fakeRecord();
    const { init, added } = fakeInit();
    // Whether the base was already in the store at each call (asserted by the tests: a throw here would be swallowed).
    const baseAtCall: boolean[] = [];
    const onOpening = vi.fn(() => {
      baseAtCall.push(real(added).some((e) => (e.data as { type: number }).type === 2));
    });
    const provider = createReplayCaptureProvider({
      record: extra.record ?? rec.record,
      masking: resolveReplayMaskingOptions(),
      onOpening,
      ...(extra.blackout !== undefined ? { blackout: extra.blackout } : {}),
    });
    provider.init(init);
    return { rec, provider, onOpening, baseAtCall };
  };

  it('fires once, when the first FullSnapshot was captured (a sliced one comes after record() returned)', () => {
    const { rec, provider, onOpening, baseAtCall } = setup();
    provider.start(options());
    expect(onOpening).not.toHaveBeenCalled();
    rec.emit(meta('https://x.test/'));
    expect(onOpening).not.toHaveBeenCalled();
    rec.emit(snap(6));
    expect(onOpening).toHaveBeenCalledTimes(1);
    rec.emit(snap(7)); // rrweb's own checkout: not an opening
    provider.stop();
    expect(onOpening).toHaveBeenCalledTimes(1);
    expect(baseAtCall).toEqual([true]); // the snapshot was captured before the caller was told
  });

  it('fires when the opening FullSnapshot is dropped (guard or scrub): no base comes from it, so no report waits for one', () => {
    // The guard drops a snapshot with no node tree as malformed.
    const a = setup();
    a.provider.start(options());
    a.rec.emit(meta('https://x.test/'));
    a.rec.emit({ type: 2, data: {}, timestamp: 6 } as never);
    expect(a.onOpening).toHaveBeenCalledTimes(1);
    expect(a.onOpening).toHaveBeenCalledWith(undefined); // dropped: no base to read back
    expect(a.baseAtCall).toEqual([false]);
    a.rec.emit(snap(7)); // the next checkout's base: settled already, not again
    expect(a.onOpening).toHaveBeenCalledTimes(1);

    // The URL pass cannot read it: dropped (fail closed) and reported.
    const b = setup();
    b.provider.start(options());
    b.rec.emit({
      type: 2,
      timestamp: 6,
      data: {
        node: {
          type: 2,
          get attributes(): never {
            throw new Error('boom');
          },
        },
      },
    } as never);
    expect(b.onOpening).toHaveBeenCalledTimes(1);
    expect(b.baseAtCall).toEqual([false]);
  });

  it('a checkout before the opening snapshot does not settle it: the restarted recorder brings one', () => {
    const { rec, provider, onOpening } = setup();
    provider.start(options());
    provider.checkout();
    expect(onOpening).not.toHaveBeenCalled();
    rec.emit(snap(6));
    expect(onOpening).toHaveBeenCalledTimes(1);
  });

  it('fires when none will come: stop or blackout before the snapshot, a blackout at start, no handle', () => {
    const a = setup();
    a.provider.start(options());
    a.provider.stop();
    expect(a.onOpening).toHaveBeenCalledTimes(1);

    const b = setup();
    b.provider.start(options());
    b.provider.startBlackout();
    expect(b.onOpening).toHaveBeenCalledTimes(1);
    b.provider.stopBlackout();
    b.rec.emit(snap(9));
    // The end of the blackout is a new opening: its base is reported too (a report frozen meanwhile waits for it).
    expect(b.onOpening.mock.calls).toEqual([[undefined], [9]]);

    const gate = createBlackoutState();
    gate.start();
    const c = setup({ blackout: gate });
    c.provider.start(options());
    expect(c.onOpening).toHaveBeenCalledTimes(1);

    const d = setup({ record: vi.fn(() => undefined) });
    d.provider.start(options());
    expect(d.onOpening).toHaveBeenCalledTimes(1);
    for (const x of [a, c, d]) expect(x.baseAtCall).toEqual([false]);
    expect(b.baseAtCall).toEqual([false, true]);
  });

  it('a throwing onOpening never reaches the recording', () => {
    const rec = fakeRecord();
    const { init, added } = fakeInit();
    const provider = createReplayCaptureProvider({
      record: rec.record,
      masking: resolveReplayMaskingOptions(),
      onOpening: () => {
        throw new Error('host');
      },
    });
    provider.init(init);
    provider.start(options());
    expect(() => rec.emit(snap(6))).not.toThrow();
    rec.emit(evt(7));
    expect(real(added).map((e) => e.timestamp)).toEqual([6, 7]);
  });
  it('a checkout is a new opening: it fires again when that snapshot is captured (a report held across a restart)', () => {
    const { rec, provider, onOpening, baseAtCall } = setup();
    provider.start(options());
    rec.emit(snap(6));
    expect(onOpening).toHaveBeenCalledTimes(1);
    provider.checkout();
    expect(onOpening).toHaveBeenCalledTimes(1); // the new snapshot is sliced: not yet
    rec.emit(meta('https://x.test/'));
    rec.emit(snap(7));
    expect(onOpening).toHaveBeenCalledTimes(2);
    rec.emit(snap(8)); // rrweb's own later checkout: not a requested opening
    expect(onOpening).toHaveBeenCalledTimes(2);
    expect(baseAtCall).toEqual([true, true]);
    expect(onOpening.mock.calls).toEqual([[6], [7]]); // each captured base, by its timestamp
  });

  it('a checkout during a blackout settles at once (no snapshot comes from it), and before start does nothing', () => {
    let active = false;
    const listeners: ((a: boolean) => void)[] = [];
    const blackout = {
      isActive: () => active,
      onChange: (cb: (a: boolean) => void) => {
        listeners.push(cb);
        return () => {};
      },
    } as unknown as BlackoutGate;
    const { rec, provider, onOpening } = setup({ blackout });
    provider.checkout(); // not started
    expect(onOpening).not.toHaveBeenCalled();
    provider.start(options());
    rec.emit(snap(6));
    expect(onOpening).toHaveBeenCalledTimes(1);
    active = true;
    for (const l of listeners) l(true);
    provider.checkout();
    expect(onOpening).toHaveBeenCalledTimes(2);
    expect(onOpening).toHaveBeenLastCalledWith(undefined); // no base from this request
  });

  it('calls onRebase before a restart (checkout, blackout end), never for a request that records nothing', () => {
    let active = false;
    const listeners: ((a: boolean) => void)[] = [];
    const blackout = {
      isActive: () => active,
      onChange: (cb: (a: boolean) => void) => {
        listeners.push(cb);
        return () => {};
      },
    } as unknown as BlackoutGate;
    const rec = fakeRecord();
    const order: string[] = [];
    const provider = createReplayCaptureProvider({
      record: Object.assign(
        vi.fn((o: Parameters<ReplayRecordFn>[0]) => {
          order.push('record');
          return rec.record(o);
        }),
        {},
      ) as ReplayRecordFn,
      masking: resolveReplayMaskingOptions(),
      blackout,
      onOpening: (base) => order.push(`opening:${base}`),
      onRebase: () => {
        order.push('rebase');
        throw new Error('host'); // swallowed
      },
    });
    provider.init(fakeInit().init);
    provider.checkout(); // not started: nothing
    provider.start(options());
    rec.emit(snap(6));
    provider.checkout();
    rec.emit(snap(7));
    active = true;
    for (const l of listeners) l(true);
    provider.checkout(); // blacked out: settles at once, no rebase
    active = false;
    for (const l of listeners) l(false);
    rec.emit(snap(8));
    expect(order).toEqual([
      'record',
      'opening:6',
      'rebase',
      'record',
      'opening:7',
      'opening:undefined',
      'rebase',
      'record',
      'opening:8',
    ]);
  });

  it('a dropped opening does not settle the wait when its report restarted the recording: the new session settles it', () => {
    const rec = fakeRecord();
    const { init } = fakeInit();
    const onOpening = vi.fn();
    let restarted = false;
    const provider = createReplayCaptureProvider({
      record: rec.record,
      masking: resolveReplayMaskingOptions(),
      onOpening,
      onError: () => {
        // The host reacts to the dropped snapshot by restarting the recording (a fresh snapshot).
        if (!restarted) {
          restarted = true;
          provider.checkout();
        }
      },
    });
    provider.init(init);
    provider.start(options());
    const oldEmit = rec.latestEmit();
    oldEmit({
      type: 2,
      timestamp: 6,
      data: {
        node: {
          type: 2,
          get attributes(): never {
            throw new Error('boom');
          },
        },
      },
    } as never);
    expect(restarted).toBe(true);
    expect(onOpening).not.toHaveBeenCalled(); // the old session's drop is not the new one's base
    rec.emit({
      type: 2,
      data: { node: { type: 0, childNodes: [], id: 1 } },
      timestamp: 7,
    } as never);
    expect(onOpening).toHaveBeenCalledTimes(1);
  });

  it('the same for a FullSnapshot the guard drops (malformed) when its report restarted the recording', () => {
    const rec = fakeRecord();
    const onOpening = vi.fn();
    let restarted = false;
    const provider = createReplayCaptureProvider({
      record: rec.record,
      masking: resolveReplayMaskingOptions(),
      onOpening,
      onError: () => {
        if (!restarted) {
          restarted = true;
          provider.checkout();
        }
      },
    });
    provider.init(fakeInit().init);
    provider.start(options());
    rec.latestEmit()({ type: 2, data: {}, timestamp: 6 } as never);
    expect(restarted).toBe(true);
    expect(onOpening).not.toHaveBeenCalled();
    rec.emit({
      type: 2,
      data: { node: { type: 0, childNodes: [], id: 1 } },
      timestamp: 7,
    } as never);
    expect(onOpening).toHaveBeenCalledTimes(1);
  });
});

describe('createReplayCaptureProvider — prepareSnapshot() (a report cuts the stream: flush what rrweb holds)', () => {
  function withFlush(flush = vi.fn()) {
    const rec = fakeRecord();
    const record = Object.assign(rec.record, { flush });
    const errors: unknown[] = [];
    const { init, added } = fakeInit();
    const provider = createReplayCaptureProvider({
      record,
      masking: resolveReplayMaskingOptions(),
      onError: (e) => errors.push(e),
    });
    provider.init(init);
    return { provider, rec, flush, errors, added };
  }

  it('flushes the running recorder, and what it emits then is captured before the snapshot', () => {
    const t = withFlush();
    t.provider.start(options());
    t.flush.mockImplementation(() => t.rec.emit(evt(7)));
    t.provider.prepareSnapshot?.({ start: 0, end: 10 });
    expect(t.flush).toHaveBeenCalledTimes(1);
    expect(real(t.added).map((e) => e.timestamp)).toEqual([7]);
  });

  it('does nothing before start, after stop, or during a blackout', () => {
    const t = withFlush();
    t.provider.prepareSnapshot?.({ start: 0, end: 10 });
    t.provider.start(options());
    t.provider.startBlackout();
    t.provider.prepareSnapshot?.({ start: 0, end: 10 });
    t.provider.stopBlackout();
    t.provider.stop();
    t.provider.prepareSnapshot?.({ start: 0, end: 10 });
    expect(t.flush).not.toHaveBeenCalled();
  });

  it('works with a record function that has no flush (an older recorder)', () => {
    const rec = fakeRecord();
    const provider = createReplayCaptureProvider({
      record: rec.record,
      masking: resolveReplayMaskingOptions(),
    });
    provider.init(fakeInit().init);
    provider.start(options());
    expect(() => provider.prepareSnapshot?.({ start: 0, end: 10 })).not.toThrow();
  });

  it('reports a failing flush to onError and never throws into the report (nor when onError throws)', () => {
    const boom = new Error('flush failed');
    const t = withFlush(
      vi.fn(() => {
        throw boom;
      }),
    );
    t.provider.start(options());
    expect(() => t.provider.prepareSnapshot?.({ start: 0, end: 10 })).not.toThrow();
    expect(t.errors).toEqual([boom]);

    const rec = fakeRecord();
    const provider = createReplayCaptureProvider({
      record: Object.assign(rec.record, {
        flush: () => {
          throw boom;
        },
      }),
      masking: resolveReplayMaskingOptions(),
      onError: () => {
        throw new Error('sink');
      },
    });
    provider.init(fakeInit().init);
    provider.start(options());
    expect(() => provider.prepareSnapshot?.({ start: 0, end: 10 })).not.toThrow();
  });
});

describe('createReplayCaptureProvider — adaptive checkout cadence (#485)', () => {
  const metaEvt = (timestamp: number): eventWithTime =>
    ({ type: 4, data: { href: 'https://a.test/', width: 1, height: 2 }, timestamp }) as never;
  const snapEvt = (timestamp: number): eventWithTime =>
    ({ type: 2, data: { node: {}, initialOffset: { top: 0, left: 0 } }, timestamp }) as never;

  /** A record fn that also has rrweb's static `takeFullSnapshot`. */
  const withSnapshot = (f: ReturnType<typeof fakeRecord>) => {
    const takeFullSnapshot = vi.fn();
    Object.assign(f.record, { takeFullSnapshot });
    return takeFullSnapshot;
  };

  /** A provider with a manual clock; `snapshot(cost)` plays one Meta + FullSnapshot that took `cost` ms. */
  const setup = (
    adaptive: { maxEveryNms: number; costFactor?: number } | undefined,
    base = 30_000,
    snapshotFn = true,
  ) => {
    const f = fakeRecord();
    const take = snapshotFn ? withSnapshot(f) : undefined;
    const { init, added } = fakeInit();
    let clock = 0;
    const onError = vi.fn();
    const provider = createReplayCaptureProvider({
      record: f.record,
      masking: resolveReplayMaskingOptions(),
      checkoutEveryNms: base,
      ...(adaptive !== undefined ? { adaptiveCheckout: adaptive } : {}),
      now: () => clock,
      onError,
    });
    provider.init(init);
    provider.start(options());
    const snapshot = (at: number, cost: number) => {
      f.emit(metaEvt(at));
      clock += cost;
      f.emit(snapEvt(at));
    };
    return { f, take, added, provider, snapshot, onError, tick: (ms: number) => (clock += ms) };
  };

  it('hands the cadence to the recorder (no rrweb checkout) and snapshots itself once the interval passed', () => {
    const { f, take, snapshot } = setup({ maxEveryNms: 60_000 });
    expect(f.getOptions()?.checkoutEveryNms).toBeUndefined();
    snapshot(0, 5); // cheap: the interval stays the base
    f.emit(evt(30_000)); // not past it yet (strictly greater)
    expect(take).not.toHaveBeenCalled();
    f.emit(evt(30_001));
    expect(take).toHaveBeenCalledTimes(1);
    expect(take).toHaveBeenCalledWith(true);
  });

  it('keeps the base cadence for a cheap snapshot (small DOMs behave as before)', () => {
    const { f, take, snapshot } = setup({ maxEveryNms: 60_000 });
    snapshot(0, 89); // 89 * 300 = 26.7 s < base
    f.emit(evt(30_001));
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('stretches the interval to cost x factor for an expensive snapshot, up to the ceiling', () => {
    const { f, take, snapshot } = setup({ maxEveryNms: 60_000 });
    snapshot(0, 150); // 45 s
    f.emit(evt(44_999));
    expect(take).not.toHaveBeenCalled();
    f.emit(evt(45_001));
    expect(take).toHaveBeenCalledTimes(1);

    const capped = setup({ maxEveryNms: 60_000 });
    capped.snapshot(0, 5_000); // 1500 s -> ceiling
    capped.f.emit(evt(59_999));
    expect(capped.take).not.toHaveBeenCalled();
    capped.f.emit(evt(60_001));
    expect(capped.take).toHaveBeenCalledTimes(1);
  });

  it('honours a custom cost factor', () => {
    const { f, take, snapshot } = setup({ maxEveryNms: 600_000, costFactor: 1000 });
    snapshot(0, 50); // 50 s
    f.emit(evt(49_999));
    expect(take).not.toHaveBeenCalled();
    f.emit(evt(50_001));
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('never goes below the base even when the ceiling is below it', () => {
    const { f, take, snapshot } = setup({ maxEveryNms: 10_000 }, 30_000);
    snapshot(0, 5_000);
    f.emit(evt(29_999));
    expect(take).not.toHaveBeenCalled();
    f.emit(evt(30_001));
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('re-measures on every snapshot (a DOM that shrank gets the short cadence back)', () => {
    const { f, take, snapshot } = setup({ maxEveryNms: 60_000 });
    snapshot(0, 200); // 60 s
    snapshot(60_001, 2); // the checkout is cheap now
    f.emit(evt(90_001));
    expect(take).not.toHaveBeenCalled(); // 30_000 after 60_001 is 90_001, strictly greater needed
    f.emit(evt(90_002));
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('does not re-request while its own snapshot is being taken, and ignores Meta/FullSnapshot as triggers', () => {
    const { f, take, snapshot } = setup({ maxEveryNms: 60_000 });
    snapshot(0, 5);
    f.emit(evt(31_000));
    f.emit(evt(31_001)); // the snapshot has not landed yet (a fake): no second request
    expect(take).toHaveBeenCalledTimes(1);
    f.emit(metaEvt(99_000));
    f.emit(snapEvt(99_000));
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('times a snapshot from its request: a sliced pass emits its Meta at the end, with the FullSnapshot', () => {
    // The opening one: requested by record() at start; the Meta and FullSnapshot land together 150 ms later.
    const { f, take, tick } = setup({ maxEveryNms: 60_000 });
    tick(150);
    f.emit(metaEvt(0));
    f.emit(snapEvt(0));
    f.emit(evt(44_999));
    expect(take).not.toHaveBeenCalled(); // 150 x 300 = 45 s, not the base
    f.emit(evt(45_001));
    expect(take).toHaveBeenCalledTimes(1);
    // A checkout the provider requested: timed from takeFullSnapshot(), again with a late Meta.
    tick(200);
    f.emit(metaEvt(45_001));
    f.emit(snapEvt(45_001));
    f.emit(evt(45_001 + 59_999));
    expect(take).toHaveBeenCalledTimes(1); // 200 x 300 = 60 s
    f.emit(evt(45_001 + 60_001));
    expect(take).toHaveBeenCalledTimes(2);
  });

  it("prefers the recorder's own cost (P26) over the wall span of a sliced pass, plus the sink's own work", () => {
    const { f, take, tick } = setup({ maxEveryNms: 600_000 });
    let recorderCost: number | undefined = 140;
    Object.assign(f.record, { lastSnapshotCost: () => recorderCost });
    tick(5_000); // the pass spans 5 s of wall time, mostly the page's own tasks between slices
    f.emit(metaEvt(0));
    f.emit(snapEvt(0)); // the sink's own work takes no fake time here
    f.emit(evt(41_999));
    expect(take).not.toHaveBeenCalled(); // 140 x 300 = 42 s, not 5000 x 300
    f.emit(evt(42_001));
    expect(take).toHaveBeenCalledTimes(1);

    // An unusable value (missing, not finite, negative, throwing) falls back to the span since the request.
    for (const bad of [undefined, Number.NaN, -1, 'throw'] as const) {
      const t = setup({ maxEveryNms: 600_000 });
      Object.assign(t.f.record, {
        lastSnapshotCost: () => {
          if (bad === 'throw') throw new Error('boom');
          return bad;
        },
      });
      t.tick(200);
      t.f.emit(metaEvt(0));
      t.f.emit(snapEvt(0));
      t.f.emit(evt(59_999));
      expect(t.take, String(bad)).not.toHaveBeenCalled(); // 200 x 300 = 60 s
      t.f.emit(evt(60_001));
      expect(t.take, String(bad)).toHaveBeenCalledTimes(1);
    }
    recorderCost = undefined;
  });

  it("adds the sink's own work on the FullSnapshot to the recorder's cost", () => {
    const f = fakeRecord();
    Object.assign(f.record, { takeFullSnapshot: vi.fn(), lastSnapshotCost: () => 100 });
    let clock = 0;
    const provider = createReplayCaptureProvider({
      record: f.record,
      masking: resolveReplayMaskingOptions(),
      checkoutEveryNms: 30_000,
      adaptiveCheckout: { maxEveryNms: 600_000 },
      // Each clock read inside the sink's handling of the FullSnapshot advances 25 ms: the read when it arrives and the
      // one at the end of its handling are 25 ms apart.
      now: () => (clock += 25),
    });
    provider.init(fakeInit().init);
    provider.start(options());
    f.emit(metaEvt(0));
    f.emit(snapEvt(0));
    const take = (f.record as unknown as { takeFullSnapshot: ReturnType<typeof vi.fn> })
      .takeFullSnapshot;
    f.emit(evt(37_499));
    expect(take).not.toHaveBeenCalled(); // (100 + 25) x 300 = 37.5 s
    f.emit(evt(37_501));
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('a FullSnapshot without a preceding Meta keeps the current interval', () => {
    const { f, take } = setup({ maxEveryNms: 60_000 });
    f.emit(snapEvt(0));
    f.emit(evt(30_001));
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('a measurement is used once: a later bare FullSnapshot does not re-use a stale start', () => {
    const { f, take, snapshot, tick } = setup({ maxEveryNms: 60_000 });
    snapshot(0, 5);
    tick(1_000_000);
    f.emit(snapEvt(1_000));
    f.emit(evt(31_001));
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('reports a throwing takeFullSnapshot once per interval and keeps recording', () => {
    const { f, take, onError, added } = setup({ maxEveryNms: 60_000 });
    take?.mockImplementation(() => {
      throw new Error('not recording');
    });
    f.emit(snapEvt(0));
    f.emit(evt(30_001));
    f.emit(evt(30_002));
    expect(take).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(real(added)).toHaveLength(3);
    // a throwing sink never reaches the recorder
    onError.mockImplementation(() => {
      throw new Error('sink');
    });
    expect(() => f.emit(evt(60_003))).not.toThrow();
  });

  it('is off without adaptiveCheckout: rrweb gets the static interval and the provider never snapshots', () => {
    const { f, take } = setup(undefined, 15_000);
    expect(f.getOptions()?.checkoutEveryNms).toBe(15_000);
    f.emit(snapEvt(0));
    f.emit(evt(999_999));
    expect(take).not.toHaveBeenCalled();
  });

  it('falls back to the static interval when the record fn cannot take a snapshot', () => {
    const { f } = setup({ maxEveryNms: 60_000 }, 15_000, false);
    expect(f.getOptions()?.checkoutEveryNms).toBe(15_000);
  });

  it('starts every recording session at the base interval (a restart forgets the measured cost)', () => {
    const { f, take, snapshot, provider } = setup({ maxEveryNms: 60_000 });
    snapshot(0, 200);
    provider.checkout();
    f.emit(snapEvt(100_000));
    f.emit(evt(130_001));
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('only incremental events start a checkout, and not an iframe attach (as in rrweb)', () => {
    const { f, take } = setup({ maxEveryNms: 60_000 });
    f.emit(snapEvt(0));
    f.emit({ type: 5, data: { tag: 'x', payload: {} }, timestamp: 40_000 } as never);
    f.emit({ type: 6, data: { plugin: 'p', payload: {} }, timestamp: 40_000 } as never);
    f.emit({ type: 0, data: {}, timestamp: 40_000 } as never);
    f.emit({
      type: 3,
      data: { source: 0, isAttachIframe: true, adds: [], removes: [], texts: [], attributes: [] },
      timestamp: 40_000,
    } as never);
    expect(take).not.toHaveBeenCalled();
    f.emit(evt(40_001));
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('still checks out when the opening FullSnapshot was dropped (counted from the first incremental event)', () => {
    const { f, take } = setup({ maxEveryNms: 60_000 });
    f.emit(metaEvt(0)); // the opening snapshot never arrives
    f.emit(evt(1_000));
    expect(take).not.toHaveBeenCalled();
    f.emit(evt(31_000));
    expect(take).not.toHaveBeenCalled();
    f.emit(evt(31_001));
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('a restarted session takes no snapshot before its own opening one (no stale base)', () => {
    const { f, take, snapshot, provider } = setup({ maxEveryNms: 60_000 });
    snapshot(0, 5);
    provider.checkout();
    f.emit(evt(500_000)); // an incremental event before the new session's snapshot
    expect(take).not.toHaveBeenCalled();
  });

  it('a restarted session discards a Meta whose snapshot never came', () => {
    const { f, take, tick, provider } = setup({ maxEveryNms: 60_000 });
    f.emit(metaEvt(0)); // measured start, no snapshot
    tick(1_000_000);
    provider.checkout(); // the new session times its own snapshot from here
    f.emit(snapEvt(0)); // must keep the base interval, not 1e6 x 300
    f.emit(evt(30_001));
    expect(take).toHaveBeenCalledTimes(1);
  });

  it('does not snapshot for events a dropped session or a blackout would discard', () => {
    const { f, take, snapshot, provider } = setup({ maxEveryNms: 60_000 });
    snapshot(0, 5);
    const dead = f.latestEmit();
    provider.startBlackout();
    dead(evt(99_999));
    expect(take).not.toHaveBeenCalled();
  });

  /** Real default clock: a snapshot costing `cost` ms must stretch the interval (cost 150 x 300 = 45 s). */
  const defaultClockStretches = (advance: (ms: number) => void) => {
    const f = fakeRecord();
    const take = withSnapshot(f);
    const provider = createReplayCaptureProvider({
      record: f.record,
      masking: resolveReplayMaskingOptions(),
      checkoutEveryNms: 30_000,
      adaptiveCheckout: { maxEveryNms: 60_000 },
    });
    provider.init(fakeInit().init);
    provider.start(options());
    f.emit(metaEvt(0));
    advance(150);
    f.emit(snapEvt(0));
    f.emit(evt(40_000));
    expect(take).not.toHaveBeenCalled();
    f.emit(evt(45_001));
    expect(take).toHaveBeenCalledTimes(1);
  };

  it('measures with performance.now by default', () => {
    let t = 1000;
    vi.stubGlobal('performance', { now: () => t });
    try {
      defaultClockStretches((ms) => {
        t += ms;
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('measures with Date.now when the host has no performance clock', () => {
    vi.useFakeTimers();
    vi.stubGlobal('performance', undefined);
    try {
      defaultClockStretches((ms) => vi.advanceTimersByTime(ms));
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each([
    ['maxEveryNms NaN', { maxEveryNms: Number.NaN }, 30_000],
    ['costFactor NaN', { maxEveryNms: 60_000, costFactor: Number.NaN }, 30_000],
    ['base NaN', { maxEveryNms: 60_000 }, Number.NaN],
    ['base 0', { maxEveryNms: 60_000 }, 0],
    ['base Infinity', { maxEveryNms: 60_000 }, Number.POSITIVE_INFINITY],
  ])('invalid cadence input (%s) never makes it snapshot per event: rrweb keeps its static option', (_n, adaptive, base) => {
    const { f, take } = setup(adaptive, base);
    expect(f.getOptions()?.checkoutEveryNms).toBe(base);
    f.emit(snapEvt(0));
    f.emit(evt(999_999));
    expect(take).not.toHaveBeenCalled();
  });
});

describe('createReplayCaptureProvider — the show-password stamp (#770)', () => {
  /** An observer that logs its lifecycle, so the ORDER against `record()` / `takeFullSnapshot()` / `flush()` is visible. */
  const watched = (target: object = {}, calls: string[] = [], blackout?: BlackoutGate) => {
    class Observer {
      observe() {
        calls.push('observe');
      }
      disconnect() {
        calls.push('disconnect');
      }
      takeRecords() {
        calls.push('drain');
        return [];
      }
    }
    const record = Object.assign(
      vi.fn((_o: unknown) => {
        calls.push('record');
        return () => undefined;
      }),
      {
        takeFullSnapshot: vi.fn(() => calls.push('takeFullSnapshot')),
        flush: vi.fn(() => calls.push('flush')),
      },
    ) as unknown as ReplayRecordFn;
    const { init } = fakeInit();
    const provider = createReplayCaptureProvider({
      record,
      masking: resolveReplayMaskingOptions(),
      sensitiveStamp: { target, observer: Observer as never },
      adaptiveCheckout: { maxEveryNms: 500 },
      checkoutEveryNms: 10,
      ...(blackout !== undefined ? { blackout } : {}),
    });
    provider.init(init);
    return { provider, calls, record };
  };

  it('installs its observer before the recorder exists and drains before every snapshot the recorder starts', () => {
    const { provider, calls } = watched();
    provider.start(options());
    expect(calls).toEqual(['observe', 'drain', 'record']);
    calls.length = 0;
    provider.checkout();
    expect(calls).toEqual(['drain', 'record']);
  });

  it('scans the page for latched reveals and unreached roots at the install, and again at every restart but not twice for the first start (#782)', () => {
    const calls: string[] = [];
    const target = {
      querySelectorAll: (selector: string) => {
        calls.push(`scan:${selector}`);
        return [];
      },
    };
    const { provider } = watched(target, calls);
    provider.start(options());
    // the install's scan only (nothing changed before the first #begin), then drain and record
    expect(calls).toEqual(['observe', 'scan:input', 'scan:*', 'drain', 'record']);
    calls.length = 0;
    provider.checkout(); // a restart: #begin again, its rescan AFTER the drain and BEFORE record
    expect(calls).toEqual(['drain', 'scan:input', 'scan:*', 'record']);
  });

  it('a blackout active at start defers the first snapshot: the rescan happens when it begins, not before (#782)', () => {
    const calls: string[] = [];
    const target = {
      querySelectorAll: (selector: string) => {
        calls.push(`scan:${selector}`);
        return [];
      },
    };
    const gate = createBlackoutState();
    gate.start();
    const { provider } = watched(target, calls, gate);
    provider.start(options());
    expect(calls).toEqual(['observe', 'scan:input', 'scan:*']); // the install's scan, no snapshot
    calls.length = 0;
    gate.end(); // the snapshot begins now: it must not rely on the (arbitrarily old) install scan
    expect(calls).toEqual(['drain', 'scan:input', 'scan:*', 'record']);
  });

  it('drains on every event the recorder emits (rrweb takes its own static checkout right after its emit)', () => {
    const { provider, calls, record } = watched();
    provider.start(options());
    const emit = (record as unknown as { mock: { calls: [{ emit: (e: unknown) => void }][] } }).mock
      .calls[0]?.[0].emit;
    calls.length = 0;
    emit?.(evt(1));
    expect(calls[0]).toBe('drain');
  });

  it('drains before a report-time flush', () => {
    const { provider, calls } = watched();
    provider.start(options());
    calls.length = 0;
    provider.prepareSnapshot?.({ start: 0, end: 10 });
    expect(calls).toEqual(['drain', 'flush']);
  });

  it('drains before an adaptive checkout takes its snapshot', () => {
    const { provider, calls, record } = watched();
    provider.start(options());
    const emit = (record as unknown as { mock: { calls: [{ emit: (e: unknown) => void }][] } }).mock
      .calls[0]?.[0].emit;
    calls.length = 0;
    emit?.(evt(1)); // starts the interval
    emit?.(evt(100_000)); // past it: the provider asks rrweb for a snapshot
    expect(calls).toEqual(['drain', 'drain', 'takeFullSnapshot']); // the emit that asks for the snapshot drains first
  });

  it('disconnects on stop and installs a fresh one on the next start', () => {
    const { provider, calls } = watched();
    provider.start(options());
    provider.stop();
    expect(calls).toContain('disconnect');
    calls.length = 0;
    provider.start(options());
    expect(calls[0]).toBe('observe');
  });
});
