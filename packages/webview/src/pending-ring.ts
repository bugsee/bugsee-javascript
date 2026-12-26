// The rows the top frame holds while the native sink is not attached yet (#838).
//
// A plain bounded FIFO would be enough for the first flush, but the ring has three more jobs, so it is its own unit:
// - it lives on the per-global slot (launch.ts `BridgeSlot`), so it survives `stop()` and a later `launch()` in the same page
//   (the #840 pull queue reads it; a relaunch must not lose the structure);
// - every row is tagged with the SESSION it was posted in, and a take never mixes sessions: native can tell the leftovers of a
//   stopped session from the new session's rows (whose first row is its `hello`) without a session id on the wire;
// - a row older than `RING_MAX_AGE_MS` is dropped when it is taken, because native judges a row's age on arrival and would
//   discard it (Android about 1-2 s, iOS 5 s); `hello`, `bye` and `blackout` are state messages and are never aged out (a dropped
//   `blackout a:true` would leave native recording a page that asked to be dark). The age is HOLD time (the stamp taken when the row
//   was pushed), never the row's own `ts`, so a legitimately back-dated row (a `resource` entry) is judged by how long it waited.

/** Rows held while no sink is attached. */
export const DEFAULT_MAX_BUFFER = 256;

/** A row older than this when it is taken is dropped, not sent: a 1 s margin under iOS's 5 s limit. */
export const RING_MAX_AGE_MS = 4000;

type Kind = 'hello' | 'bye' | 'blackout' | 'row';

/** One session's claim on the ring: the bridge that began it pushes and ends ONLY through it (a stale handle cannot touch a newer session). */
export interface RingSession {
  readonly id: number;
  /** The declared transport of the bridge that began it (or `probe`): rows are never handed to a bridge of another transport. */
  readonly key: string;
}

interface Held {
  readonly raw: string;
  readonly at: number;
  readonly session: number;
  readonly key: string;
  readonly kind: Kind;
}

/** What one take returns: rows of a SINGLE session, oldest first, and how many aged rows were dropped on the way. */
export interface Taken {
  readonly rows: string[];
  readonly dropped: number;
}

/** What one drain returns: rows of a SINGLE session within the character budget, plus what was dropped and whether more is held. */
export interface Drained {
  readonly rows: string[];
  /** Rows dropped for age (hold time) on the way. */
  readonly dropped: number;
  /** Rows dropped because one row alone was longer than the whole budget (`size` of the first one, for the report). */
  readonly oversize: number;
  readonly more: boolean;
}

export interface PendingRing {
  /**
   * Start a session. Rows held by an earlier session of a DIFFERENT transport key are dropped here: they were stamped for a sink the
   * new bridge may not use, and handing them to it could carry the capture nonce to a page-planted sink.
   */
  beginSession(key: string): RingSession;
  /** Hold one row (already stamped) for `session`; the oldest non-`hello` row is evicted when full. */
  push(session: RingSession, raw: string, at: number): void;
  /** `session` ended: its held rows other than `hello`/`bye` are dropped (native discards them anyway). A newer session is untouched. */
  endSession(session: RingSession): void;
  /** Remove and return the oldest session's rows that are still fresh at `now`; `undefined` when nothing is held. */
  take(now: number): Taken | undefined;
  /**
   * The pull flavour of {@link PendingRing.take} (#840): oldest first, rows of ONE session, at most `maxChars` characters of row text
   * (each row costs its length plus one for the separator). A row longer than `maxChars` can never fit, so it is dropped and counted; a
   * row that merely does not fit NOW stays at the front for the next drain. Aged rows are dropped as in `take`.
   */
  drain(now: number, maxChars: number): Drained;
  readonly size: number;
}

const kindOf = (raw: string): Kind => {
  try {
    const match = /^\{(?:"n":"(?:[^"\\]|\\.)*",)?"b":\d+,"k":"(hello|bye|blackout)"/.exec(raw);
    return match === null ? 'row' : (match[1] as Kind);
  } catch {
    // The page owns RegExp.prototype and made the read throw. An unreadable row is kept like a state message (never aged, never first to be
    // evicted): the worst case is a stale row native then discards, not a lost `blackout`.
    return 'blackout';
  }
};

export function createPendingRing(maxBuffer: number = DEFAULT_MAX_BUFFER): PendingRing {
  let held: Held[] = [];
  let counter = 0;
  return {
    get size(): number {
      return held.length;
    },
    beginSession(key): RingSession {
      counter += 1;
      held = held.filter((row) => row.key === key);
      return { id: counter, key };
    },
    push(session, raw, at): void {
      held.push({ raw, at, session: session.id, key: session.key, kind: kindOf(raw) });
      if (held.length > maxBuffer) {
        // `hello` and `blackout` carry state native cannot recover (a dropped `blackout a:true` leaves it recording a page that asked to be
        // dark, and logs/network keep flowing during a blackout), so ordinary rows and a stopped session's `bye` go first.
        const victim = held.findIndex((row) => row.kind === 'row' || row.kind === 'bye');
        held.splice(victim === -1 ? 0 : victim, 1);
      }
    },
    endSession(session): void {
      held = held.filter(
        (row) => row.session !== session.id || row.kind === 'hello' || row.kind === 'bye',
      );
    },
    drain(now, maxChars): Drained {
      let dropped = 0;
      let oversize = 0;
      const rows: string[] = [];
      let used = 0;
      while (held.length > 0 && rows.length === 0) {
        const first = (held[0] as Held).session;
        while (held.length > 0 && (held[0] as Held).session === first) {
          const row = held[0] as Held;
          if (row.kind === 'row' && now - row.at > RING_MAX_AGE_MS) {
            dropped += 1;
          } else if (row.raw.length > maxChars) {
            oversize += 1;
          } else if (used + row.raw.length + 1 > maxChars && rows.length > 0) {
            return { rows, dropped, oversize, more: true };
          } else {
            rows.push(row.raw);
            used += row.raw.length + 1;
          }
          held.shift();
        }
      }
      return { rows, dropped, oversize, more: held.length > 0 };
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
          return { rows, dropped };
        }
      }
      return undefined;
    },
  };
}
