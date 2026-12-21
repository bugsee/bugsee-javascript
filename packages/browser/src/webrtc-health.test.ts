import { describe, expect, it, vi } from 'vitest';
import {
  createWebRtcBreadcrumbProvider,
  createWebRtcStatsProducer,
  WEBRTC_STATS_INTERVAL_MS,
  webRtcIceErrorBreadcrumb,
  webRtcStateBreadcrumb,
} from './webrtc-health';
import type { WebRtcEvents, WebRtcSample, WebRtcSource } from './webrtc-source';

class FakeSource implements WebRtcSource {
  readonly listeners: { [K in keyof WebRtcEvents]: Set<(p: WebRtcEvents[K]) => void> } = {
    state: new Set(),
    iceerror: new Set(),
  };
  next: Promise<WebRtcSample | undefined> | (() => Promise<WebRtcSample | undefined>) =
    Promise.resolve(undefined);
  sampleCalls = 0;
  on<K extends keyof WebRtcEvents>(key: K, fn: (p: WebRtcEvents[K]) => void): () => void {
    this.listeners[key].add(fn as never);
    return () => this.listeners[key].delete(fn as never);
  }
  fire<K extends keyof WebRtcEvents>(key: K, payload: WebRtcEvents[K]): void {
    for (const fn of [...this.listeners[key]]) (fn as (p: WebRtcEvents[K]) => void)(payload);
  }
  sample(): Promise<WebRtcSample | undefined> {
    this.sampleCalls++;
    return typeof this.next === 'function' ? this.next() : this.next;
  }
}

describe('breadcrumb builders', () => {
  it('marks failed and disconnected as warnings, with their own categories', () => {
    expect(webRtcStateBreadcrumb({ kind: 'peer', state: 'failed' })).toStrictEqual({
      type: 'system',
      category: 'webrtc.connection',
      level: 'warning',
      message: 'WebRTC peer connection failed',
      data: { state: 'failed' },
    });
    expect(webRtcStateBreadcrumb({ kind: 'ice', state: 'disconnected' }, 3)).toStrictEqual({
      type: 'system',
      category: 'webrtc.ice',
      level: 'warning',
      message: 'WebRTC ICE connection disconnected',
      data: { state: 'disconnected', suppressed: 3 },
    });
    expect(webRtcStateBreadcrumb({ kind: 'peer', state: 'connected' }).level).toBe('info');
  });

  it('describes an ICE candidate error', () => {
    expect(
      webRtcIceErrorBreadcrumb({ errorCode: 701, errorText: 't', url: 'turn:h:1' }),
    ).toStrictEqual({
      type: 'system',
      category: 'webrtc.ice_error',
      level: 'warning',
      message: 'WebRTC ICE candidate error 701',
      data: { errorCode: 701, errorText: 't', url: 'turn:h:1' },
    });
    const bare = webRtcIceErrorBreadcrumb({}, 2);
    expect(bare.message).toBe('WebRTC ICE candidate error');
    expect(bare.data).toStrictEqual({ suppressed: 2 });
  });
});

describe('createWebRtcBreadcrumbProvider', () => {
  const setup = (now = () => 0) => {
    const source = new FakeSource();
    const crumbs: Array<{ category?: string; data?: Record<string, unknown> }> = [];
    const provider = createWebRtcBreadcrumbProvider(source, (c) => crumbs.push(c), now);
    return { source, crumbs, provider };
  };

  it('forwards state changes and ICE errors while started, and stops listening on stop', () => {
    const { source, crumbs, provider } = setup();
    provider.start({} as never);
    source.fire('state', { kind: 'peer', state: 'failed' });
    source.fire('iceerror', { errorCode: 701 });
    expect(crumbs.map((c) => c.category)).toEqual(['webrtc.connection', 'webrtc.ice_error']);
    provider.stop();
    expect(source.listeners.state.size + source.listeners.iceerror.size).toBe(0);
    source.fire('state', { kind: 'peer', state: 'closed' });
    expect(crumbs).toHaveLength(2);
  });

  it('caps volume per 10 s window and reports the suppressed count on the next breadcrumb', () => {
    let t = 0;
    const { source, crumbs, provider } = setup(() => t);
    provider.start({} as never);
    for (let i = 0; i < 25; i++) source.fire('state', { kind: 'ice', state: 'checking' });
    expect(crumbs).toHaveLength(20);
    t = 9_999;
    source.fire('state', { kind: 'ice', state: 'checking' });
    expect(crumbs).toHaveLength(20); // still inside the window
    t = 10_000;
    source.fire('state', { kind: 'ice', state: 'checking' });
    expect(crumbs).toHaveLength(21);
    expect(crumbs[20]?.data).toStrictEqual({ state: 'checking', suppressed: 6 });
    source.fire('state', { kind: 'ice', state: 'checking' });
    expect(crumbs[21]?.data).toStrictEqual({ state: 'checking' });
  });

  it('keeps separate budgets: an ICE error burst never suppresses state transitions', () => {
    const { source, crumbs, provider } = setup();
    provider.start({} as never);
    for (let i = 0; i < 30; i++) source.fire('iceerror', { errorCode: 701 });
    expect(crumbs).toHaveLength(20);
    source.fire('state', { kind: 'peer', state: 'failed' });
    expect(crumbs).toHaveLength(21);
    expect(crumbs[20]?.category).toBe('webrtc.connection');
    expect(crumbs[20]?.data).toStrictEqual({ state: 'failed' }); // its own budget carries no ICE-error suppressed count
  });

  it('keeps separate budgets the other way round, with their own suppressed counts and restart reset', () => {
    let t = 0;
    const { source, crumbs, provider } = setup(() => t);
    provider.start({} as never);
    for (let i = 0; i < 25; i++) source.fire('state', { kind: 'ice', state: 'checking' });
    for (let i = 0; i < 22; i++) source.fire('iceerror', { errorCode: 701 });
    expect(crumbs.filter((c) => c.category === 'webrtc.ice')).toHaveLength(20);
    expect(crumbs.filter((c) => c.category === 'webrtc.ice_error')).toHaveLength(20);
    t = 10_000;
    source.fire('state', { kind: 'ice', state: 'checking' });
    source.fire('iceerror', { errorCode: 701 });
    // each kind reports its own suppressed count, untouched by the other kind's breadcrumb in between
    expect(crumbs.at(-2)?.data).toStrictEqual({ state: 'checking', suppressed: 5 });
    expect(crumbs.at(-1)?.data).toStrictEqual({ errorCode: 701, suppressed: 2 });
    // a restart resets both budgets
    for (let i = 0; i < 25; i++) source.fire('iceerror', { errorCode: 701 });
    provider.stop();
    provider.start({} as never);
    const before = crumbs.length;
    source.fire('iceerror', { errorCode: 701 });
    expect(crumbs).toHaveLength(before + 1);
    expect(crumbs.at(-1)?.data).toStrictEqual({ errorCode: 701 });
  });

  it('starts the rate window at the first event, not at clock zero', () => {
    let t = 5000;
    const { source, crumbs, provider } = setup(() => t);
    provider.start({} as never);
    for (let i = 0; i < 20; i++) source.fire('state', { kind: 'ice', state: 'checking' });
    t = 12_000; // 7 s after the first event: still inside its 10 s window
    source.fire('state', { kind: 'ice', state: 'checking' });
    expect(crumbs).toHaveLength(20);
    t = 15_000;
    source.fire('state', { kind: 'ice', state: 'checking' });
    expect(crumbs).toHaveLength(21);
  });

  it('starts a fresh window after a restart and defaults to the real clock', () => {
    const { source, crumbs, provider } = setup();
    provider.start({} as never);
    for (let i = 0; i < 21; i++) source.fire('state', { kind: 'ice', state: 'checking' });
    provider.stop();
    provider.start({} as never);
    source.fire('state', { kind: 'ice', state: 'checking' });
    expect(crumbs).toHaveLength(21);
    expect(crumbs[20]?.data).toStrictEqual({ state: 'checking' });
    const seen: unknown[] = [];
    const real = createWebRtcBreadcrumbProvider(source, (c) => seen.push(c));
    real.start({} as never);
    source.fire('state', { kind: 'ice', state: 'checking' });
    expect(seen).toHaveLength(1);
  });
});

describe('createWebRtcStatsProducer', () => {
  const setup = () => {
    const source = new FakeSource();
    let tick: (() => void) | undefined;
    const scheduler = {
      setInterval: vi.fn((cb: () => void, ms: number) => {
        tick = cb;
        return { ms };
      }),
      clearInterval: vi.fn(),
    };
    const emitted: Array<{ name: string; value: unknown; options: unknown }> = [];
    const sink = {
      emit: (name: string, value: unknown, _d?: number, options?: unknown) =>
        emitted.push({ name, value, options }),
      now: () => 123,
    };
    const producer = createWebRtcStatsProducer(source, scheduler);
    return { source, scheduler, emitted, sink, producer, tick: () => tick?.() };
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('samples on the interval and writes only the numbers that were reported, not held, on one timestamp', async () => {
    const { source, scheduler, emitted, sink, producer, tick } = setup();
    source.next = Promise.resolve({
      rttMs: 40,
      lossPct: 0,
      jitterMs: 3.5,
      outgoingBitrateBps: 9000,
    });
    producer.start(sink);
    expect(scheduler.setInterval).toHaveBeenCalledWith(
      expect.any(Function),
      WEBRTC_STATS_INTERVAL_MS,
    );
    expect(WEBRTC_STATS_INTERVAL_MS).toBe(5000);
    tick();
    await flush();
    expect(emitted).toStrictEqual([
      { name: 'webrtc_rtt_ms', value: 40, options: { hold: false, timestamp: 123 } },
      { name: 'webrtc_packet_loss_pct', value: 0, options: { hold: false, timestamp: 123 } },
      { name: 'webrtc_jitter_ms', value: 3.5, options: { hold: false, timestamp: 123 } },
      {
        name: 'webrtc_outgoing_bitrate_bps',
        value: 9000,
        options: { hold: false, timestamp: 123 },
      },
    ]);
    emitted.length = 0;
    source.next = Promise.resolve({ rttMs: 7 });
    tick();
    await flush();
    expect(emitted.map((e) => e.name)).toEqual(['webrtc_rtt_ms']);
  });

  it('writes nothing when there is nothing to report, or the read fails, and recovers', async () => {
    const { source, emitted, sink, producer, tick } = setup();
    producer.start(sink);
    tick();
    await flush();
    source.next = Promise.reject(new Error('x'));
    tick();
    await flush();
    expect(emitted).toEqual([]);
    source.next = Promise.resolve({ rttMs: 1 });
    tick();
    await flush();
    expect(emitted).toHaveLength(1);
  });

  it('does not overlap samples', async () => {
    const { source, sink, producer, tick } = setup();
    let release: (v: WebRtcSample | undefined) => void = () => {};
    source.next = new Promise((r) => {
      release = r;
    });
    producer.start(sink);
    tick();
    tick();
    tick();
    expect(source.sampleCalls).toBe(1);
    release(undefined);
    await flush();
    // the requests that arrived meanwhile collapse into exactly one follow-up
    expect(source.sampleCalls).toBe(2);
    await flush();
    expect(source.sampleCalls).toBe(2);
    tick();
    expect(source.sampleCalls).toBe(3);
  });

  it('a stop drops the queued follow-up', async () => {
    const { source, sink, producer, tick } = setup();
    let release: (v: WebRtcSample | undefined) => void = () => {};
    source.next = new Promise((r) => {
      release = r;
    });
    producer.start(sink);
    tick();
    tick();
    producer.stop();
    release(undefined);
    await flush();
    expect(source.sampleCalls).toBe(1);
  });

  it('samples once when a connection becomes connected, and not for other states', async () => {
    const { source, sink, producer } = setup();
    producer.start(sink);
    source.fire('state', { kind: 'ice', state: 'connected' });
    source.fire('state', { kind: 'peer', state: 'connecting' });
    expect(source.sampleCalls).toBe(0);
    source.fire('state', { kind: 'peer', state: 'connected' });
    await flush();
    expect(source.sampleCalls).toBe(1);
  });

  it('stops the timer and the subscription, and a late result writes nothing', async () => {
    const { source, scheduler, emitted, sink, producer, tick } = setup();
    let release: (v: WebRtcSample | undefined) => void = () => {};
    source.next = new Promise((r) => {
      release = r;
    });
    producer.start(sink);
    tick();
    producer.stop();
    expect(scheduler.clearInterval).toHaveBeenCalledWith({ ms: WEBRTC_STATS_INTERVAL_MS });
    expect(source.listeners.state.size).toBe(0);
    release({ rttMs: 5 });
    await flush();
    expect(emitted).toEqual([]);
  });

  it('uses the global timers when no scheduler is given', () => {
    vi.useFakeTimers();
    try {
      const source = new FakeSource();
      const producer = createWebRtcStatsProducer(source);
      producer.start({ emit: () => {} });
      vi.advanceTimersByTime(WEBRTC_STATS_INTERVAL_MS);
      expect(source.sampleCalls).toBe(1);
      producer.stop();
      vi.advanceTimersByTime(WEBRTC_STATS_INTERVAL_MS * 3);
      expect(source.sampleCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
