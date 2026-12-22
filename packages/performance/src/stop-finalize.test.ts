import {
  type BugseeClient,
  BugseeError,
  type Clock,
  ClockToken,
  createClient,
  createMemoryCaptureStore,
  type Scheduler,
  type UploadPipeline,
} from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import type { TransactionWire } from './span';
import type { WebVitalsEnv } from './web-vitals/env';
import {
  cancelPendingStopFinalizations,
  STOP_GRACE_MS,
  type WirePerformanceOptions,
  wirePerformance,
} from './wire-performance';

// client.stop() finalizes the in-flight pageload transaction after a grace period (#577).

const clock: Clock = { wallNow: () => 1000, monotonicNow: () => 0 };

function setup(over: Partial<WirePerformanceOptions> = {}) {
  const registry = new Map<string, unknown>();
  const state = { launched: true };
  const kills: Array<() => void> = [];
  const boom = { armed: false };
  const client = {
    isLaunched: () => state.launched,
    getService: (token: unknown) => (token === ClockToken ? clock : undefined),
    registerExt: (name: string, api: unknown) => registry.set(name, api),
    ext: (name: string) => registry.get(name),
    addCaptureProvider: () => {},
    onKill: (listener: () => void) => void kills.push(listener),
  } as unknown as BugseeClient;
  // Manual timers: `fire(ms)` runs every live interval registered with that period.
  const timers = new Map<number, { ms: number; fn: () => void }>();
  let next = 0;
  const scheduler: Scheduler = {
    setInterval: (fn, ms) => {
      next += 1;
      timers.set(next, { ms, fn });
      return next;
    },
    clearInterval: (h) => void timers.delete(h as number),
  };
  const live = (ms: number) => [...timers.values()].filter((t) => t.ms === ms);
  const fire = async (ms: number) => {
    for (const t of live(ms)) t.fn();
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  const sent: TransactionWire[] = [];
  const send = vi.fn(async (batch: TransactionWire[]) => void sent.push(...batch));
  // A document/window pair whose hide can be simulated.
  const listeners: Array<{ type: string; fn: () => void }> = [];
  const doc = {
    visibilityState: 'visible',
    addEventListener: (type: string, fn: () => void) => listeners.push({ type, fn }),
    removeEventListener: (type: string, fn: () => void) => {
      const i = listeners.findIndex((l) => l.type === type && l.fn === fn);
      if (i >= 0) listeners.splice(i, 1);
    },
  };
  const win = {
    addEventListener: doc.addEventListener,
    removeEventListener: (type: string, fn: () => void) => {
      if (boom.armed) throw new Error('remove broke');
      doc.removeEventListener(type, fn);
    },
  };
  const hide = () => {
    doc.visibilityState = 'hidden';
    for (const l of [...listeners]) if (l.type === 'visibilitychange') l.fn();
  };
  const wired = wirePerformance({
    client,
    pageName: '/checkout',
    send,
    scheduler,
    monitoring: true,
    sampleRate: 1,
    flushIntervalMs: 30_000,
    env: { document: doc, window: win } as unknown as WebVitalsEnv,
    ...over,
  });
  const pageloads = () => sent.filter((t) => t.operation === 'pageload');
  return {
    scheduler,
    kills,
    boom,
    wired,
    state,
    timers,
    live,
    fire,
    sent,
    send,
    pageloads,
    hide,
    registry,
    listeners,
  };
}

const attrs = (t: TransactionWire | undefined) =>
  (t as unknown as { attributes?: Record<string, unknown> }).attributes ?? {};

describe('wirePerformance.stopWithGrace (#577)', () => {
  it('waits the grace period, lets late data land, then finalizes + flushes with terminated_early', async () => {
    const { wired, state, fire, send, pageloads, registry } = setup({ stopGraceMs: 777 });
    const pending = wired?.stopWithGrace();
    expect(pending).toBeDefined();
    state.launched = false; // client.stop() has already freed the client
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled(); // still inside the window
    // a late vital still lands on the open transaction
    (
      registry.get('performance') as {
        getActiveSpan(): { setAttribute(k: string, v: unknown): void };
      }
    )
      .getActiveSpan()
      .setAttribute('late.vital', 42);
    await fire(777);
    await pending;
    expect(pageloads()).toHaveLength(1);
    const [txn] = pageloads();
    expect(attrs(txn)).toMatchObject({
      terminated_early: true,
      termination_reason: 'shutdown',
      'late.vital': 42,
    });
    expect(txn?.endTimestampMs).toBeDefined();
  });

  it('defaults the grace period to STOP_GRACE_MS (1 s)', () => {
    const { wired, live } = setup();
    void wired?.stopWithGrace();
    expect(STOP_GRACE_MS).toBe(1000);
    expect(live(STOP_GRACE_MS)).toHaveLength(1);
  });

  it('tears the extension down after the flush (uploader interval + hide listeners gone)', async () => {
    const { wired, live, fire, listeners } = setup({ stopGraceMs: 777 });
    expect(live(30_000)).toHaveLength(1);
    expect(listeners.length).toBeGreaterThan(0);
    const pending = wired?.stopWithGrace();
    expect(live(30_000)).toHaveLength(1); // still running during the window
    await fire(777);
    await pending;
    expect(live(30_000)).toHaveLength(0);
    expect(live(777)).toHaveLength(0); // the one-shot timer cleared itself
    expect(listeners).toHaveLength(0);
  });

  it('relaunch INSIDE the window: the pending finalization is cancelled and runs at once, exactly once', async () => {
    const { wired, live, fire, send, pageloads } = setup({ stopGraceMs: 777 });
    const pending = wired?.stopWithGrace();
    cancelPendingStopFinalizations();
    await pending;
    expect(send).toHaveBeenCalledTimes(1); // no timer was needed
    expect(pageloads()).toHaveLength(1);
    expect(live(777)).toHaveLength(0);
    await fire(777); // the (cleared) timer can never finalize it a second time
    cancelPendingStopFinalizations(); // nor can a second relaunch
    expect(pageloads()).toHaveLength(1);
    expect(attrs(pageloads()[0]).termination_reason).toBe('shutdown');
  });

  it('relaunch AFTER the window: already finalized, the cancel is a no-op (no double finalize)', async () => {
    const { wired, fire, send, pageloads } = setup({ stopGraceMs: 777 });
    const pending = wired?.stopWithGrace();
    await fire(777);
    await pending;
    cancelPendingStopFinalizations();
    await fire(777);
    expect(send).toHaveBeenCalledTimes(1);
    expect(pageloads()).toHaveLength(1);
  });

  it('cancelling another carrier leaves this one waiting', async () => {
    const carrier = {};
    const { wired, send, fire } = setup({ stopGraceMs: 777, carrier });
    const pending = wired?.stopWithGrace();
    cancelPendingStopFinalizations({});
    cancelPendingStopFinalizations(); // globalThis, not `carrier`
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    cancelPendingStopFinalizations(carrier);
    await pending;
    expect(send).toHaveBeenCalledTimes(1);
    await fire(777);
  });

  it('stop twice: the same promise, one transaction', async () => {
    const { wired, fire, pageloads } = setup({ stopGraceMs: 777 });
    const first = wired?.stopWithGrace();
    expect(wired?.stopWithGrace()).toBe(first);
    await fire(777);
    await first;
    expect(wired?.stopWithGrace()).toBe(first); // still the same, settled
    expect(pageloads()).toHaveLength(1);
  });

  it('stop while hidden: the page-hide finalize already ran, so there is nothing to finalize again', async () => {
    const { wired, hide, fire, pageloads, live } = setup();
    hide();
    expect(wired?.stopWithGrace()).toBeUndefined(); // caller falls back to flush() + stop()
    expect(live(STOP_GRACE_MS)).toHaveLength(0);
    await wired?.flush();
    await fire(STOP_GRACE_MS);
    expect(pageloads()).toHaveLength(1);
    expect(attrs(pageloads()[0]).terminated_early).toBeUndefined(); // a natural end, not marked
  });

  it('a hide DURING the grace period finalizes naturally; the stop adds nothing and does not double finalize', async () => {
    const { wired, hide, fire, pageloads } = setup({ stopGraceMs: 777 });
    const pending = wired?.stopWithGrace();
    hide();
    await fire(777);
    await pending;
    expect(pageloads()).toHaveLength(1);
    expect(attrs(pageloads()[0]).terminated_early).toBeUndefined();
  });

  it('has nothing to finalize without a pageload transaction (Node)', () => {
    expect(setup({ pageload: false }).wired?.stopWithGrace()).toBeUndefined();
  });

  it('a page hide inside the window sends at once (the page may be leaving; the timer may never fire)', async () => {
    const { wired, hide, live, send, pageloads } = setup({ stopGraceMs: 777 });
    const pending = wired?.stopWithGrace();
    hide(); // no timer fired
    await pending;
    expect(send).toHaveBeenCalledTimes(1);
    expect(pageloads()).toHaveLength(1);
    expect(live(777)).toHaveLength(0);
  });

  it('realtime: a hide inside the window still delivers the pageload', async () => {
    const { wired, state, hide, pageloads } = setup({ stopGraceMs: 777, realtime: true });
    const pending = wired?.stopWithGrace();
    state.launched = false;
    hide();
    await pending;
    expect(pageloads()).toHaveLength(1);
  });

  it('a batched upload tick inside the window does not drop what was buffered before stop()', async () => {
    const { wired, state, fire, sent } = setup({ stopGraceMs: 777 });
    wired?.recordTransaction({
      traceId: 't',
      spanId: 's',
      name: 'earlier',
      operation: 'ui.interaction',
      status: 'OK',
      sampled: true,
      startTimestampMs: 1,
      isSnapshot: false,
      spans: [],
    } as TransactionWire);
    const pending = wired?.stopWithGrace();
    state.launched = false;
    await fire(30_000); // the uploader's own tick, mid-window
    expect(sent.map((t) => t.name)).toContain('earlier');
    await fire(777);
    await pending;
  });

  it('stops recording interactions/navigations/http spans as soon as stop() runs (only the pageload keeps collecting)', () => {
    let subscribed = 0;
    const source = {
      on: () => {
        subscribed += 1;
        return () => {
          subscribed -= 1;
        };
      },
      onAny: () => () => {},
    };
    const { wired } = setup({
      stopGraceMs: 777,
      interactionSource: source as never,
      navigationSource: source as never,
    });
    expect(subscribed).toBeGreaterThan(0);
    void wired?.stopWithGrace();
    expect(subscribed).toBe(0);
  });

  it('after the finalize flush the stopped client no longer sends (the window flag is reset)', async () => {
    const { wired, state, fire, send } = setup({ stopGraceMs: 777 });
    const pending = wired?.stopWithGrace();
    state.launched = false;
    await fire(777);
    await pending;
    send.mockClear();
    wired?.recordTransaction({
      traceId: 't',
      spanId: 's',
      name: 'late',
      operation: 'x',
      status: 'OK',
      sampled: true,
      startTimestampMs: 1,
      isSnapshot: false,
      spans: [],
    } as TransactionWire);
    await wired?.flush();
    expect(send).not.toHaveBeenCalled();
  });

  it('a throw while finalizing is reported and never hangs stop()', async () => {
    const onError = vi.fn();
    let armed = false;
    const throwing = {
      getEntriesByType: () => {
        if (armed) throw new Error('host broke');
        return [];
      },
    };
    const { wired, fire, pageloads } = setup({
      stopGraceMs: 777,
      onError,
      env: { performance: throwing } as unknown as WebVitalsEnv,
    });
    armed = true;
    const pending = wired?.stopWithGrace();
    await fire(777);
    await pending; // resolved, not hung
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'host broke' }));
    // …and the transaction is not lost: finished with what was collected, marked, and sent
    expect(pageloads()).toHaveLength(1);
    expect(attrs(pageloads()[0]).terminated_early).toBe(true);
    expect(pageloads()[0]?.endTimestampMs).toBeDefined();
  });

  it('a client that is no longer launched (killed by a rejected token) has nothing to finalize: no request is sent', async () => {
    const { wired, state, send, live } = setup();
    state.launched = false;
    expect(wired?.stopWithGrace()).toBeUndefined();
    expect(live(STOP_GRACE_MS)).toHaveLength(0);
    await wired?.flush();
    expect(send).not.toHaveBeenCalled();
  });

  it('a kill landing inside the window ends the right to send: no request goes out', async () => {
    const { wired, fire, send, state, kills } = setup({ stopGraceMs: 777 });
    const pending = wired?.stopWithGrace();
    state.launched = false;
    for (const kill of kills) kill(); // the collector rejected the token while we waited
    await fire(777);
    await pending;
    expect(send).not.toHaveBeenCalled();
  });

  it('a throwing teardown is reported and does not hang stop()', async () => {
    const onError = vi.fn();
    const { wired, fire, boom } = setup({ stopGraceMs: 777, onError });
    const pending = wired?.stopWithGrace();
    boom.armed = true;
    await fire(777);
    await pending; // resolved, not hung
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'remove broke' }));
  });

  it('a scheduler that cannot arm the grace timer finalizes at once instead of hanging stop()', async () => {
    const onError = vi.fn();
    const base = setup({ stopGraceMs: 777, onError });
    const wired = base.wired;
    // (the harness scheduler is armed AFTER wiring: only the grace timer's arming throws)
    const real = base.scheduler.setInterval;
    base.scheduler.setInterval = () => {
      throw new Error('scheduler broke');
    };
    const pending = wired?.stopWithGrace();
    base.scheduler.setInterval = real;
    await pending;
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'scheduler broke' }));
    expect(base.pageloads()).toHaveLength(1);
  });

  it('a REAL client: a collector kill verdict landing inside the window ends the right to send', async () => {
    const fatal = new BugseeError('sdk switched off', 0, { fatal: true, serverCode: 99_099 });
    let deliverVerdict: () => void = () => {};
    const verdict = new Promise<{ ok: false; error: BugseeError }>((resolve) => {
      deliverVerdict = () => resolve({ ok: false, error: fatal });
    });
    const client = createClient({
      uploadPipeline: {
        enqueue: vi.fn<UploadPipeline['enqueue']>(() => verdict),
        flush: vi.fn(async () => true),
        drop: vi.fn(),
      },
      appToken: 'tok',
      getEnvironment: () => ({
        platform: { type: 'web', version: '1' },
        runtime: { type: 'web', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }),
      captureStore: createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY }),
      scheduler: { setInterval: () => 'h', clearInterval: () => {} },
      onError: () => {},
    });
    client.launch();
    const { wired, fire, send } = setup({ client, stopGraceMs: 777 });
    const report = client.logException(new Error('boom')); // a report is in flight when stop() is called
    const pending = wired?.stopWithGrace();
    void client.stop(); // the core stop frees the client first, as the umbrella does
    deliverVerdict(); // the collector answers KILL_SDK inside the window
    await report.catch(() => undefined);
    await fire(777);
    await pending;
    expect(send).not.toHaveBeenCalled();
  });

  it('realtime: the timer path resolves only once the pageload POST has completed', async () => {
    let finishSend: () => void = () => {};
    let sendDone = false;
    const slow = vi.fn(
      (_batch: TransactionWire[]) =>
        new Promise<void>((resolve) => {
          finishSend = () => {
            sendDone = true;
            resolve();
          };
        }),
    );
    const { wired, fire } = setup({ stopGraceMs: 777, realtime: true, send: slow });
    let resolved = false;
    const pending = wired?.stopWithGrace()?.then(() => {
      resolved = true;
    });
    await fire(777); // finalize -> the realtime wrapper starts the (slow) send
    await Promise.resolve();
    expect(slow).toHaveBeenCalledTimes(1);
    expect(resolved).toBe(false); // the POST is still in flight: stop() must not answer yet
    finishSend();
    await pending;
    expect(sendDone).toBe(true);
    expect(resolved).toBe(true);
  });

  it('a scheduler whose clearInterval throws still finalizes the pageload', async () => {
    const onError = vi.fn();
    const h = setup({ stopGraceMs: 777, onError });
    const pending = h.wired?.stopWithGrace();
    h.scheduler.clearInterval = () => {
      throw new Error('clear broke');
    };
    await h.fire(777);
    await pending;
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'clear broke' }));
    expect(h.pageloads()).toHaveLength(1);
    expect(attrs(h.pageloads()[0]).terminated_early).toBe(true);
  });

  it('a collector whose teardown throws at the start of stop() is reported; the rest is still torn down', () => {
    const onError = vi.fn();
    let second = 0;
    const throwing = {
      on: () => () => {
        throw new Error('off broke');
      },
      onAny: () => () => {},
    };
    const counting = {
      on: () => () => {
        second += 1;
      },
      onAny: () => () => {},
    };
    const { wired } = setup({
      stopGraceMs: 777,
      onError,
      interactionSource: throwing as never,
      navigationSource: counting as never,
    });
    expect(() => wired?.stopWithGrace()).not.toThrow();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'off broke' }));
    expect(second).toBe(1); // the next collector was still torn down
  });

  it('a flush that rejects (a kill makes the uploader stop itself, and its scheduler throws) is reported and stop() still settles', async () => {
    const onError = vi.fn();
    const h = setup({ stopGraceMs: 777, onError });
    const real = h.scheduler.clearInterval;
    h.scheduler.clearInterval = (handle) => {
      if (h.timers.get(handle as number)?.ms === 30_000) throw new Error('uploader clear broke');
      real(handle);
    };
    const pending = h.wired?.stopWithGrace();
    h.state.launched = false;
    for (const kill of h.kills) kill();
    await h.fire(777);
    await pending; // settled, not hung
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'uploader clear broke' }),
    );
  });

  it('an unsampled pageload (never sent) has nothing to finalize: stop() does not wait', () => {
    const { wired, live } = setup({ sampleRate: 0 });
    expect(wired?.stopWithGrace()).toBeUndefined();
    expect(live(STOP_GRACE_MS)).toHaveLength(0);
  });
});
