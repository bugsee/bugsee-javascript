// The rows the top frame holds while the native sink is not attached yet (#838).
//
// A plain bounded FIFO would be enough for the first flush, but the ring has three more jobs, so it is its own unit:
// - it lives on the per-global slot (launch.ts `BridgeSlot`), so it survives `stop()` and a later `launch()` in the same page
//   (the #840 pull queue reads it; a relaunch must not lose the structure);
// - every row is tagged with the SESSION it was posted in, and a take never mixes sessions: native can tell the leftovers of a
//   stopped session from the new session's rows (whose first row is its `hello`) without a session id on the wire;
// - a row older than `RING_MAX_AGE_MS` is dropped when it is taken, because native judges a row's age on arrival and would
//   discard it (Android about 1-2 s, iOS 5 s); `hello` and `bye` are lifecycle messages and are never aged out.

/** Rows held while no sink is attached. */
export const DEFAULT_MAX_BUFFER = 256;

/** A row older than this when it is taken is dropped, not sent: a 1 s margin under iOS's 5 s limit. */
export const RING_MAX_AGE_MS = 4000;

type Kind = 'hello' | 'bye' | 'row';

interface Held {
  readonly raw: string;
  readonly at: number;
  readonly session: number;
  readonly kind: Kind;
}

/** What one take returns: rows of a SINGLE session, oldest first, and how many aged rows were dropped on the way. */
export interface Taken {
  readonly rows: string[];
  readonly dropped: number;
}

export interface PendingRing {
  /** Start a new session: rows pushed from now on belong to it. */
  beginSession(): void;
  /** Hold one row (already stamped) for the current session; the oldest non-`hello` row is evicted when full. */
  push(raw: string, at: number): void;
  /** The current session ended: its held rows other than `hello`/`bye` are dropped (native discards them anyway). */
  endSession(): void;
  /** Remove and return the oldest session's rows that are still fresh at `now`; `undefined` when nothing is held. */
  take(now: number): Taken | undefined;
  readonly size: number;
}

const kindOf = (raw: string): Kind => {
  const match = /^\{(?:"n":"(?:[^"\\]|\\.)*",)?"b":\d+,"k":"(hello|bye)"/.exec(raw);
  return match === null ? 'row' : (match[1] as Kind);
};

export function createPendingRing(maxBuffer: number = DEFAULT_MAX_BUFFER): PendingRing {
  let held: Held[] = [];
  let session = 0;
  return {
    get size(): number {
      return held.length;
    },
    beginSession(): void {
      session += 1;
    },
    push(raw, at): void {
      held.push({ raw, at, session, kind: kindOf(raw) });
      if (held.length > maxBuffer) {
        const victim = held.findIndex((row) => row.kind !== 'hello');
        held.splice(victim === -1 ? 0 : victim, 1);
      }
    },
    endSession(): void {
      held = held.filter(
        (row) => row.session !== session || row.kind === 'hello' || row.kind === 'bye',
      );
    },
    take(now): Taken | undefined {
      let dropped = 0;
      while (held.length > 0) {
        const first = (held[0] as Held).session;
        let end = 0;
        while (end < held.length && (held[end] as Held).session === first) {
          end += 1;
        }
        const batch = held.splice(0, end);
        const rows: string[] = [];
        for (const row of batch) {
          if (row.kind !== 'row' || now - row.at <= RING_MAX_AGE_MS) {
            rows.push(row.raw);
          } else {
            dropped += 1;
          }
        }
        if (rows.length > 0 || held.length === 0) {
          return rows.length > 0 || dropped > 0 ? { rows, dropped } : undefined;
        }
      }
      return undefined;
    },
  };
}
