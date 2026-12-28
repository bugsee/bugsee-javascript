import { type CaptureStore, createStreamingCaptureStore } from '@bugsee/core';
import type { FileType } from '@bugsee/protocol';
import { JSONParse, MathAbs, resolveTimeOrigin } from '@bugsee/util';
import { MAX_DATE_MS } from './frame-capture';
import type { EndableHostBridge } from './host-bridge';
import { ownOptions } from './own-options';
import { encode, entryMessage } from './protocol';

// The `CaptureStore` swap that makes the WebView SDK a pure streaming source.
// The capture aggregator calls `add(record)` for every serialized capture entry; instead of buffering into a
// local rolling ring (browser/node) we serialize it to an `entry` envelope and post it across the WebView
// boundary IMMEDIATELY — NATIVE is the ring buffer + the bundler. So there is no local export: `snapshot()`
// returns an empty, releasable view (the report path drains nothing locally), and `tick()`/`clear()` are no-ops
// (native owns the rolling window). `add` is fire-and-forget — `bridge.post` never throws, and the envelope is
// all primitives + the entry's already-serialized payload string, so serialization never throws the hot path.

export interface HostBridgeCaptureStoreOptions {
  /** The JS→native channel each entry is posted to (`postEntry`: a group of rows leaves as one message). */
  bridge: Pick<EndableHostBridge, 'postEntry'>;
  /** `performance.now()` source for the per-entry monotonic stamp. Default the ambient `performance`. */
  now?: () => number;
  /** `performance.timeOrigin` for native time-base mapping. Default the ambient `performance`. */
  timeOrigin?: number;
  /** Monotonic-sequence source (shared with the report path so seq is per-session global). Default internal. */
  seq?: () => number;
  /** Whether capture forwarding is paused (native pause/resume — backgrounded WebView). Default never. */
  paused?: () => boolean;
  /** Redaction provenance: did a JS-side filter run on an entry of this type? Stamped as `red`. Default no. */
  redactedFor?: (type: FileType) => boolean;
}

// The two rows of a sub-resource pair (#831) go out back to back with ONE `mono` reading: the `before` opens, the `complete` closes.
// Only `mechanism: "resource"` network rows are paired; every other entry reads its own `mono`.
const pairedMono = (type: FileType, serialized: string): 'open' | 'close' | undefined => {
  // A cheap text guard first (this runs for every network entry), then the row itself: a header or body that merely CONTAINS
  // the text must not pair a fetch.
  if (type !== 'network' || !serialized.includes('"mechanism":"resource"')) return undefined;
  let parsed: { data?: unknown };
  try {
    parsed = JSONParse(serialized) as typeof parsed;
  } /* v8 ignore next 3 -- defensive: `serialized` is the capture store's own JSON.stringify output, always parseable (and the parser is the pinned intrinsic) */ catch {
    return undefined;
  }
  // The stored record is `{timestamp, data}` (the row is its `data`); a bare row is read as itself.
  const row = (parsed?.data !== undefined ? parsed.data : parsed) as {
    mechanism?: unknown;
    type?: unknown;
  } | null;
  if (row === null || typeof row !== 'object' || row.mechanism !== 'resource') return undefined;
  return row.type === 'before' ? 'open' : row.type === 'complete' ? 'close' : undefined;
};

/** Build the streaming capture store that posts every entry across the WebView boundary. Delegates the
 *  store logic to core's transport-agnostic `createStreamingCaptureStore`; the WebView specifics are the
 *  bridge sink + the WebView wire codec (`encode(entryMessage(...))`). */
export function createHostBridgeCaptureStore(opts: HostBridgeCaptureStoreOptions): CaptureStore {
  // A null-prototype copy: this object holds the host bridge, and reading a member it lacks (`timeOrigin`, `now`) would walk into `Object.prototype`, whose getter
  // (planted by the page) would run with `this` = it, and with it `bridge.postEntry` (stamped with the capture nonce) (#859).
  const options = ownOptions(opts) as HostBridgeCaptureStoreOptions;
  const { bridge } = options;
  // The envelope's `o` is read ONCE, and native drops every row that has none: an engine without `performance.timeOrigin` (or with a zero or
  // non-number one) gets the wall clock minus `performance.now()`, and a value outside the JS date range is replaced the same way (as the
  // sub-frame sink does).
  const perf = (
    globalThis as unknown as { performance?: { now?: () => number; timeOrigin?: unknown } }
  ).performance;
  const resolved = options.timeOrigin ?? resolveTimeOrigin(perf);
  const timeOrigin =
    MathAbs(resolved) <= MAX_DATE_MS
      ? resolved
      : Date.now() - (options.now?.() ?? (typeof perf?.now === 'function' ? perf.now() : 0));
  return createStreamingCaptureStore({
    post: (raw) => bridge.postEntry(raw),
    // Provenance (`redacted`) is carried through by the core store per the injected redactedFor.
    encodeEntry: (e) => encode(entryMessage(e)),
    now: options.now,
    timeOrigin,
    seq: options.seq,
    paused: options.paused,
    redactedFor: options.redactedFor,
    pairedMono,
  });
}
