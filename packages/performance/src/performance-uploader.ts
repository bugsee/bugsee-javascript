import type { Scheduler } from '@bugsee/core';
import type { TransactionWire } from './span';
import type { TransactionStore } from './transaction-store';

// The continuous performance uploader: on an interval it drains the buffered transactions and hands them
// to an injected `send` (which owns the session/Bearer auth + the POST /v2/performance/transactions
// endpoint + the transport — provided by the launch/umbrella, so this stays runtime-portable + testable).
// Delivery is best-effort: a send failure goes to onError and the batch is dropped (the store is bounded
// and the next tick sends fresh data), so performance never blocks or back-pressures the app.

const DEFAULT_FLUSH_INTERVAL_MS = 30_000;

export interface PerformanceUploaderDeps {
  store: TransactionStore;
  /** Delivers a batch (auth + endpoint + transport). Injected by the launch/umbrella. */
  send: (transactions: TransactionWire[]) => Promise<void>;
  scheduler: Scheduler;
  /** Batched-flush interval in ms. Default 30000. */
  flushIntervalMs?: number;
  /** `performanceUploadMode: 'realtime'`: send each transaction as soon as it is stored, not on the tick. */
  realtime?: boolean;
  /**
   * Whether the owning client still accepts data. When it does not (stopped, or killed by the collector
   * rejecting the token), buffered transactions are dropped instead of POSTed and the uploader stops itself:
   * a rejected token must not keep an interval, or a realtime `add` wrap, sending requests for ever.
   */
  isActive?: () => boolean;
  onError?: (error: unknown) => void;
}

export interface PerformanceUploader {
  /** Begin the periodic flush (idempotent). */
  start(): void;
  /** Stop the periodic flush (idempotent). */
  stop(): void;
  /** Drain + send the buffered transactions now. */
  flush(): Promise<void>;
}

export function createPerformanceUploader(deps: PerformanceUploaderDeps): PerformanceUploader {
  const flushIntervalMs = deps.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  const onError = deps.onError ?? (() => {});
  let handle: unknown = null;

  // Every flush still running (realtime fires one per add, un-awaited): a caller of the public flush() must wait for them too.
  const inFlight = new Set<Promise<void>>();
  const flushOnce = async (): Promise<void> => {
    const transactions = deps.store.drain();
    if (deps.isActive?.() === false) {
      stop(); // the batch is dropped, not sent
      return;
    }
    if (transactions.length === 0) return;
    try {
      await deps.send(transactions);
    } catch (error) {
      onError(error); // best-effort: drop the batch
    }
  };

  const flush = async (): Promise<void> => {
    const mine = flushOnce();
    inFlight.add(mine);
    // then(done, done), not finally(): the failure is the caller's (the await below), never a second, unhandled rejection.
    const done = (): void => void inFlight.delete(mine);
    void mine.then(done, done);
    // Others' failures are theirs: they reject to their own callers only.
    const others = [...inFlight].filter((p) => p !== mine).map((p) => p.catch(() => undefined));
    await Promise.all([mine, ...others]);
  };

  // Realtime: every add to the store triggers a flush. Done by wrapping `add` while started, so neither the
  // controller nor the OTel consume path needs to know about the mode; stop() puts the original back.
  let restoreAdd: (() => void) | undefined;
  const watchAdds = (): void => {
    const store = deps.store;
    const add = store.add;
    store.add = (transaction): void => {
      add.call(store, transaction);
      void flush();
    };
    restoreAdd = () => {
      store.add = add;
    };
  };

  const stop = (): void => {
    restoreAdd?.();
    restoreAdd = undefined;
    if (handle === null) return;
    deps.scheduler.clearInterval(handle);
    handle = null;
  };

  return {
    flush,
    start() {
      if (handle !== null) return;
      if (deps.realtime === true) watchAdds();
      handle = deps.scheduler.setInterval(() => {
        void flush();
      }, flushIntervalMs);
    },
    stop,
  };
}
