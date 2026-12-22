import { type BugseeClient, type Clock, ClockToken, type Scheduler } from '@bugsee/core';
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
  const client = {
    isLaunched: () => state.launched,
    getService: (token: unknown) => (token === ClockToken ? clock : undefined),
    registerExt: (name: string, api: unknown) => registry.set(name, api),
    ext: (name: string) => registry.get(name),
    addCaptureProvider: () => {},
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
    removeEventListener: doc.removeEventListener,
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
  return { wired, state, timers, live, fire, sent, send, pageloads, hide, registry, listeners };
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
      termination_reason: 'stopped',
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
    expect(attrs(pageloads()[0]).termination_reason).toBe('stopped');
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
});
