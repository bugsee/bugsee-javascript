import {
  guardedSink,
  JSONStringify,
  NumberIsFinite,
  PinnedGlobalThis,
  ReflectApply,
  StringPrototypeSlice,
  StringPrototypeStartsWith,
} from '@bugsee/util';
import { ownOptions } from './own-options';
import {
  classifyRow,
  createPendingRing,
  DEFAULT_MAX_BUFFER,
  type PendingRing,
} from './pending-ring';
import { bindSink } from './pinned-bind';
import { PROTOCOL_VERSION } from './protocol';
import { createSlotList, type SlotList } from './slot-list';

export { DEFAULT_MAX_BUFFER };
// The JS→native channel across the WebView boundary. Two host shapes
// are supported, under the same interface name and the same wire: Android registers an `@JavascriptInterface`
// object `window.BugseeBridge` whose `post(raw)` receives each wire string; iOS registers a
// `WKScriptMessageHandler` reached at `window.webkit.messageHandlers.BugseeBridge.postMessage(raw)`. The bridge
// is usually attached before the page script runs (native registers it on the WebView/configuration first), but
// to be robust it tolerates a not-yet-attached window: it HOLDS rows in a bounded, session-tagged ring (pending-ring.ts, on the
// per-global slot) and flushes them from a bounded retry timer (or the next post) once the bridge appears, dropping rows held longer
// than their bound (4 s; `input` 1 s) because native would discard them (#838). A native
// send failure routes to onError and NEVER throws into the embedded app (capture must not alter app behavior).
// The late-page transport for Android pages loaded before the bridge existed is #840; this is the primary path.

/** Reported through `onError` (a plain object, not an Error: it is a diagnostic) when a late-attach flush drops rows too old to be accepted. */
export interface StaleRowsDropped {
  readonly kind: 'stale_rows_dropped';
  readonly count: number;
}

/** Reported (once per bridge) when the ring was full of rows that must never be dropped and one of them had to be (a flood of `report`s). */
export interface HeldRowsOverflow {
  readonly kind: 'held_rows_overflow';
}

const RETRY_MS = 250;
const RETRY_LIMIT = 40;

/**
 * The limits of one `batch` message (#915). Both natives take 1,048,576 UTF-16 units and 1,000 entries and drop the rest SILENTLY, so a
 * batch is closed well below both, before a row is added. A single row longer than the limit goes alone, as it always has.
 */
export const MAX_BATCH_UNITS = 200_000;
export const MAX_BATCH_ENTRIES = 500;
/** A batch of network rows alone says so, right after its kind. */
const NETWORK_MARK = '"t":"network",';
/** How an encoded network `entry` begins (see `encode`). */
const NETWORK_ROW = `{"b":${PROTOCOL_VERSION},"k":"entry","t":"network",`;

// Pinned at module scope, before page script can run: a page that replaces `JSON.stringify` would
// otherwise control how the nonce is serialized on every message we send.
const jsonStringify = JSONStringify;
// Likewise the clock that judges a held row's age.
const pinnedDateNow = Date.now;
// The string methods stamping uses, pinned for the same reason: a page that replaces them after load must neither steer the splice nor see a row.

/**
 * A clock that never throws. The default is the `Date.now` pinned at load (a page that replaces it afterwards does not steer ageing). A
 * reading that fails (it throws, or is not a finite number) is UNKNOWN (`undefined`), not zero: a row stamped then is of unknown age and is never
 * aged out, and nothing is aged while the clock cannot be read. Capture must never alter the host app, so nothing here throws.
 */
export function createGuardedClock(
  read: () => number | undefined = (): number => ReflectApply(pinnedDateNow, Date, []) as number,
): () => number | undefined {
  return (): number | undefined => {
    try {
      const reading = read();
      return NumberIsFinite(reading) ? reading : undefined;
    } catch {
      return undefined;
    }
  };
}

/** What `createHostBridge` returns: the channel plus the end-of-session hook only the launcher uses. */
export interface EndableHostBridge extends HostBridge {
  /**
   * Post a timeline `entry` envelope. Inside {@link group} it is collected and leaves with the others as one `batch`; anywhere else it
   * is exactly {@link HostBridge.post}. Only `entry` envelopes may be given: native reads every batch element as one.
   */
  postEntry(raw: string): void;
  /**
   * Run `run`, a SYNCHRONOUS producer of several rows, and send the entries it posted as one message when it returns (or throws). No
   * timer and no queue: nothing is held past this call. Any other {@link HostBridge.post} made meanwhile sends the collected entries
   * first, so the order on the wire is the order of the calls.
   */
  group(run: () => void): void;
  /** The session this bridge served ended (after its `bye` was posted): held rows other than `hello`/`bye` are dropped and no retry runs for it. */
  end(): void;
}

/** The JS→native channel: post a wire string; never throws. */
export interface HostBridge {
  /** Whether the native bridge is currently attached (`window.BugseeBridge.post` present). */
  readonly available: boolean;
  /** Post a wire message across the boundary (buffered if the bridge is not yet attached). */
  post(raw: string): void;
}

/**
 * The two shapes a native host can expose, under the SAME name so the wire and the auth are identical:
 * - Android registers an `@JavascriptInterface` object as `window.BugseeBridge`, called via `post(raw)`.
 * - iOS registers a `WKScriptMessageHandler`, reached at
 *   `window.webkit.messageHandlers.BugseeBridge.postMessage(raw)`.
 *
 * Only the call shape differs; the envelope, the capture nonce and the pinning discipline are shared. Note
 * neither is the legacy `BugseeJsListener` handler — that speaks the old protocol and coexists with this one.
 */
interface HostBridgeGlobal {
  BugseeBridge?: { post?: (raw: string) => void };
  webkit?: { messageHandlers?: { BugseeBridge?: { postMessage?: (raw: string) => void } } };
}

/**
 * Which sink native actually registered.
 *
 * Native knows this and the page does not, which is the entire point: each native populates one of the two
 * names and leaves the other permanently VACANT — Android's `addJavascriptInterface` creates
 * `window.BugseeBridge` and never `window.webkit`; iOS's `addScriptMessageHandler:name:` creates
 * `webkit.messageHandlers.BugseeBridge` and never `window.BugseeBridge`. A vacant name is a page-writable
 * slot, so any scheme that PROBES hands the capture stream to a well-formed plant at whichever name the
 * platform leaves empty.
 */
export type HostBridgeTransport = 'android' | 'webkit';

/** Build the host bridge over a global (default `globalThis`); buffers until the native bridge attaches. */
export function createHostBridge(opts?: {
  global?: object;
  maxBuffer?: number;
  /** The held-rows ring. Pass the per-global one so it outlives this bridge; a private one is made otherwise. */
  ring?: PendingRing;
  /** Clock for the age of held rows (tests); `Date.now` by default. */
  now?: () => number | undefined;
  /** Called after a row was HELD into an EMPTY ring (the launcher's doorbell: rows now wait for a pull). */
  onHeld?: () => void;
  /** Timer seam for the late-attach retry (tests); the realm's `setTimeout` by default. */
  setTimeout?: (fn: () => void, ms: number) => unknown;
  onError?: (error: unknown) => void;
  /**
   * The native-minted CAPTURE nonce (a different secret from the control nonce), stamped as `n` on every outgoing message so native can tell this SDK's
   * traffic from a page script's.
   *
   * Without it native cannot: `BugseeBridge.post` is reachable from every frame, so any script can inject
   * fabricated `log`/`network`/`events`/`traces`/`breadcrumbs` entries into the customer's session — and
   * with no rate limit, can loop until the ring buffer evicts the real capture of the bug being reported.
   * Omitted → the previous wire bytes exactly, for hosts that mint no nonce.
   */
  nonce?: string;
  /**
   * The sink native registered, declared over the same out-of-band route that carries the nonces (the
   * bootstrap native interpolates into the injected bundle).
   *
   * When given, ONLY that sink is ever used and the other name is ignored however well-formed it looks.
   * There is no fallback: native said which one it registered, so anything at the other name is by
   * definition not native's.
   *
   * Omitted → both are probed, which is what hosts predating this option do. That probe is best-effort by
   * construction and is exactly what declaring the transport exists to replace.
   */
  transport?: HostBridgeTransport;
}): EndableHostBridge {
  // `opts` is an ordinary object, so a key it does not hold (`now`, `onError`, `transport`, `setTimeout`...) is looked up on `Object.prototype`, which the page
  // owns: a getter planted there runs with `this === opts` and reads `this.nonce` (#859). Only the own keys are copied, into a prototype-less bag.
  const options = ownOptions(opts);
  const global = (options.global ?? PinnedGlobalThis) as HostBridgeGlobal;
  const ring = options.ring ?? createPendingRing(options.maxBuffer ?? DEFAULT_MAX_BUFFER);
  // The clock: see `createGuardedClock` (the pinned `Date.now`; a failed reading is UNKNOWN, never zero).
  const clock = createGuardedClock(options.now);
  const onError = guardedSink(options.onError) ?? ((): void => {});
  const nonce = options.nonce;
  const transport = options.transport;
  const session = ring.beginSession(transport ?? 'probe');

  // PINNED on first resolve.
  //
  // This used to re-read `global.BugseeBridge` on every post, so any script loading after the SDK could
  // assign its own `{post}` and receive the whole capture stream — logs, request URLs, bodies — while the
  // SDK kept working. JS-side redaction is off by default (native re-redacts on receipt), so what a tap
  // reads is un-redacted.
  //
  // Resolution stays LAZY because the original reason for it is real: native may register the interface
  // after this script starts. So we look until we find one, pin it, and never look again — a later swap of
  // the page global is simply not observed, and traffic keeps flowing to the real native sink.
  //
  // Deliberately NOT reported when a swap happens: detecting it costs a global read per post to surface an
  // event the SDK cannot act on, and a page could trigger it at will to flood `onError`.
  //
  // What is pinned is the BOUND METHOD, not the object. Holding the object still read
  // `sink.post` on every send, so `window.BugseeBridge.post = evil` — a property write that never touches
  // the binding pinning watches — rerouted the whole capture stream. Binding captures the receiver too,
  // which is what a Java `@JavascriptInterface` host object needs.
  let pinned: ((raw: string) => void) | undefined;

  /**
   * Each probe guards ITSELF, so one hostile name cannot suppress the other.
   *
   * A page can install a throwing getter on either name. Under a single shared try/catch, a getter on the
   * VACANT name aborts resolution before the real sink is ever consulted — turning "plant a `{}`", which
   * the usable-sink fall-through already defeats, into "plant a thrower", which would defeat it. That is a
   * denial-of-capture primitive at exactly the name the fall-through exists to neutralise.
   */
  // Reported ONCE per bridge, like the control channel's rejection diagnostic. `findSink` re-runs on
  // every post until a sink pins, so a page that installs a throwing getter drives one `onError` per
  // captured entry — and the page sets the entry rate. This module already refuses that elsewhere ("a
  // page could trigger it at will to flood `onError`"); the guard must not quietly reverse the rule.
  let reportedProbeError = false;
  const guarded = (probe: () => ((raw: string) => void) | undefined) => {
    try {
      return probe();
    } catch (error) {
      if (!reportedProbeError) {
        reportedProbeError = true;
        // `onError` is arbitrary host code and may throw. Bare, it converts the hostile-getter path from
        // "throws into the host app" into "throws into the host app via your error handler" — which is
        // the exact outcome this guard exists to prevent.
        try {
          onError(error);
        } catch {
          // the host's own handler failed; there is nowhere left to report it
        }
      }
      return undefined;
    }
  };

  /** The Android `@JavascriptInterface` sink, bound — a Java host object needs its receiver. */
  const androidSink = (): ((raw: string) => void) | undefined =>
    guarded(() => {
      const android = global.BugseeBridge;
      return typeof android?.post === 'function' ? bindSink(android.post, android) : undefined;
    });

  /** The iOS `WKScriptMessageHandler` sink, bound — `webkit.messageHandlers.X` is a host object too. */
  const webkitSink = (): ((raw: string) => void) | undefined =>
    guarded(() => {
      const handler = global.webkit?.messageHandlers?.BugseeBridge;
      return typeof handler?.postMessage === 'function'
        ? bindSink(handler.postMessage, handler)
        : undefined;
    });

  /**
   * Find a USABLE sink, without pinning.
   *
   * A DECLARED transport is exclusive: only that sink is consulted, and its absence is never a reason to
   * try the other. Probing by preference order cannot be made safe, because the name a platform does NOT
   * use stays page-writable — so a well-formed plant there takes the whole capture stream, on iOS without
   * even needing to win a race, since `window.BugseeBridge` is never occupied there.
   *
   * Undeclared falls back to probing, for hosts that predate the option. "Usable" is load-bearing there:
   * falling through a malformed sink stops a `{}` plant from shadowing a real handler. It is also why a
   * malformed sink is never PINNED — the SDK could then never reach a bridge that attached correctly
   * afterwards, which is worse than re-resolving.
   *
   * Every read here touches page-reachable properties, and a page can install a throwing getter on any of
   * them. Resolution runs OUTSIDE the send try/catch, so without this guard a hostile getter turns
   * `launch()` and every later capture call into an exception inside the host app.
   */
  const findSink = (): ((raw: string) => void) | undefined => {
    // Probe ONLY when nothing was declared. Keying exclusivity on `=== 'android'` and letting everything
    // else fall through means an unrecognized value — a typo, a trailing space, a transport added by a
    // newer native — silently reverts to the insecure probe. An option whose whole purpose is to fail
    // closed must not fail open on a value it does not recognise.
    if (transport === undefined) {
      return androidSink() ?? webkitSink();
    }
    return transport === 'android' ? androidSink() : webkitSink();
  };

  const resolve = (): ((raw: string) => void) | undefined => {
    if (pinned !== undefined) {
      return pinned;
    }
    pinned = findSink();
    return pinned;
  };

  /**
   * Splice the nonce in as the first member. Done HERE — the one place every message leaves through,
   * buffered or direct — rather than at each `encode` call site, so a new sender cannot forget it and have
   * its traffic silently dropped by native as forged.
   *
   * The guard on `{"b":` is what keeps this a safe string operation: every encoded envelope starts that way
   * (see `encode`), so there is always a member to precede. Anything else is passed through untouched
   * rather than corrupted into `{"n":"…",}`.
   */
  const stamp = (raw: string): string =>
    nonce === undefined || !(ReflectApply(StringPrototypeStartsWith, raw, ['{"b":']) as boolean)
      ? raw
      : `{"n":${jsonStringify(nonce)},${ReflectApply(StringPrototypeSlice, raw, [1]) as string}`;

  // The page owns `String.prototype`, so stamping can fail. It is inside the same boundary as the send: the failure goes to `onError` (once per
  // bridge, because the page can make every post fail) and the row is NOT sent unstamped. Native would drop it as forged anyway; not sending
  // it keeps an un-nonced row off the wire altogether.
  let stampReported = false;
  const stampOrDrop = (raw: string, report = onError): string | undefined => {
    try {
      return stamp(raw);
    } catch (error) {
      if (!stampReported) {
        stampReported = true;
        report(error);
      }
      return undefined;
    }
  };

  const send = (sink: (raw: string) => void, raw: string): void => {
    try {
      sink(raw);
    } catch (error) {
      onError(error);
    }
  };

  /** A row that is not stamped yet: stamp, then send, both inside the boundary. */
  const sendNew = (sink: (raw: string) => void, raw: string): void => {
    const text = stampOrDrop(raw);
    if (text !== undefined) {
      send(sink, text);
    }
  };

  // Held rows are STAMPED when they are pushed (not when they leave): the ring outlives this bridge, and a row held by an earlier
  // launch must keep that launch's nonce.
  const notifyHeld = (): void => {
    try {
      options.onHeld?.();
    } catch {
      // the doorbell is best-effort
    }
  };
  let flushing = false;
  /** `again`: this flush follows one during which the session ended, and no further one follows it. */
  const flush = (
    sink: (raw: string) => void,
    inFlight?: { raw: string | undefined },
    again = false,
  ): void => {
    if (flushing) {
      // A retry that fired from inside the sink (a page timer run synchronously): a nested flush would take the next session's rows while this
      // one's batch is still being sent and interleave them. It is dropped, not queued: what it would send is what the outer flush is sending,
      // and rows that arrive meanwhile were armed by the `post` that held them.
      return;
    }
    // Another bridge's flush may be under way: then this one was reached from inside it (a stop and relaunch in its `onError`, or a sink that
    // re-enters), and what that one still owes goes out first (#863).
    if (ring.countUpTo(session.id) === 0 && !ring.othersUnderWay(session)) {
      return;
    }
    let budget = 0;
    let dropped = 0;
    let batch: SlotList<string> | undefined;
    let next = 0;
    // While another bridge is running `finish`, the host is already inside a handler this flush called (that is where the other bridge came from),
    // possibly inside its `launch()`. Calling it again there could nest a second relaunch in the first: failures wait for this flush to report them.
    let borrowed = false;
    const failures = createSlotList<unknown>();
    const fail = (error: unknown): void => {
      if (borrowed) {
        failures.push(error);
      } else {
        onError(error);
      }
    };
    const sendOld = (raw: string): void => {
      try {
        sink(raw);
      } catch (error) {
        fail(error);
      }
    };
    /**
     * Send held rows of sessions up to `limit`: within the budget, or all of them. The cursor moves BEFORE each send, so it can be re-entered from
     * inside one.
     */
    const walk = (limit: number, all: boolean): void => {
      for (;;) {
        // A counted walk over the list (never `for...of`, which reads the page-owned `Array.prototype[Symbol.iterator]`: #859).
        if (batch !== undefined && next < batch.length) {
          const at = next;
          next += 1;
          sendOld(batch.get(at));
          continue;
        }
        const taken = all || budget > 0 ? ring.take(clock(), limit) : undefined;
        if (taken === undefined) {
          return;
        }
        dropped += taken.dropped;
        budget -= taken.rows.length + taken.dropped;
        batch = taken.rows;
        next = 0;
      }
    };
    const sendBatches = (): void => walk(session.id, false);
    /**
     * A flush during which this session was stopped: the row whose post started it goes out NOW, before the queued `bye` (and after every earlier
     * session's rows, which are still held when this bridge was stopped while it was finishing another one's flush).
     */
    const sendInFlight = (): void => {
      if (ended && inFlight?.raw !== undefined) {
        const row = inFlight.raw;
        inFlight.raw = undefined;
        walk(session.id - 1, true);
        const text = stampOrDrop(row, fail);
        if (text !== undefined) {
          sendOld(text);
        }
      }
    };
    const finish = (): void => {
      borrowed = true; // never cleared: whatever this flush still sends after this, it reports at its end
      sendBatches();
      sendInFlight();
    };
    ring.sending(session, finish, (finishOthers) => {
      flushing = true; // from before the other flush is finished: what that re-enters must not flush this bridge past it
      try {
        finishOthers();
        sendInFlight(); // this session was stopped while the other one was being finished
        // At most what is held NOW: a row pushed during the flush (a sink that throws into an `onError` that logs, which is captured and
        // posted again) waits for the next flush instead of being retaken here, which would never end.
        // Only this bridge's own sessions (and earlier ones): a replacement session's rows (another transport, a sink that is not there yet)
        // are for ITS bridge, and this sink must never carry them.
        budget = ring.countUpTo(session.id);
        sendBatches();
      } finally {
        flushing = false;
      }
      reportAndSettle(sink, dropped, sendInFlight, again);
      while (failures.length > 0) {
        onError(failures.removeAt(0));
      }
    });
  };
  const reportAndSettle = (
    sink: (raw: string) => void,
    dropped: number,
    sendInFlight: () => void,
    again: boolean,
  ): void => {
    if (dropped > 0) {
      // Once per flush: the ring is empty afterwards and later posts go straight through, so this cannot be driven by the page.
      onError({ kind: 'stale_rows_dropped', count: dropped } satisfies StaleRowsDropped);
    }
    sendInFlight();
    // What is left is judged for THIS bridge's sessions only: a newer session's held rows are not a reason to retry or to loop here.
    if (ring.countUpTo(session.id) === 0) {
      leftoverTries = 0;
    } else if (ended) {
      // A stop from inside this flush: its `bye` (held behind the rest) must still reach native. Only once: what a second flush leaves
      // is behind a newer session's row, which this bridge may not take, so another would be the same again, without end (#909).
      if (!again) {
        flush(sink, undefined, true);
      }
    } else if (!armed) {
      // A page timer run synchronously by the sink can fire the timer a post armed during this flush while the nested flush was refused:
      // nothing would be pending for the rows that are left.
      arm(true);
    }
    // (rows that arrived DURING the flush were armed by the `post` that pushed them: a flush has no other way to leave rows behind)
  };

  let timerReported = false;
  const realm = global as { setTimeout?: (fn: () => void, ms: number) => unknown };
  // The page owns `setTimeout` and a getter on it can throw: it is read inside the guard, at the moment a timer is wanted, never at construction.
  const timer =
    options.setTimeout ??
    ((fn: () => void, ms: number): unknown => {
      try {
        const set = realm.setTimeout;
        return typeof set === 'function' ? ReflectApply(set, realm, [fn, ms]) : false; // absent: not set, the caller must not believe one is pending
      } catch (error) {
        if (!timerReported) {
          timerReported = true; // a throwing getter would otherwise report on every arm (the page can make every arm fail)
          onError(error);
        }
        return false;
      }
    });
  let armed = false;
  let armedAt = 0;
  let generation = 0;
  let retries = 0;
  let leftoverTries = 0;
  let overflowReported = false;
  /** Hold one row; a ring that had to sacrifice a protected row (`report`, `secure`, ...) is told once through onError. */
  const hold = (raw: string): void => {
    // Classified BEFORE stamping: the stamped text must never meet a string operation that touches realm-wide state (the RegExp statics) (#859).
    const rowClass = classifyRow(raw);
    const text = stampOrDrop(raw);
    if (text === undefined) {
      return;
    }
    if (ring.push(session, text, clock(), rowClass) && !overflowReported) {
      overflowReported = true;
      onError({ kind: 'held_rows_overflow' } satisfies HeldRowsOverflow);
    }
  };
  let ended = false;

  // The open group (#915). The rows are UNSTAMPED (a batch carries the nonce once) and sit in slot lists the page cannot reach (#859).
  let depth = 0;
  let collected = createSlotList<string>();
  let collectedUnits = 0;
  // Rows of a batch whose post threw, being sent one by one: `next` moves BEFORE each send, so a re-entrant post finishes the list first.
  let resend: SlotList<string> | undefined;
  let next = 0;
  // Built once. Joining rows to it is plain concatenation: nothing page-patchable is called, so neither the nonce nor a row is handed to
  // the page (#878), and no row is scanned or copied to have the nonce spliced in. A nonce that cannot be written leaves it unset: rows
  // then take the ordinary path, which reports that once and sends nothing unstamped.
  let batchHead: string | undefined;
  try {
    batchHead = `${nonce === undefined ? '{' : `{"n":${jsonStringify(nonce)},`}"b":${PROTOCOL_VERSION},"k":"batch",`;
  } catch {
    batchHead = undefined;
  }

  // Batches closed and not yet sent, oldest first. EVERYTHING waiting is in `resend`, `closed` or `collected` before the sink is called,
  // so whatever a send re-enters finds it there and queues behind it.
  let closed = createSlotList<SlotList<string>>();
  let closedSent = 0;

  /** End the collected batch: the next row starts another. */
  const closeGroup = (): void => {
    if (collected.length === 0) {
      return;
    }
    closed.push(collected);
    collected = createSlotList<string>();
    collectedUnits = 0;
  };

  const sendBatch = (rows: SlotList<string>): void => {
    // A row is only collected once the sink is pinned.
    const sink = pinned as (raw: string) => void;
    if (rows.length === 1) {
      sendNew(sink, rows.get(0));
      return;
    }
    // marked as network rows only when every one is: native may then treat the batch as it treats one such row
    let network = true;
    for (let i = 0; i < rows.length; i += 1) {
      network =
        network && (ReflectApply(StringPrototypeStartsWith, rows.get(i), [NETWORK_ROW]) as boolean);
    }
    let text = `${batchHead as string}${network ? NETWORK_MARK : ''}"e":[${rows.get(0)}`;
    for (let i = 1; i < rows.length; i += 1) {
      text += `,${rows.get(i)}`;
    }
    text += ']}';
    try {
      sink(text);
    } catch (error) {
      // One failed post must not cost every row in it: each is sent again on its own, and fails or succeeds as a row does today. A sink
      // that delivered the batch and then threw (not a native one: a page's wrapper) receives them twice.
      resend = rows;
      next = 0;
      onError(error);
    }
  };

  /** Send what is waiting, oldest first. A send may re-enter this: it takes up where the outer call is. */
  const drainGroups = (): void => {
    for (;;) {
      if (resend !== undefined) {
        const list = resend;
        if (next >= list.length) {
          resend = undefined;
        } else {
          const row = list.get(next);
          next += 1;
          sendNew(pinned as (raw: string) => void, row);
        }
      } else if (closedSent < closed.length) {
        const rows = closed.get(closedSent);
        closedSent += 1;
        sendBatch(rows);
      } else {
        break;
      }
    }
    if (closedSent > 0) {
      closed = createSlotList<SlotList<string>>(); // nothing left in it: release the rows
      closedSent = 0;
    }
  };

  const sendGroup = (): void => {
    closeGroup();
    drainGroups();
  };

  // Rows held before the sink exists are delivered when it appears even if the page never posts again. Bounded for the LIFE of this
  // bridge (a host that never attaches is valid, and must not keep a timer running as long as the page posts) and quiet: giving up is
  // not an error. After it, a held row still leaves with the next post once the sink exists.
  const retry = (mine: number): void => {
    if (mine !== generation) {
      return; // a chain replaced by a newer one (it was only delayed): one chain at a time
    }
    armed = false;
    if (ended) {
      return;
    }
    const sink = resolve();
    if (sink !== undefined) {
      flush(sink);
      return;
    }
    arm();
  };
  // `leftover`: rows a flush left behind WITH a sink present. They are outside the late-attach budget (a sink that appeared after the tries
  // were spent must still get them), with a budget of their own that only a clean flush refills, so a sink that keeps failing cannot spin.
  const arm = (leftover = false): void => {
    const room = leftover ? leftoverTries < RETRY_LIMIT : retries < RETRY_LIMIT;
    if (ring.size > 0 && room) {
      if (leftover) {
        leftoverTries += 1;
      } else {
        retries += 1;
      }
      armed = true; // before the call: a timer that fires synchronously re-arms from inside it
      armedAt = clock() ?? armedAt;
      generation += 1;
      const mine = generation;
      const handle = timer(() => retry(mine), RETRY_MS);
      if (handle === false || handle === undefined) {
        armed = false; // no timer is pending: the next post may try again
      }
    }
  };

  const postNow = (raw: string): void => {
    const sink = resolve();
    if (ended) {
      // A stopped session (a late or duplicate stop from a stale handle): nothing is held for it and the shared ring is not its to
      // flush; with a sink the message goes straight through, as before.
      if (sink !== undefined) {
        sendNew(sink, raw);
      }
      return;
    }
    if (sink === undefined || flushing) {
      // `flushing`: the sink (or an onError) re-entered post; the row waits its turn so sessions are never interleaved on the wire.
      const wasEmpty = ring.size === 0;
      hold(raw);
      if (wasEmpty) {
        notifyHeld();
      }
      // A timer that was set but never fires (a page that swallowed it) is replaced once it is long overdue.
      const now = clock();
      if (!armed || (now !== undefined && now - armedAt > RETRY_MS * 4)) {
        arm(sink !== undefined);
      }
      return;
    }
    // The bridge is attached: drain any backlog (oldest-first) before the new message.
    // A flush that stops this session from `onError` sends THIS row itself, ahead of the `bye` it queued: it was posted before the stop,
    // and neither held (a newer session's take would carry it over ITS transport) nor sent after the end marker.
    const inFlight = { raw: raw as string | undefined };
    flush(sink, inFlight);
    if (inFlight.raw === undefined) {
      return;
    }
    if (ring.size > 0) {
      // Rows pushed DURING the flush are older than this one: it queues behind them (the timer armed by the flush delivers both).
      hold(raw);
      return;
    }
    sendNew(sink, raw);
  };

  /** Send one message now; whatever a group has collected goes first. */
  const post = (raw: string): void => {
    closeGroup();
    if (!ended && (resend !== undefined || closedSent < closed.length)) {
      // Rows are waiting: this message takes its place behind them BEFORE they are sent, never inside a batch.
      const alone = createSlotList<string>();
      alone.push(raw);
      closed.push(alone);
      drainGroups();
      return;
    }
    postNow(raw);
  };

  const postEntry = (raw: string): void => {
    // Collected only when it would otherwise have gone straight to the sink: with no sink, a held-rows flush under way or rows still
    // waiting, the row takes the ordinary path, so the ring, its ages, its cap and the drain never see a batch.
    if (
      depth === 0 ||
      batchHead === undefined ||
      ended ||
      flushing ||
      resolve() === undefined ||
      ring.countUpTo(session.id) > 0 ||
      ring.othersUnderWay(session)
    ) {
      post(raw);
      return;
    }
    // The envelope, its `]}`, and a comma between rows.
    const alone = batchHead.length + NETWORK_MARK.length + '"e":['.length + raw.length + 2;
    if (alone > MAX_BATCH_UNITS) {
      post(raw);
      return;
    }
    if (
      collected.length === MAX_BATCH_ENTRIES ||
      (collected.length > 0 && alone + collectedUnits > MAX_BATCH_UNITS)
    ) {
      // This row is waiting before anything is sent, so what the send re-enters cannot overtake it.
      closeGroup();
      collected.push(raw);
      collectedUnits = raw.length + 1;
      drainGroups();
      return;
    }
    collected.push(raw);
    collectedUnits += raw.length + 1;
  };

  return {
    postEntry,
    group(run: () => void): void {
      depth += 1;
      try {
        run();
      } finally {
        depth -= 1;
        if (depth === 0) {
          sendGroup();
        }
      }
    },
    // A PURE read: this used to call `resolve`, so merely asking "is the bridge there?"
    // pinned the sink as a side effect. A getter that mutates is a trap for any future caller, and it made
    // the pin happen at an arbitrary read rather than at the first message.
    get available(): boolean {
      return pinned !== undefined || findSink() !== undefined;
    },
    post,
    end(): void {
      sendGroup(); // while this bridge (and its nonce) still owns them
      if (!ended) {
        ended = true;
        ring.endSession(session);
        const sink = resolve();
        if (sink !== undefined && !flushing) {
          flush(sink); // a bye (or hello) still held for a sink that has since appeared goes out now: no later post is promised
        }
      }
    },
  };
}
