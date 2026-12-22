import type { Scheduler } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { createPerformanceUploader } from './performance-uploader';
import type { TransactionWire } from './span';
import { createTransactionStore } from './transaction-store';

const wire = (name: string): TransactionWire => ({ name }) as TransactionWire;

function fakeScheduler() {
  const scheduled: { cb: () => void; ms: number }[] = [];
  const cleared: unknown[] = [];
  const scheduler: Scheduler = {
    setInterval: (cb, ms) => {
      scheduled.push({ cb, ms });
      return `h${scheduled.length}`;
    },
    clearInterval: (handle) => {
      cleared.push(handle);
    },
  };
  return { scheduler, scheduled, cleared };
}

describe('createPerformanceUploader', () => {
  it('realtime mode sends each finished transaction at once, and stops doing so after stop()', async () => {
    const store = createTransactionStore();
    const send = vi.fn(async () => {});
    const uploader = createPerformanceUploader({
      store,
      send,
      scheduler: fakeScheduler().scheduler,
      realtime: true,
    });
    uploader.start();
    store.add(wire('a'));
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith([wire('a')]);
    store.add(wire('b'));
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(2);
    uploader.stop();
    store.add(wire('c'));
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(2);
    expect(store.size()).toBe(1);
  });

  it('an inactive client (stopped / killed) drops the batch, stops the interval and the realtime wrap', async () => {
    const store = createTransactionStore();
    const send = vi.fn(async () => {});
    const { scheduler, cleared } = fakeScheduler();
    let active = true;
    const uploader = createPerformanceUploader({
      store,
      send,
      scheduler,
      realtime: true,
      isActive: () => active,
    });
    uploader.start();
    store.add(wire('a'));
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    active = false;
    store.add(wire('b')); // the realtime wrap flushes, finds the client inactive, and tears itself down
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    expect(cleared).toHaveLength(1);
    store.add(wire('c')); // the wrap is gone: nothing sends, nothing flushes
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.size()).toBe(1);
  });

  it('batched mode (the default) leaves the store untouched between ticks', async () => {
    const store = createTransactionStore();
    const send = vi.fn(async () => {});
    createPerformanceUploader({ store, send, scheduler: fakeScheduler().scheduler }).start();
    store.add(wire('a'));
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
  });

  it('flush() drains the store and sends the transactions; an empty store sends nothing', async () => {
    const store = createTransactionStore();
    const send = vi.fn(async () => {});
    const uploader = createPerformanceUploader({
      store,
      send,
      scheduler: fakeScheduler().scheduler,
    });

    await uploader.flush();
    expect(send).not.toHaveBeenCalled(); // empty → no request

    store.add(wire('a'));
    store.add(wire('b'));
    await uploader.flush();
    expect(send).toHaveBeenCalledWith([wire('a'), wire('b')]);
    expect(store.size()).toBe(0); // drained
  });

  it('routes a send failure to onError without throwing (best-effort delivery)', async () => {
    const store = createTransactionStore();
    store.add(wire('a'));
    const boom = new Error('network');
    const onError = vi.fn();
    const uploader = createPerformanceUploader({
      store,
      send: async () => {
        throw boom;
      },
      scheduler: fakeScheduler().scheduler,
      onError,
    });
    await expect(uploader.flush()).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('swallows a send failure with the default (no-op) onError sink', async () => {
    const store = createTransactionStore();
    store.add(wire('a'));
    const uploader = createPerformanceUploader({
      store,
      send: async () => {
        throw new Error('x');
      },
      scheduler: fakeScheduler().scheduler,
    });
    await expect(uploader.flush()).resolves.toBeUndefined(); // no onError → default no-op, no throw
  });

  it('start() schedules a periodic flush at the interval (default 30s); the tick flushes', async () => {
    const store = createTransactionStore();
    const send = vi.fn(async () => {});
    const { scheduler, scheduled } = fakeScheduler();
    const uploader = createPerformanceUploader({ store, send, scheduler });

    uploader.start();
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.ms).toBe(30_000);

    store.add(wire('a'));
    scheduled[0]?.cb(); // the scheduler tick
    await Promise.resolve(); // let the async flush settle
    expect(send).toHaveBeenCalledWith([wire('a')]);
  });

  it('honours a custom flush interval', () => {
    const { scheduler, scheduled } = fakeScheduler();
    createPerformanceUploader({
      store: createTransactionStore(),
      send: async () => {},
      scheduler,
      flushIntervalMs: 5000,
    }).start();
    expect(scheduled[0]?.ms).toBe(5000);
  });

  it('start() is idempotent (no double-schedule); stop() clears the interval and is idempotent', () => {
    const { scheduler, scheduled, cleared } = fakeScheduler();
    const uploader = createPerformanceUploader({
      store: createTransactionStore(),
      send: async () => {},
      scheduler,
    });
    uploader.start();
    uploader.start(); // already running → no second schedule
    expect(scheduled).toHaveLength(1);
    uploader.stop();
    expect(cleared).toEqual(['h1']);
    uploader.stop(); // already stopped → no second clear
    expect(cleared).toHaveLength(1);
  });
});

describe('flush() waits for realtime sends already in flight', () => {
  it('resolves only after a send started by an add has completed', async () => {
    const store = createTransactionStore();
    let finish: () => void = () => {};
    const send = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const uploader = createPerformanceUploader({
      store,
      send,
      scheduler: { setInterval: () => 'h', clearInterval: () => {} },
      realtime: true,
    });
    uploader.start();
    store.add({
      traceId: 't',
      spanId: 's',
      name: 'n',
      operation: 'o',
      status: 'OK',
      sampled: true,
      startTimestampMs: 1,
      isSnapshot: false,
      spans: [],
    } as never);
    let done = false;
    const flushed = uploader.flush().then(() => {
      done = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    expect(done).toBe(false);
    finish();
    await flushed;
    expect(done).toBe(true);
  });

  it('forgets a flush once it settles, and a failed flush rejects to its caller only (no second, unhandled rejection)', async () => {
    const unhandled = vi.fn();
    const host = globalThis as unknown as {
      process: { on(e: string, f: () => void): void; off(e: string, f: () => void): void };
      setTimeout(f: () => void, ms: number): unknown;
    };
    host.process.on('unhandledRejection', unhandled);
    try {
      let broken = true;
      const uploader = createPerformanceUploader({
        store: createTransactionStore(),
        send: async () => {},
        scheduler: {
          setInterval: () => 'h',
          clearInterval: () => {
            if (broken) throw new Error('clear broke');
          },
        },
        isActive: () => false, // flush stops the (started) uploader, whose clearInterval throws
      });
      uploader.start();
      await expect(uploader.flush()).rejects.toThrow('clear broke');
      await new Promise<void>((r) => host.setTimeout(r, 0));
      // the settled (failed) flush left the in-flight set: a later flush is not failed by it
      broken = false;
      uploader.start();
      await expect(uploader.flush()).resolves.toBeUndefined();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      host.process.off('unhandledRejection', unhandled);
    }
  });

  it('a failed flush rejects to its own caller only, not to a flush running alongside it', async () => {
    let call = 0;
    const uploader = createPerformanceUploader({
      store: createTransactionStore(),
      send: async () => {},
      scheduler: {
        setInterval: () => 'h',
        clearInterval: () => {
          throw new Error('clear broke');
        },
      },
      // the first flush finds the client inactive (and its stop throws); the second finds it active
      isActive: () => {
        call += 1;
        return call > 1;
      },
    });
    uploader.start();
    const first = uploader.flush();
    const second = uploader.flush();
    await expect(first).rejects.toThrow('clear broke');
    await expect(second).resolves.toBeUndefined();
  });
});
