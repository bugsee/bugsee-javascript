import {
  defaultResourceTimingEnv,
  installNetworkCapture,
  type ResourceTimingEnv,
} from '@bugsee/capture';
import {
  type CaptureAggregator,
  type CaptureDataEntry,
  type CaptureProviderInit,
  createOptionsContainer,
  neverThrow,
} from '@bugsee/core';
import { BugseeOption } from '@bugsee/protocol';
import {
  guardedSink,
  JSONParse,
  JSONStringify,
  MathAbs,
  MathFloor,
  MathMax,
  MathMin,
  NumberIsFinite,
  resolveTimeOrigin,
} from '@bugsee/util';
import { mintFrameId } from './frame-id';
import { createFrameList, type FrameList, type ListRow } from './frame-list';
import { createFrameSink, type FrameSink, type FrameSinkTransport } from './frame-sink';
import { encode, frameMessage } from './protocol';

// NETWORK capture inside a sub-frame (#828), for the frame script. The SAME network providers as the top frame's (fetch, XHR, sendBeacon,
// WebSocket, SSE, WebTransport, the default sanitizer, the body policy), with no client, bridge, handshake or control: each captured row
// is encoded as a `frame` message and posted straight to native on the `BugseeFrame` sink, where native authenticates it by the platform's
// frame info. The frame is never given a nonce or a token.
//
// Off unless native passes a `capture` object to `BugseeWebViewFrame.launch`; nothing here ever touches masking.

/** What native bakes into the frame script's launch call (no secrets; plain JSON values). */
export interface FrameCaptureOptions {
  /** The sink native registered, declared and never probed. REQUIRED. */
  transport: FrameSinkTransport;
  captureNetwork?: boolean;
  captureWebSocket?: boolean;
  captureNetworkBodies?: boolean;
  /** Bytes of one captured body (default 20480; 0 to 1 MiB). */
  maxNetworkBodySize?: number;
  captureNetworkBodyWithoutType?: boolean;
  /** Redaction stays ON unless this is exactly `false`. */
  captureNetworkDefaultSanitizer?: boolean;
  /**
   * Sub-resource rows of THIS frame document (#831 R5), from its own Resource Timing. Native bakes the value it inherited from the top
   * launch; absent means OFF here (a frame cannot read the top frame's launch), and a non-boolean fails closed and is reported.
   */
  captureResourceTiming?: boolean;
  /**
   * Hold rows for up to this many milliseconds (1 to 250) and send them as one `frames` message (#915). Absent or 0: one `frame` message
   * per row. Pass it only when the native SDK reads `frames`: a receiver that does not drops the whole message.
   */
  frameBatchMs?: number;
}

/** The resolved, validated configuration of a frame's capture. */
export interface FrameCaptureConfig {
  readonly transport: FrameSinkTransport;
  readonly captureWebSocket: boolean;
  readonly captureBodies: boolean;
  readonly maxBodyBytes: number;
  readonly bodyWithoutType: boolean;
  readonly sanitize: boolean;
  readonly captureResourceTiming: boolean;
  /** The window of a `frames` list; absent: rows are not held. */
  readonly batchMs?: number;
}

/** The ceiling of one message (characters), derived from the body cap native passed: a body byte can take 6 JSON characters. */
export const frameRowCeiling = (maxBodyBytes: number): number =>
  MathMax(1_048_576, maxBodyBytes * 6 + 65_536);

const DEFAULT_MAX_BODY_BYTES = 20480;
const MAX_BODY_BYTES_LIMIT = 1_048_576;

/** Sustained rows per second and burst of NEW requests a frame admits (advisory: native enforces its own). */
export const FRAME_BUDGET = {
  rowsPerSecond: 100,
  burst: 200,
  maxBytes: 32 * 1_048_576,
  maxVerdicts: 4096,
} as const;

/**
 * Resource rows are the LOWEST priority class of the frame budget (#831 R5): a pair is admitted only while the shared request bucket still
 * holds `reserveTokens` and the byte budget still leaves `reserveBytesShare` of itself free, so console, error, masking and network rows
 * are never starved by a busy page's scripts and styles. Per frame document: the source's own burst of 100 resources (200 rows) and a
 * session cap of 1,000 rows (500 pairs); both live inside the frame's existing budget.
 */
export const FRAME_RESOURCE_BUDGET = {
  burstResources: 100,
  maxRows: 1000,
  reserveTokens: 100,
  reserveBytesShare: 0.5,
} as const;

const FRAME_RESOURCE_WINDOW_MS = 15 * 60 * 1000;

/** The JS date range, in ms (`Date` refuses anything beyond it). Native DROPS a frame row whose `o` is outside it and clamps `ts`. */
export const MAX_DATE_MS = 8.64e15;
const inDateRange = (value: number): boolean =>
  NumberIsFinite(value) && MathAbs(value) <= MAX_DATE_MS;

/** `value` when it is a usable date, else `fallback`. */
export const clampToDateRange = (value: number, fallback: number): number =>
  inDateRange(value) ? value : fallback;

/** `payload` (a serialized `{timestamp, data}` entry) with its body replaced by the over-cap marker, or `undefined` when it has no body. */
export function withoutBody(payload: string): string | undefined {
  try {
    const entry = JSONParse(payload) as {
      data?: { custom?: { body?: unknown; no_body_reason?: unknown } };
    };
    const custom = entry.data?.custom;
    if (custom === undefined || custom === null || typeof custom.body !== 'string') {
      return undefined;
    }
    custom.body = null;
    custom.no_body_reason = 'size_too_large';
    return JSONStringify(entry);
  } catch {
    return undefined;
  }
}

/** Mechanisms whose request is a long-lived connection: they begin with `before` and end with `close`. */
const STREAM_MECHANISMS: ReadonlySet<string> = new Set(['ws', 'sse', 'webtransport']);

/**
 * `payload` reduced to what a completion needs to close its request: every scalar field (url, status, ...) and the timings, with NO
 * headers, body or error text and the over-cap marker. The last resort for a row that is over the limit even without its body (response
 * headers of a request whose start row nearly filled the ceiling); `undefined` when the payload is not an entry.
 */
export function reducedRow(payload: string): string | undefined {
  try {
    const entry = JSONParse(payload) as { data?: { custom?: { timings?: unknown } } };
    const data = entry.data;
    if (data === undefined || data === null || typeof data !== 'object') {
      return undefined;
    }
    const timings = data.custom?.timings;
    data.custom = {
      ...(timings !== undefined ? { timings } : {}),
      body: null,
      no_body_reason: 'size_too_large',
    } as never;
    return JSONStringify(entry);
  } catch {
    return undefined;
  }
}

const readGuarded = <T>(read: () => T, onError?: (error: unknown) => void): T | undefined => {
  try {
    return read();
  } catch (error) {
    neverThrow(() => onError?.(error), undefined);
    return undefined;
  }
};

/**
 * Validate what native passed. `undefined` means capture stays OFF: nothing passed (silent), or something unusable (reported). A value
 * that is not a boolean turns that SOURCE off (fail closed), never redaction off; redaction is off only for an exact `false`.
 */
export function parseFrameCapture(
  raw: unknown,
  onError?: (error: unknown) => void,
): FrameCaptureConfig | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const report = (message: string): void => {
    neverThrow(() => onError?.(new Error(message)), undefined);
  };
  if (typeof raw !== 'object' || raw === null) {
    report('BugseeWebViewFrame.launch: `capture` must be an object; sub-frame capture stays off');
    return undefined;
  }
  const get = (key: string): unknown =>
    readGuarded(() => (raw as Record<string, unknown>)[key], onError);
  const transport = get('transport');
  if (transport !== 'webkit' && transport !== 'android') {
    report(
      'BugseeWebViewFrame.launch: `capture.transport` must be "webkit" or "android"; sub-frame capture stays off',
    );
    return undefined;
  }
  // A capture switch: undefined keeps the default, anything but a real boolean turns the source OFF and is reported.
  const flag = (key: string, fallback: boolean): boolean => {
    const value = get(key);
    if (value === undefined) {
      return fallback;
    }
    if (typeof value !== 'boolean') {
      report(`capture.${key} must be a boolean (got ${typeof value}); using false`);
      return false;
    }
    return value;
  };
  if (!flag('captureNetwork', true)) {
    return undefined;
  }
  const cap = get('maxNetworkBodySize');
  let maxBodyBytes = DEFAULT_MAX_BODY_BYTES;
  if (cap !== undefined) {
    if (typeof cap === 'number' && NumberIsFinite(cap) && cap >= 0 && cap <= MAX_BODY_BYTES_LIMIT) {
      maxBodyBytes = MathFloor(cap);
    } else {
      report(
        `capture.maxNetworkBodySize must be a number from 0 to ${MAX_BODY_BYTES_LIMIT}; using ${DEFAULT_MAX_BODY_BYTES}`,
      );
    }
  }
  const batch = get('frameBatchMs');
  let batchMs = 0;
  if (batch !== undefined && batch !== 0) {
    if (typeof batch === 'number' && batch >= 1 && batch <= 250) {
      batchMs = batch;
    } else {
      report('capture.frameBatchMs: 1 to 250');
    }
  }
  const sanitizer = get('captureNetworkDefaultSanitizer');
  return {
    transport,
    captureWebSocket: flag('captureWebSocket', true),
    captureBodies: flag('captureNetworkBodies', true),
    maxBodyBytes,
    // Only a real `true` enables it (the top frame's rule).
    bodyWithoutType: get('captureNetworkBodyWithoutType') === true,
    sanitize: sanitizer !== false,
    captureResourceTiming: flag('captureResourceTiming', false),
    batchMs: batchMs || undefined,
  };
}

/** How long an in-flight HTTP request may be silent before its verdict can be forgotten to make room (a request alive longer is stuck anyway). */
export const INFLIGHT_TTL_MS = 5 * 60 * 1000;

/** The same for a connection (WebSocket, SSE, WebTransport): far longer, since a quiet connection is normal, but not forever (an SSE that failed for good, or was dropped without `close()`, never emits a `close`). */
export const STREAM_TTL_MS = 60 * 60 * 1000;

/**
 * Request-atomic admission. The first row seen for a request decides it, and the verdict is remembered by id: an admitted request keeps
 * every later stage (complete, error, abort, amendments) even when the budget has since run out, and a refused one drops all of them, so a
 * request is never split across the frame's own drops and never looks stuck. Streamed `message` rows of an admitted connection are the
 * exception: they spend the budget one by one (dropping one leaves nothing half-finished).
 *
 * @param capacity test seam: the bound of each verdict table (default `FRAME_BUDGET.maxVerdicts`).
 * @param maxBytes test seam: the byte budget of each of the two budgets (default `FRAME_BUDGET.maxBytes`).
 */
export function createRowAdmission(
  now: () => number,
  capacity: number = FRAME_BUDGET.maxVerdicts,
  maxBytes: number = FRAME_BUDGET.maxBytes,
): {
  /** `stream`: the row belongs to a long-lived connection (ws/sse/webtransport), whose first row is `before`, not `open`. */
  admit(id: string, stage: string, size: number, stream?: boolean): boolean;
  /** An unadmitted request whose first row cannot be sent is refused whole, without spending the budget. */
  refuse(id: string): void;
  /** A resource PAIR (both rows, `size` characters in all), lowest priority: spends one request token and the bytes, never the reserve. */
  admitResource(size: number): boolean;
} {
  // Three bounded tables. A started request is NEVER stranded to make room: an admitted HTTP request is forgotten only once it has
  // finished (`complete`/`error`/`abort`: a second `complete` may amend it, and then is judged as a new row) or has been silent for
  // `INFLIGHT_TTL_MS`; a stream (a connection: WebSocket, SSE, WebTransport, classified by mechanism) is forgotten only at its `close`
  // (an `error` is not its end: a close follows it, and SSE reconnects after it). When a table is full of live entries a NEW start is
  // refused instead (capture fails closed; nothing already started is lost). Refusals live in their own table, so a flood of them evicts
  // nothing that matters.
  interface Live {
    done: boolean;
    at: number;
  }
  const admitted = new Map<string, Live>();
  const streams = new Map<string, Live>();
  const refused = new Map<string, true>();
  // Two independent budgets, so a chatty stream can never starve new requests (and the reverse): one for the first rows and amendments
  // of requests, one for the streamed `message` rows of connections.
  const makeBudget = (maxBytes: number) => {
    let tokens: number = FRAME_BUDGET.burst;
    let last = now();
    let bytes = 0;
    return {
      spend(size: number, reserveTokens = 0, reserveBytes = 0): boolean {
        const at = now();
        tokens = MathMin(
          FRAME_BUDGET.burst,
          tokens + ((at - last) / 1000) * FRAME_BUDGET.rowsPerSecond,
        );
        last = at;
        if (tokens < 1 + reserveTokens || bytes + size + reserveBytes > maxBytes) {
          return false;
        }
        tokens -= 1;
        bytes += size;
        return true;
      },
      count(size: number): void {
        bytes += size;
      },
    };
  };
  const requests = makeBudget(maxBytes);
  const messages = makeBudget(maxBytes);
  const refuseId = (id: string): void => {
    refused.set(id, true);
    if (refused.size > capacity) {
      refused.delete(refused.keys().next().value as string);
    }
  };
  /** Make room for one more live entry, or report that there is none (every entry is live). */
  const makeRoom = (table: Map<string, Live>, ttl: number): boolean => {
    if (table.size < capacity) {
      return true;
    }
    const at = now();
    for (const [id, entry] of table) {
      if (entry.done || at - entry.at > ttl) {
        table.delete(id);
        return true;
      }
    }
    return false;
  };
  return {
    admit(id, stage, size, stream = false) {
      const entry = streams.get(id) ?? admitted.get(id);
      const known = entry !== undefined ? true : refused.has(id) ? false : undefined;
      if (stage === 'message') {
        if (entry !== undefined) {
          entry.at = now();
        }
        return known !== false && messages.spend(size);
      }
      if (entry !== undefined) {
        requests.count(size);
        entry.at = now();
        if (stage === 'close') {
          streams.delete(id);
        } else if (stage === 'complete' || stage === 'error' || stage === 'abort') {
          entry.done = admitted.has(id);
        }
        return true;
      }
      if (known === false) {
        return false;
      }
      const isStream = stream || stage === 'open';
      // A first-seen `close` of a connection (a repeated `close()` of an SSE) ends something already forgotten: it holds no slot, so it
      // needs no room and records nothing; it only has to pass the budget.
      if (isStream && stage === 'close') {
        if (!requests.spend(size)) {
          refuseId(id);
          return false;
        }
        return true;
      }
      const table = isStream ? streams : admitted;
      if (!makeRoom(table, isStream ? STREAM_TTL_MS : INFLIGHT_TTL_MS)) {
        refuseId(id); // full of live entries: capture fails closed for the new start, nothing already started is lost
        return false;
      }
      if (!requests.spend(size)) {
        refuseId(id);
        return false;
      }
      // A first-seen row that already ENDS an HTTP request (a body amendment after its entry was forgotten) is recorded as finished, so
      // it is the first to make room again instead of looking in flight for the whole timeout.
      const ends = stage === 'complete' || stage === 'error' || stage === 'abort';
      table.set(id, { done: ends && !isStream, at: now() });
      return true;
    },
    refuse(id) {
      if (!streams.has(id) && !admitted.has(id)) {
        refuseId(id);
      }
    },
    admitResource(size) {
      return requests.spend(
        size,
        FRAME_RESOURCE_BUDGET.reserveTokens,
        maxBytes * FRAME_RESOURCE_BUDGET.reserveBytesShare,
      );
    },
  };
}

/** The injectable seams (tests only; the page-reachable frame launch never forwards them). */
export interface FrameCaptureSeams {
  global?: unknown;
  now?: () => number;
  timeOrigin?: number;
  frameId?: string;
  /** The bound of each admission verdict table (default `FRAME_BUDGET.maxVerdicts`). */
  tableCapacity?: number;
  /** The byte budget of requests and of streamed messages (default `FRAME_BUDGET.maxBytes`). */
  budgetBytes?: number;
  /** The Resource Timing surfaces (default: the real globals). */
  resourceTimingEnv?: ResourceTimingEnv;
}

/** A running frame capture. */
export interface FrameCapture {
  readonly frameId: string;
  /** Stops recording. Hooks are released by the core's rules (a page library wrapped over ours keeps ours as an inert pass-through). */
  stop(): void;
}

/** Start network capture in this frame: providers, row encoder, sink. Throws only on a programming error: callers wrap it. */
export function startFrameCapture(
  config: FrameCaptureConfig,
  onError?: (error: unknown) => void,
  seams: FrameCaptureSeams = {},
): FrameCapture {
  const sinkError = guardedSink(onError);
  const global = seams.global ?? globalThis;
  const perf = (global as { performance?: { now?: () => number; timeOrigin?: number } })
    .performance;
  const now =
    seams.now ?? ((): number => (typeof perf?.now === 'function' ? perf.now() : Date.now()));
  const resolvedOrigin = seams.timeOrigin ?? resolveTimeOrigin(perf);
  // Never emit what native drops (frames are unauthenticated, so native bounds them): an origin outside the JS date range is replaced by
  // the wall clock at launch.
  const timeOrigin = inDateRange(resolvedOrigin) ? resolvedOrigin : Date.now() - now();
  const frameId = seams.frameId ?? mintFrameId(global);
  const sink: FrameSink = createFrameSink({
    global,
    transport: config.transport,
    ...(sinkError !== undefined ? { onError: sinkError } : {}),
  });
  const ceiling = frameRowCeiling(config.maxBodyBytes);
  const admission = createRowAdmission(now, seams.tableCapacity, seams.budgetBytes);
  let seq = 0;
  let reportedOversize = false;
  const reportOversize = (): void => {
    if (!reportedOversize) {
      reportedOversize = true;
      sinkError?.(new Error('a sub-frame network row exceeded its size ceiling and was dropped'));
    }
  };
  let heldBefore: { id: string; payload: string; timestamp: number; raw: number } | undefined;

  const list: FrameList | undefined = config.batchMs
    ? createFrameList(global, config.batchMs, sink, frameId, timeOrigin, now, sinkError)
    : undefined;

  const addEntry = (entry: CaptureDataEntry): void => {
    /* v8 ignore next 3 -- the network provider emits only `network` entries; this guards the contract */
    if (entry.type !== 'network') {
      return;
    }
    const data = entry.data as
      | { id?: unknown; type?: unknown; mechanism?: unknown; status?: unknown }
      | null
      | undefined;
    const id = typeof data?.id === 'string' ? data.id : '';
    const stage = typeof data?.type === 'string' ? data.type : '';
    const rawMechanism = data?.mechanism;
    const mechanism = typeof rawMechanism === 'string' ? rawMechanism : '';
    const payload = entry.serialize();
    const timestamp = clampToDateRange(entry.timestamp, Date.now());
    const build = (
      body: string,
      at: number = timestamp,
      sequence: number = seq,
      mono: number = now(),
    ): ListRow => {
      const message = frameMessage({
        frameId,
        seq: sequence,
        timestamp: at,
        mono,
        timeOrigin,
        payload: body,
        redacted: config.sanitize,
      });
      return [message, encode(message)];
    };
    // Hand the admitted row (or resource pair) to the list, or post it as it is.
    const send = (first: ListRow, second?: ListRow): void => {
      if (list !== undefined) {
        list.add(
          stage === 'complete' || stage === 'error' || stage === 'abort' || stage === 'close',
          stage === 'error' || (data?.status as number) >= 400,
          first,
          second,
        );
        return;
      }
      sink.post(first[1]);
      if (second !== undefined) {
        sink.post(second[1]);
      }
    };
    if (mechanism === 'resource') {
      // A sub-resource PAIR (#831 R5): the provider emits the `before` and its `complete` back to back, so the `before` waits for its
      // `complete` and the two are admitted as a unit (lowest priority) and posted consecutively: nothing of this frame between them,
      // the same `mono` read once, `s` increasing in SEND order whatever the back-dated `timestamp`.
      if (stage === 'before') {
        heldBefore = { id, payload, timestamp, raw: entry.timestamp };
        return;
      }
      const before = heldBefore;
      heldBefore = undefined;
      /* v8 ignore next 3 -- contract guard: the provider emits a resource's `before` and `complete` back to back; only a re-entrant emit from a user network filter could break that, and then the pair is dropped whole */
      if (stage !== 'complete' || before === undefined || before.id !== id) {
        return;
      }
      // A row the frame would have to clamp (a broken `performance` origin put its time outside the JS date range) is not sent: the
      // pair would no longer satisfy `finish >= ts`.
      if (!inDateRange(entry.timestamp) || !inDateRange(before.raw)) {
        return;
      }
      // Lowest priority: a pair is never parked in the sink's small pre-attach ring, where it would push out network rows (and could be
      // split by an eviction); until native's object exists the pair is simply not sent.
      if (!sink.attached()) {
        return;
      }
      const mono = now();
      const first = build(before.payload, before.timestamp, seq, mono);
      const second = build(payload, timestamp, seq + 1, mono);
      if (first[1].length > ceiling || second[1].length > ceiling) {
        reportOversize();
        return;
      }
      if (!admission.admitResource(first[1].length + second[1].length)) {
        return;
      }
      seq += 2;
      send(first, second);
      return;
    }
    let row = build(payload);
    // The ceiling bounds the WHOLE message (native limits the message, not the payload). A row over it that carries a body is re-sent
    // WITHOUT the body, marked the way the top frame marks an over-cap body (`body: null`, `no_body_reason: 'size_too_large'`, see
    // `gateNetworkBody` in @bugsee/protocol sanitize.ts): dropping it would leave an admitted request looking stuck.
    if (row[1].length > ceiling) {
      const stripped = withoutBody(payload);
      if (stripped !== undefined) {
        row = build(stripped);
      }
    }
    // Still over (headers of a response whose request nearly filled the ceiling): a REDUCED completion, never a dropped one.
    if (row[1].length > ceiling) {
      const reduced = reducedRow(payload);
      if (reduced !== undefined) {
        row = build(reduced);
      }
    }
    if (row[1].length > ceiling) {
      admission.refuse(id); // an unadmitted request whose first row cannot be sent is refused whole, at no cost to the budget
      reportOversize();
      return;
    }
    if (!admission.admit(id, stage, row[1].length, STREAM_MECHANISMS.has(mechanism))) {
      return;
    }
    seq++;
    send(row);
  };
  // The network provider only ever calls `addEntry`; the rest of the aggregator contract and the operation dispatcher are
  // interface-completeness stubs it never reaches.
  /* v8 ignore start -- contract stubs the network provider never calls */
  const addEntries = (entries: readonly CaptureDataEntry[]): void => {
    for (const entry of entries) {
      neverThrow(() => addEntry(entry), sinkError);
    }
  };
  const noop = (): undefined => undefined;
  const observe = (): (() => undefined) => noop;
  /* v8 ignore stop */
  const aggregator: CaptureAggregator = {
    addEntry: (entry) => neverThrow(() => addEntry(entry), sinkError),
    addEntries,
    clear: noop,
  };
  const network = installNetworkCapture({
    carrier: global as object,
    captureBodies: config.captureBodies,
    maxBodyBytes: config.maxBodyBytes,
    ...(config.captureWebSocket ? {} : { captureWebSocket: false }),
    ...(config.captureResourceTiming
      ? {
          captureResourceTiming: true,
          // The frame has no `duration` option: the recording window is native's to apply, so the source's own is only a coarse bound.
          resourceTiming: {
            // The source stamps rows `timeOrigin + time` on the SAME origin the envelope carries (`o`), never its own reading of `performance`.
            env: { ...(seams.resourceTimingEnv ?? defaultResourceTimingEnv()), timeOrigin },
            urlKey: true,
            recordingWindowMs: FRAME_RESOURCE_WINDOW_MS,
            burst: FRAME_RESOURCE_BUDGET.burstResources,
            maxPerSession: FRAME_RESOURCE_BUDGET.maxRows,
            ...(sinkError !== undefined ? { onError: sinkError } : {}),
          },
        }
      : {}),
  });
  const options = createOptionsContainer({
    [BugseeOption.CaptureNetworkBodies]: config.captureBodies,
    [BugseeOption.CaptureNetworkBodySizeLimit]: config.maxBodyBytes,
    [BugseeOption.CaptureNetworkBodyWithoutType]: config.bodyWithoutType,
    [BugseeOption.CaptureNetworkDefaultSanitizer]: config.sanitize,
  });
  const init = {
    captureAggregator: aggregator,
    operations: { registerObserver: observe, onOperation: noop },
  } as CaptureProviderInit;
  network.provider.init(init);
  network.provider.start(options);
  const resourceTiming = network.resourceTiming;
  // Entries still waiting out the failed-load hold are written when the frame is hidden and when capture stops.
  const flushHeld = (): void => neverThrow(() => resourceTiming?.source.flushHeld(), sinkError);
  const listener = global as {
    addEventListener?: (type: string, handler: () => void) => void;
    removeEventListener?: (type: string, handler: () => void) => void;
  };
  if (resourceTiming !== undefined) {
    resourceTiming.provider.init(init);
    resourceTiming.provider.start(options);
    neverThrow(() => listener.addEventListener?.('pagehide', flushHeld), sinkError);
  }
  return {
    frameId,
    stop(): void {
      flushHeld();
      neverThrow(() => listener.removeEventListener?.('pagehide', flushHeld), sinkError);
      neverThrow(() => resourceTiming?.provider.stop(), sinkError);
      neverThrow(() => network.provider.stop(), sinkError);
      neverThrow(() => list?.stop(), sinkError); // last: what the providers wrote on the way out leaves with it
    },
  };
}
