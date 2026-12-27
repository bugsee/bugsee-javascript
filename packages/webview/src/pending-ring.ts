import {
  JSONParse,
  NumberIsNaN,
  ReflectApply,
  StringPrototypeCharCodeAt,
  StringPrototypeIncludes,
  StringPrototypeStartsWith,
} from '@bugsee/util';
import { createSlotList, type SlotList } from './slot-list';

// The rows the top frame holds while the native sink is not attached yet (#838).
//
// A plain bounded FIFO would be enough for the first flush, but the ring has three more jobs, so it is its own unit:
// - it lives on the per-global slot (launch.ts `BridgeSlot`), so it survives `stop()` and a later `launch()` in the same page
//   (the #840 pull queue reads it; a relaunch must not lose the structure);
// - every row is tagged with the SESSION it was posted in, and a take never mixes sessions: native can tell the leftovers of a
//   stopped session from the new session's rows (whose first row is its `hello`) without a session id on the wire;
// - a row older than `RING_MAX_AGE_MS` is dropped when it is taken, because native judges a row's age on arrival and would
//   discard it (per kind, see `RING_MAX_AGE_MS`/`RING_INPUT_MAX_AGE_MS` and design §12a). That check is native's for CAPTURE rows (network, log, ...) only, so ONLY those age out here:
//   `hello`, `bye`, `blackout`, `report` and `secure` are never aged. A dropped `blackout a:true` would leave native recording a page that
//   asked to be dark; a `report` is a whole error/crash report a late attach must not lose; `secure` is masking state (fail closed: never
//   silently dropped), COALESCED to the latest per session so it cannot fill the ring. The age is HOLD time (the stamp taken when the row
//   was pushed), never the row's own `ts`, so a legitimately back-dated row (a `resource` entry) is judged by how long it waited.

/** Rows held while no sink is attached. */
export const DEFAULT_MAX_BUFFER = 256;

/**
 * A capture row older than this when it is taken is dropped, not sent: a 1 s margin under iOS's 5 s limit. Per kind (what native does with a
 * late row; Android answered 2026-12-26): log/events.user are re-stamped on arrival and breadcrumbs/crash markers clamped (kept); network rows read
 * through `drain()` are accepted up to 5 s and resource rows have no age check; so all of those keep this 4 s.
 */
export const RING_MAX_AGE_MS = 4000;

/**
 * An `input` row older than this is dropped, not sent: Android keeps input only about 1-2 s ON PURPOSE (a late input is judged against the
 * secure areas of the wrong moment). The row's own `ts` is not used, the hold time is, like every other age here.
 */
export const RING_INPUT_MAX_AGE_MS = 1000;

type Kind = 'hello' | 'bye' | 'blackout' | 'report' | 'secure' | 'input' | 'row';

/** One session's claim on the ring: the bridge that began it pushes and ends ONLY through it (a stale handle cannot touch a newer session). */
export interface RingSession {
  readonly id: number;
  /** The declared transport of the bridge that began it (or `probe`): rows are never handed to a bridge of another transport. */
  readonly key: string;
}

interface Held {
  readonly raw: string;
  /** The hold stamp; `undefined` when the clock could not be read then: a row of unknown age is never aged out. */
  readonly at: number | undefined;
  readonly session: number;
  readonly key: string;
  readonly kind: Kind;
  /** A sub-resource network row (`mechanism: "resource"`): never aged, so the two rows of a pair cannot be split by age. */
  readonly resource: boolean;
}

/** What one take returns: rows of a SINGLE session, oldest first, and how many aged rows were dropped on the way. */
export interface Taken {
  /** A {@link SlotList}, never an array (#859): the rows carry the capture nonce and a page can patch `Array.prototype`. */
  readonly rows: SlotList<string>;
  readonly dropped: number;
}

/** What one drain returns: rows of a SINGLE session within the character budget, plus what was dropped and whether more is held. */
export interface Drained {
  /** A {@link SlotList}, never an array (the rows carry the capture nonce and a page can patch `Array.prototype`: #859). */
  readonly rows: SlotList<string>;
  /** Rows dropped for age (hold time) on the way. */
  readonly dropped: number;
  /** Rows dropped because one row alone was longer than the whole budget (a count). */
  readonly oversize: number;
  readonly more: boolean;
}

/** A drain not yet taken out of the ring: built first, removed by `commit()` once the caller holds the finished answer, so a failure loses nothing. */
export interface Peeked extends Drained {
  commit(): void;
}

export interface PendingRing {
  /**
   * Start a session. Rows held by an earlier session of a DIFFERENT transport key are dropped here: they were stamped for a sink the
   * new bridge may not use, and handing them to it could carry the capture nonce to a page-planted sink.
   */
  beginSession(key: string): RingSession;
  /**
   * Hold one row (already stamped) for `session`. `rowClass` is the {@link classifyRow} of the row BEFORE it was stamped (the host bridge always passes it, so the
   * stamped text is never inspected); omitted, the row is classified here, which is only for a row that carries no nonce. A `secure` replaces the session's earlier `secure`. When full the oldest capture row is
   * evicted; only if none is left a protected row goes (a `blackout` a newer one supersedes (coalesced, no overflow), then the NEWEST `report` so the oldest are kept, then a `bye`, ...).
   * Returns true when such a protected row was sacrificed (an overflow the host reports); false otherwise.
   */
  push(session: RingSession, raw: string, at: number | undefined, rowClass?: RowClass): boolean;
  /** `session` ended: its held capture/`secure`/`blackout` rows are dropped (native discards them anyway); `hello`, `bye` and `report` stay. A newer session is untouched. */
  endSession(session: RingSession): void;
  /** Remove and return the oldest session's rows that are still fresh at `now`; `undefined` when nothing is held. */
  take(now: number | undefined, limit?: number): Taken | undefined;
  /** How many held rows belong to sessions up to `limit` (a bridge's own and earlier ones). */
  countUpTo(limit: number): number;
  /**
   * Run `send`, a flush of `session`'s bridge, with `finish` on record while it runs: `finish` sends whatever that flush still owes the wire and is
   * safe to run from inside `send` (#863). The ring is shared by the bridges of one page, and a host can stop one and launch the next from inside the
   * first one's `onError`, while rows of the old flush are still to be sent. `send` is handed `finishOthers`, which finishes the flush of ANOTHER
   * session that was under way when this one began.
   */
  sending(session: RingSession, finish: () => void, send: (finishOthers: () => void) => void): void;
  /** Whether another session's flush is under way (this call comes from inside it). */
  othersUnderWay(session: RingSession): boolean;
  /**
   * The pull flavour of {@link PendingRing.take} (#840): oldest first, rows of ONE session, at most `maxChars` characters of row text
   * (each row costs the length of `encode(row)`, the form it is handed out in, plus one for the separator; `encode` defaults to the row
   * itself). The returned `rows` are the encoded strings. A row whose encoding is longer than `maxChars` can never fit, so it is dropped and counted; a
   * row that merely does not fit NOW stays at the front for the next drain. Aged rows are dropped as in `take`.
   * `peek` removes nothing until `commit()` is called: the caller assembles the whole answer first, and a failure on the way keeps every row.
   */
  peek(now: number | undefined, maxChars: number, encode?: (raw: string) => string): Peeked;
  drain(now: number | undefined, maxChars: number, encode?: (raw: string) => string): Drained;
  readonly size: number;
}

/** Only a capture row whose stamp AND the current reading are both known can be too old. */
const isAged = (row: Held, now: number | undefined): boolean =>
  !row.resource &&
  (row.kind === 'row' || row.kind === 'input') &&
  row.at !== undefined &&
  now !== undefined &&
  now - row.at > (row.kind === 'input' ? RING_INPUT_MAX_AGE_MS : RING_MAX_AGE_MS);

// Row classification reads the text with pinned string methods only, never a RegExp: a successful match updates the realm-wide legacy statics
// (`RegExp.input`, `lastMatch`, `$_`, `$1`...), readable by any page script without patching a thing (#859). The rows are also classified BEFORE they are
// stamped, so even the string methods only ever see a row without the capture nonce.
const startsAt = (raw: string, needle: string, position: number): boolean =>
  ReflectApply(StringPrototypeStartsWith, raw, [needle, position]) as boolean;
const codeAt = (raw: string, position: number): number =>
  ReflectApply(StringPrototypeCharCodeAt, raw, [position]) as number;
// Likewise `includes`: a held row already carries the capture nonce, so a replaced method must never be handed one.
const textHas = (raw: string, needle: string): boolean =>
  ReflectApply(StringPrototypeIncludes, raw, [needle]) as boolean;

/**
 * Whether a held `entry` row is a sub-resource network row, read from the PARSED envelope, never from a substring: a header or body that merely
 * contains the text must not make a row immortal. The wire shape is the one `encode(entryMessage(...))` writes: the payload JSON spliced in as an inline
 * object, `{"timestamp":..,"data":{"mechanism":"resource",...}}` (or a bare row). A cheap text guard first, inside the same boundary (the page owns
 * `String.prototype`), because this runs for every held row. Unparseable or any other shape is not a resource row.
 */
const isResourceRow = (raw: string): boolean => {
  try {
    if (!textHas(raw, '"t":"network"') || !textHas(raw, 'resource')) {
      return false;
    }
    const envelope = JSONParse(raw) as { k?: unknown; t?: unknown; p?: unknown } | null;
    if (envelope === null || envelope.k !== 'entry' || envelope.t !== 'network') {
      return false;
    }
    const record = envelope.p as { data?: unknown } | null | undefined;
    const row = (
      record !== null && typeof record === 'object' && record.data !== undefined
        ? record.data
        : record
    ) as { mechanism?: unknown } | null | undefined;
    return row !== null && typeof row === 'object' && row.mechanism === 'resource';
  } catch {
    return false;
  }
};

const STATE_KINDS: readonly Kind[] = ['hello', 'bye', 'blackout', 'report', 'secure'];

/**
 * The kind of a row, from its wire prefix `{"b":N,"k":"<kind>"...` (a row that was already stamped, `{"n":"...","b":...`, reads the same). `hello`, `bye`,
 * `blackout`, `report` and `secure` are state messages; an `entry` of type `input` is `input`; anything else (including a prefix that is not the wire
 * shape) is an ordinary capture `row`.
 */
const kindOf = (raw: string): Kind => {
  if (!startsAt(raw, '{', 0)) {
    return 'row';
  }
  let at = 1; // past the opening brace
  if (startsAt(raw, '"n":"', at)) {
    // The capture nonce member of a stamped row: a JSON string (a backslash escapes the next character), then a comma.
    at += 5;
    for (;;) {
      const code = codeAt(raw, at);
      if (NumberIsNaN(code)) {
        return 'row'; // ran off the end: not the wire shape
      }
      if (code === 92) {
        // A backslash escapes the next character, which is any but a line terminator (the old pattern's `.`).
        const escaped = codeAt(raw, at + 1);
        if (
          NumberIsNaN(escaped) ||
          escaped === 10 ||
          escaped === 13 ||
          escaped === 0x2028 ||
          escaped === 0x2029
        ) {
          return 'row';
        }
        at += 2;
      } else if (code === 34) {
        break;
      } else {
        at += 1;
      }
    }
    if (!startsAt(raw, ',', at + 1)) {
      return 'row';
    }
    at += 2;
  }
  if (!startsAt(raw, '"b":', at)) {
    return 'row';
  }
  at += 4;
  const digitsFrom = at;
  while (codeAt(raw, at) >= 48 && codeAt(raw, at) <= 57) {
    at += 1;
  }
  if (at === digitsFrom || !startsAt(raw, ',"k":"', at)) {
    return 'row';
  }
  at += 6;
  for (let i = 0; i < STATE_KINDS.length; i += 1) {
    if (startsAt(raw, STATE_KINDS[i] as string, at)) {
      return STATE_KINDS[i] as Kind;
    }
  }
  return startsAt(raw, 'entry","t":"input"', at) ? 'input' : 'row';
};

/** What the ring needs to know about a row; worked out ONCE, from the row as it was BEFORE it was stamped (see {@link classifyRow}). */
export interface RowClass {
  readonly kind: Kind;
  readonly resource: boolean;
}

/**
 * Classify a row. The host bridge calls this on the row BEFORE stamping it, so no string operation (and no realm-wide state a successful match would update)
 * ever touches a row that carries the capture nonce.
 */
export const classifyRow = (raw: string): RowClass => {
  const kind = kindOf(raw);
  return { kind, resource: kind === 'row' && isResourceRow(raw) };
};

export function createPendingRing(maxBuffer: number = DEFAULT_MAX_BUFFER): PendingRing {
  // Held rows carry the capture nonce: they live in a list the page cannot reach (see slot-list.ts), and nothing below builds an array or
  // calls an array method (#859).
  const held: SlotList<Held> = createSlotList<Held>();
  let counter = 0;
  /** The flush under way, if any. */
  let underWay: { readonly session: number; readonly finish: () => void } | undefined;
  const heldAt = (i: number): Held => held.get(i);
  const ring: PendingRing = {
    get size(): number {
      return held.length;
    },
    beginSession(key): RingSession {
      counter += 1;
      held.retain((row) => row.key === key);
      return { id: counter, key };
    },
    push(session, raw, at, rowClass = classifyRow(raw)): boolean {
      const kind = rowClass.kind;
      if (kind === 'secure') {
        held.retain((row) => row.session !== session.id || row.kind !== 'secure');
      }
      held.push({
        raw,
        at,
        session: session.id,
        key: session.key,
        kind,
        resource: rowClass.resource,
      });
      if (held.length <= maxBuffer) {
        return false;
      }
      // Capture rows go first (the oldest is the one most likely already too old). `hello`, `blackout`, `report` and `secure` carry state native
      // cannot recover, so they are touched only when nothing else is left: then a `blackout` that a newer one supersedes (no state is lost), the newest `report` (the oldest are kept), a stopped session's `bye`, and last whatever is oldest (never the newest `blackout`'s state while anything else is left).
      const ordinary = held.firstIndex((row) => row.kind === 'row' || row.kind === 'input');
      if (ordinary !== -1) {
        held.removeAt(ordinary);
        return false;
      }
      // `blackout` is latest-wins state: an OLDER one is superseded by the newest, so it goes (coalescing, no state lost); the newest never does.
      let newestBlackout = -1;
      for (let i = held.length - 1; i >= 0 && newestBlackout === -1; i -= 1) {
        if (heldAt(i).kind === 'blackout') {
          newestBlackout = i;
        }
      }
      const superseded = held.firstIndex(
        (row, i) => row.kind === 'blackout' && i !== newestBlackout,
      );
      if (superseded !== -1) {
        held.removeAt(superseded);
        return false;
      }
      let victim = -1;
      for (let i = held.length - 1; i >= 0; i -= 1) {
        if (heldAt(i).kind === 'report') {
          victim = i;
          break;
        }
      }
      if (victim === -1) {
        victim = held.firstIndex((row) => row.kind === 'bye');
      }
      if (victim === -1) {
        // Nothing left but state: the oldest that is neither a `hello` nor the newest `blackout` (a `secure`, a `report`), else the oldest.
        victim = held.firstIndex((row, i) => row.kind !== 'hello' && i !== newestBlackout);
      }
      held.removeAt(victim === -1 ? 0 : victim);
      return true;
    },
    endSession(session): void {
      held.retain(
        (row) =>
          row.session !== session.id ||
          row.kind === 'hello' ||
          row.kind === 'bye' ||
          row.kind === 'report',
      );
    },
    countUpTo(limit): number {
      let count = 0;
      for (let i = 0; i < held.length; i += 1) {
        if (heldAt(i).session <= limit) {
          count += 1;
        }
      }
      return count;
    },
    sending(session, finish, send): void {
      const outer = underWay;
      underWay = {
        session: session.id,
        // What a flush already under way owes is older than what this one does, whichever bridge it belongs to.
        finish:
          outer === undefined
            ? finish
            : (): void => {
                outer.finish();
                finish();
              },
      };
      try {
        send((): void => {
          if (outer !== undefined && outer.session !== session.id) {
            outer.finish();
          }
        });
      } finally {
        underWay = outer;
      }
    },
    othersUnderWay(session): boolean {
      return underWay !== undefined && underWay.session !== session.id;
    },
    peek(now, maxChars, encode = (raw: string): string => raw): Peeked {
      let dropped = 0;
      let oversize = 0;
      const rows = createSlotList<string>();
      let used = 0;
      let consumed = 0; // how many held rows from the front this answer accounts for (sent, aged out or too large)
      let more = false;
      while (consumed < held.length && rows.length === 0) {
        const first = heldAt(consumed).session;
        while (consumed < held.length && heldAt(consumed).session === first) {
          const row = heldAt(consumed);
          if (isAged(row, now)) {
            dropped += 1;
          } else {
            const text = encode(row.raw);
            if (text.length > maxChars) {
              oversize += 1;
            } else if (used + text.length + 1 > maxChars && rows.length > 0) {
              more = true;
              break;
            } else {
              rows.push(text);
              used += text.length + 1;
            }
          }
          consumed += 1;
        }
        if (more) {
          break;
        }
      }
      const count = consumed;
      return {
        rows,
        dropped,
        oversize,
        more: more || count < held.length,
        commit: (): void => {
          for (let i = 0; i < count; i += 1) {
            held.removeAt(0);
          }
        },
      };
    },
    drain(now, maxChars, encode): Drained {
      const peeked = ring.peek(now, maxChars, encode);
      peeked.commit();
      return {
        rows: peeked.rows,
        dropped: peeked.dropped,
        oversize: peeked.oversize,
        more: peeked.more,
      };
    },
    take(now, limit): Taken | undefined {
      let dropped = 0;
      while (held.length > 0) {
        const first = heldAt(0).session;
        if (limit !== undefined && first > limit) {
          return dropped > 0 ? { rows: createSlotList<string>(), dropped } : undefined; // the rest is a newer session's: its own bridge takes it
        }
        let end = 0;
        while (end < held.length && heldAt(end).session === first) {
          end += 1;
        }
        const rows = createSlotList<string>();
        for (let i = 0; i < end; i += 1) {
          const row = held.removeAt(0);
          if (!isAged(row, now)) {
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
  return ring;
}
