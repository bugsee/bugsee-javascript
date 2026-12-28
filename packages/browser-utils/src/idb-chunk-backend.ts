import {
  type CaptureSnapshot,
  type CaptureStore,
  type ChunkBackend,
  type ChunkCaptureStoreOptions,
  createChunkCaptureStore,
  createSystemClock,
  type DiskPressure,
  type FrozenPart,
  type PartMeta,
  type PartRef,
  type StoredEntry,
} from '@bugsee/core';
import type { FileType } from '@bugsee/protocol';
import { JSONParse, JSONStringify, NumberIsInteger, utf8ByteLength } from '@bugsee/util';
import type { AsyncKeyedStore } from './idb';

// The durable IndexedDB ChunkBackend — the browser's persistent capture store, done durable-as-captured
// (replacing B5b's in-memory mirror that lost the open chunk on an unpredicted termination). It is the
// SAME chunk-group model as the file backend, over async keyed records instead of directories:
//   data entry  →  key `d/<gen13>/<chunk12>/<seq12>`  value {t,s,ty}  (one put PER captured entry)
//   chunk meta  →  key `m/<gen13>/<chunk12>`          value {n,s,e,b} (written on open, rewritten close)
// Writes are SYNC-ISSUE / ASYNC-COMPLETE: every openPart/appendEntry/closePart/removePart/removeGeneration
// enqueues onto a single in-order write queue and returns void, so CaptureStore.add/tick stay sync and the
// loss window on a crash is ≤1 entry (vs the whole open chunk). Reads are async: snapshot() PINS the
// frozen parts (so eviction can't delete them mid-read), then reads each part's data range bounded by the
// snapshot-time count; listParts/listGenerations read the durable meta records (no data scan) — the
// recovery index. Queue failures route to onError and never throw the capture path.

const CANCELLED = Symbol('cancelled');
const STALLED = Symbol('stalled');

/** A read that has not answered after `ms` rejects (the late answer is ignored). */
function withDeadline<T>(pending: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`bugsee: IndexedDB did not answer a read in ${ms} ms`)),
      ms,
    );
    pending.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const GEN_PAD = 13;
const CHUNK_PAD = 12;
const SEQ_PAD = 12;
const pad = (value: number, width: number): string => String(value).padStart(width, '0');

const metaKey = (gen: number, chunk: number): string =>
  `m/${pad(gen, GEN_PAD)}/${pad(chunk, CHUNK_PAD)}`;
const metaGenPrefix = (gen: number): string => `m/${pad(gen, GEN_PAD)}/`;
const dataPrefix = (gen: number, chunk: number): string =>
  `d/${pad(gen, GEN_PAD)}/${pad(chunk, CHUNK_PAD)}/`;
const dataGenPrefix = (gen: number): string => `d/${pad(gen, GEN_PAD)}/`;
const dataKey = (gen: number, chunk: number, seq: number): string =>
  `${dataPrefix(gen, chunk)}${pad(seq, SEQ_PAD)}`;
// The generation embedded in a meta key `m/<gen>/<chunk>` — parsed by separator (not a fixed width),
// so a generation wider than GEN_PAD (≥1e13 ms / an injected large id) is not truncated.
const genOfMetaKey = (key: string): number => Number(key.slice(2, key.indexOf('/', 2)));
// The chunk number embedded in a meta key `m/<gen>/<chunk>`. The KEY survives a corrupt VALUE, so this is
// how a chunk whose meta failed to parse keeps its identity.
const numberOfMetaKey = (key: string): number | undefined => {
  const n = Number(key.slice(key.indexOf('/', 2) + 1));
  return NumberIsInteger(n) ? n : undefined;
};

interface StoredMeta {
  readonly n: number;
  readonly s: number;
  readonly e: number | null;
  readonly b: number;
  readonly l?: string;
}
interface StoredData {
  readonly t: number;
  readonly s: string;
  readonly ty: FileType;
}

const enc = (value: StoredMeta): Uint8Array => new TextEncoder().encode(JSONStringify(value));

// A DATA record is framed, not enveloped in JSON. The old `{"t":…,"s":"<serialized>","ty":…}` envelope made
// `JSON.stringify` walk (and re-escape: every `"` and `\` doubled, +16-18 %) a string that is ALREADY JSON, and
// then needed a second UTF-8 scan for the byte count. Framing:
//   0x01 | u32 big-endian header length H | H bytes of JSON {"t":<ts>,"ty":<type>} | payload (UTF-8, verbatim)
// The first byte tells the formats apart: a legacy record is JSON and starts with `{` (0x7B), never 0x01. The
// payload length is `bytes.length - 5 - H`, so the single `TextEncoder` pass is also the byte count.
const FRAME_MARK = 0x01;
const FRAME_PREFIX = 5;
// `ignoreBOM`: a payload that begins with U+FEFF must keep it (the default decoder strips it).
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

interface Framed {
  readonly bytes: Uint8Array;
  /** UTF-8 length of the payload alone (what the capture store's byte cap counts). */
  readonly payloadBytes: number;
}
// A lone surrogate cannot survive UTF-8 (the encoder writes U+FFFD). Default JSON serialization never produces one
// (`JSON.stringify` escapes it), but a custom serializer may; such a record takes the lossless legacy JSON envelope.
// `isWellFormed` is native and fast (Node 20+, 2023 browsers); the regex is the older-engine fallback.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const isWellFormed = (value: string): boolean => {
  const native = (value as unknown as { isWellFormed?: () => boolean }).isWellFormed;
  return typeof native === 'function' ? native.call(value) : !LONE_SURROGATE.test(value);
};

const frameData = (data: StoredData): Framed => {
  if (!isWellFormed(data.s)) {
    return {
      bytes: new TextEncoder().encode(JSONStringify(data)),
      payloadBytes: utf8ByteLength(data.s),
    };
  }
  const encoder = new TextEncoder();
  const header = encoder.encode(JSONStringify({ t: data.t, ty: data.ty }));
  const payload = encoder.encode(data.s);
  const bytes = new Uint8Array(FRAME_PREFIX + header.length + payload.length);
  bytes[0] = FRAME_MARK;
  new DataView(bytes.buffer).setUint32(1, header.length);
  bytes.set(header, FRAME_PREFIX);
  bytes.set(payload, FRAME_PREFIX + header.length);
  return { bytes, payloadBytes: payload.length };
};
/**
 * A framed record, or the legacy JSON envelope. Throws on a torn one (the caller treats that as unreadable): a cut
 * inside the prefix is a RangeError, a cut inside the header leaves invalid JSON; the payload is the tail, so a cut
 * there is a shorter payload (the record's own JSON is then invalid, which the replay reader already tolerates).
 */
const readData = (bytes: Uint8Array | undefined): StoredData => {
  if (bytes !== undefined && bytes[0] === FRAME_MARK) {
    const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
      1,
    );
    const payloadAt = FRAME_PREFIX + headerLength;
    const header = JSONParse(decoder.decode(bytes.subarray(FRAME_PREFIX, payloadAt))) as {
      t: number;
      ty: FileType;
    };
    return { t: header.t, ty: header.ty, s: decoder.decode(bytes.subarray(payloadAt)) };
  }
  return JSONParse(decoder.decode(bytes)) as StoredData;
};
/**
 * Decode one stored record, or `undefined` if it is unreadable.
 *
 * A bare `JSON.parse` here made ONE corrupt value reject `listParts()` / `drainAll()` for the whole
 * generation, taking every intact record with it — and permanently: capture-recovery catches per
 * generation and does NOT remove the marker, so the generation stays pending, the sweep keeps it, and the
 * next launch fails identically, forever, with the poisoned data never freed.
 *
 * Core designed against exactly this and the IDB port dropped the guard. `capture-drain.ts:24-30`: "Skip
 * it; NEVER let one bad record poison the whole generation's recovery". `file-chunk-backend.ts:66-69`
 * falls back to a derived meta; `:128`/`:133` skip a torn line. This restores the same contract.
 *
 * Triggers are not exotic: a `getAll`/`getAllKeys` length mismatch (the `as Uint8Array` cast hides the
 * hole, and `TextDecoder().decode(undefined)` yields `''`, which `JSON.parse` rejects), storage-layer
 * corruption, and envelope-schema drift on the dead-sibling path — which by construction reads data a
 * DIFFERENT build wrote.
 */
const dec = <T>(bytes: Uint8Array | undefined): T | undefined => {
  try {
    return JSONParse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return undefined;
  }
};

/** Decode one data record, or `undefined` if it is unreadable (same torn-record tolerance as {@link dec}). */
const decData = (bytes: Uint8Array | undefined): StoredData | undefined => {
  try {
    return readData(bytes);
  } catch {
    return undefined;
  }
};

const groupByType = (records: readonly StoredEntry[]): Map<FileType, StoredEntry[]> => {
  const grouped = new Map<FileType, StoredEntry[]>();
  for (const record of records) {
    const list = grouped.get(record.type);
    if (list === undefined) {
      grouped.set(record.type, [record]);
    } else {
      list.push(record);
    }
  }
  return grouped;
};

export interface IdbChunkBackendOptions {
  /** This launch's generation id (groups its chunks). */
  generation: number;
  /** On construction, delete OTHER generations' leftover chunks (prior launches). Default true. */
  cleanOtherGenerations?: boolean;
  /** Failure sink for the async write queue. Default no-op. */
  onError?: (error: unknown) => void;
  /**
   * Max writes allowed to wait for a stalled store before the OLDEST are given up. Default 2048.
   *
   * A stalled IndexedDB used to accept everything: one write in flight, the rest retained live in the
   * pending chain (measured: 20,000 entries × 10 KB → ~200 MB, with `add()` still returning success). This
   * is the depth at which the SDK stops growing and starts choosing.
   */
  maxPendingWrites?: number;
  /**
   * Max BYTES of payload allowed to wait for a stalled store before the oldest are given up. Default 8 MiB.
   *
   * The depth cap alone bounds the count, not the memory: 2048 pending writes of a large network body is
   * still hundreds of MB. This is the bound that actually answers the measured "~200 MB retained".
   */
  maxPendingBytes?: number;
  /**
   * Max BYTES of OVERSIZED writes (each one alone larger than `maxPendingBytes`) allowed to wait. Default 4 x
   * `maxPendingBytes`. A SOFT bound: the newest oversized write is always queued, even when it alone exceeds this
   * (it only displaces older oversized writes), so a single huge record is stored rather than discarded.
   *
   * An oversized record is a replay full snapshot or a big mutation batch: the one thing crash recovery cannot do
   * without. It therefore neither evicts the ordinary writes queued ahead of it (it cannot fit anyway) nor is evicted
   * by the ordinary writes that follow; it is counted against this separate bound instead, and only a NEWER oversized
   * write (or the depth cap) can push the oldest one out. Every shed write is reported through `onError`.
   */
  maxOversizedPendingBytes?: number;
  /**
   * Consecutive write failures after which the backend stops ATTEMPTING. Default 16.
   *
   * A store rejecting every put otherwise costs one transaction, one rejected promise and one `onError`
   * per captured entry — measured at 5001 for 5001 entries. It re-probes periodically, so a transient
   * quota blip does not become permanent silent loss.
   */
  failureThreshold?: number;
  /**
   * A snapshot gives up waiting for the write queue after this many ms WITHOUT PROGRESS (no queued write settled).
   * Default 5000. Progress-based on purpose: a slow but healthy store (a low-end device, a busy main thread) may need
   * longer than any fixed budget to drain 8 MB of queued writes and must not be mistaken for a dead one, while a store
   * that never answers (Chromium on a full disk: `open()` neither succeeds nor fails) is caught within this window.
   */
  stallMs?: number;
  /** Deadline for ONE `readPrefix` of a snapshot, in ms. Default 10000. */
  readTimeoutMs?: number;
  /**
   * Called for EVERY failed write (`onError` hears only the first of an episode, by design). The disk-pressure pin
   * needs each one: a store that keeps refusing writes must stay pinned even though it stopped being reported.
   */
  onWriteFailure?: (error: unknown) => void;
  /** Called on the first successful write after one or more failures (the pressure probe's success releases the pin). */
  onWriteRecovered?: () => void;
}

// How often a tripped circuit lets one write through to see whether the store recovered.
const PROBE_INTERVAL = 64;

export function createIdbChunkBackend(
  store: AsyncKeyedStore,
  options: IdbChunkBackendOptions,
): ChunkBackend {
  const generation = options.generation;
  const onError = options.onError ?? ((): void => {});

  // The in-order async write queue. An explicit array rather than a promise chain, because a
  // chain can only be APPENDED to: with `queue = queue.then(op)` there is no way to count what is waiting,
  // and no way to give up the oldest work when the store stops draining. Both are required here.
  //
  // Behaviour under stall: bounded at `maxPendingWrites` and `maxPendingBytes`, dropping the OLDEST — the same
  // direction the capture ring evicts, because the moments before a crash are the ones worth keeping. The one
  // exception is the base queued ahead of an oversized write, kept (up to 2 x `maxPendingBytes`) while it waits.
  // Behaviour under failure: after `failureThreshold` consecutive rejections the circuit opens and writes
  // stop being attempted, with one report rather than one per entry; every PROBE_INTERVAL-th write is let
  // through so a recovered store closes it again.
  const maxPending = options.maxPendingWrites ?? 2048;
  const maxPendingBytes = options.maxPendingBytes ?? 8 * 1024 * 1024;
  const maxOversizedPendingBytes = options.maxOversizedPendingBytes ?? maxPendingBytes * 4;
  const failureThreshold = options.failureThreshold ?? 16;
  interface PendingWrite {
    run: () => Promise<unknown>;
    bytes: number;
    /** Larger than `maxPendingBytes` alone: counted in `oversizedBytes`; shed by a newer oversized write or, last, the depth cap. */
    oversized: boolean;
    write: boolean;
    /** Called when this write LANDED (it is then no longer an in-memory-only record). */
    onLanded?: () => void;
  }
  const pending: PendingWrite[] = [];
  let pendingBytes = 0; // ordinary writes only
  let oversizedBytes = 0;
  let draining = false;
  let idle: Promise<void> = Promise.resolve();
  let resolveIdle: (() => void) | undefined;
  let consecutiveFailures = 0;
  // Set by any failure, cleared by the first successful WRITE (a delete succeeding proves nothing, see below).
  let unhealthy = false;
  let sinceProbe = 0;
  let dropped = 0;

  // `onError` is the HOST's sink and can itself throw. If that escaped the drain loop, `draining` would
  // stay true and `resolveIdle` would never run — every later flush() would hang forever.
  const safeOnError = (error: unknown): void => {
    try {
      onError(error);
    } catch {
      // nothing left to report it to
    }
  };

  /** A health hook is the host's code: it must never break the drain loop (a stuck `draining` hangs every flush). */
  const safeCall = <A extends unknown[]>(
    hook: ((...args: A) => void) | undefined,
    ...args: A
  ): void => {
    try {
      hook?.(...args);
    } catch {
      // nothing left to report it to
    }
  };

  /** Report a batch of dropped/failed writes ONCE, not once per entry. */
  const reportDrops = (): void => {
    if (dropped > 0) {
      const count = dropped;
      dropped = 0;
      safeOnError(
        new Error(`bugsee: dropped ${count} capture write(s) — IndexedDB is not keeping up`),
      );
    }
  };

  const drain = async (): Promise<void> => {
    if (draining) {
      return;
    }
    draining = true;
    // The first op of every drain cycle is a probe. The circuit is checked HERE rather than at enqueue
    // time because that is where failures are observed: `enqueue` is synchronous and `drain` is not, so a
    // burst of captures in one turn is fully enqueued before a single write has had the chance to fail.
    let probe = true;
    while (pending.length > 0) {
      const item = pending.shift() as PendingWrite;
      uncount(item);
      if (consecutiveFailures >= failureThreshold && !probe) {
        sinceProbe += 1;
        if (sinceProbe < PROBE_INTERVAL) {
          dropped += 1;
          continue; // circuit open — do not attempt
        }
        sinceProbe = 0;
      }
      probe = false;
      try {
        await item.run();
        lastProgressAt = Date.now();
        item.onLanded?.();
        // Only a WRITE proves the store accepts data again: deleting works under a full quota (it is how space
        // comes back), so a successful delete must not release a write-failure pin.
        if (unhealthy && item.write) {
          unhealthy = false;
          safeCall(options.onWriteRecovered);
        }
        consecutiveFailures = 0; // the store is working again; close the circuit
      } catch (error) {
        lastProgressAt = Date.now(); // a failure is an answer: the store is talking
        consecutiveFailures += 1;
        unhealthy = true;
        // Only a failed WRITE says anything about the medium accepting data: a failed delete or read must not
        // make the disk-pressure pin out of a connection hiccup.
        if (item.write) {
          safeCall(options.onWriteFailure, error);
        }
        // The FIRST failure of an episode is reported in full — that is the diagnosis. Everything after it
        // is counted and summarised, so a failing store cannot spam the host's sink (and cannot close the
        // capture→console→capture livelock a `console.error` sink would otherwise sustain).
        if (consecutiveFailures === 1) {
          safeOnError(error);
        } else {
          dropped += 1;
        }
      }
    }
    draining = false;
    reportDrops();
    resolveIdle?.();
    resolveIdle = undefined;
  };

  const uncount = (item: PendingWrite): void => {
    if (item.oversized) {
      oversizedBytes -= item.bytes;
    } else {
      pendingBytes -= item.bytes;
    }
  };

  /** Give up the OLDEST waiting write at or after `from` that `eligible` accepts; false when there is none. */
  const shedOldest = (eligible: (item: PendingWrite) => boolean, from = 0): boolean => {
    for (let index = from; index < pending.length; index += 1) {
      if (eligible(pending[index] as PendingWrite)) {
        uncount(pending.splice(index, 1)[0] as PendingWrite);
        dropped += 1;
        return true;
      }
    }
    return false;
  };

  // Byte pressure sheds DATA writes only: a 0-byte op (a chunk delete, a meta rewrite) frees nothing, and dropping a
  // delete while the put it retires stays queued would resurrect the retired part when the store resumes.
  const isSheddableData = (w: PendingWrite): boolean => !w.oversized && w.bytes > 0;
  /**
   * Where ordinary shedding may start: AFTER the oldest queued oversized write. What was queued ahead of it (the
   * full snapshot a mutation batch depends on) is kept with it, up to the hard bound of 2 x `maxPendingBytes`
   * (see `enqueue`: past it the oldest ordinary data goes after all, so that protection cannot ratchet upward when
   * a newer oversized write displaces the one the region was kept for).
   */
  const ordinaryShedFrom = (): number => pending.findIndex((w) => w.oversized) + 1;

  const enqueue = (
    run: () => Promise<unknown>,
    bytes = 0,
    write = false,
    onLanded?: () => void,
  ): void => {
    const oversized = bytes > maxPendingBytes;
    // Give up the OLDEST waiting write, matching the ring's eviction direction: the moments before a crash are the
    // ones worth keeping. An oversized write can never fit, so evicting for it would only empty the queue (the
    // snapshot it depends on included) and still leave it over the bound: it is accounted separately instead.
    if (oversized) {
      while (oversizedBytes + bytes > maxOversizedPendingBytes && shedOldest((w) => w.oversized)) {
        // shed until it fits, or until nothing older of its own kind is left
      }
    } else {
      // Soft bound: shed the writes newer than the oldest queued oversized one (those ahead of it are its base).
      while (
        pendingBytes + bytes > maxPendingBytes &&
        shedOldest(isSheddableData, ordinaryShedFrom())
      ) {
        // shed until it fits
      }
      // Hard bound: the kept base is itself bounded, whatever happened to the oversized write it was kept for.
      while (pendingBytes + bytes > 2 * maxPendingBytes && shedOldest(isSheddableData)) {
        // shed until it fits
      }
    }
    // The depth cap sheds ordinary data newer than the oldest oversized write first (its base stays), then simply the
    // oldest write of any kind: past the depth cap the count, not the content, is the problem.
    while (
      pending.length >= maxPending &&
      (shedOldest(isSheddableData, ordinaryShedFrom()) || shedOldest(() => true))
    ) {
      // shed until under the depth cap
    }
    pending.push({
      run,
      bytes,
      oversized,
      write,
      ...(onLanded !== undefined ? { onLanded } : {}),
    });
    if (oversized) {
      oversizedBytes += bytes;
    } else {
      pendingBytes += bytes;
    }
    if (resolveIdle === undefined) {
      lastProgressAt = Date.now(); // the queue just became busy
      idle = new Promise<void>((resolve) => {
        resolveIdle = resolve;
      });
    }
    void drain();
  };

  /** Resolves when the queue has drained (never rejects — each op already routes its own failure). */
  const settled = (): Promise<void> => idle;
  // When the queue last made PROGRESS (started, or an operation settled either way): what a waiting snapshot watches.
  let lastProgressAt = Date.now();
  const stallMs = options.stallMs ?? 5000;
  const readTimeoutMs = options.readTimeoutMs ?? 10_000;

  const chunkKey = (ref: PartRef): string => `${ref.generation}/${ref.number}`;
  // The records the backend holds ONLY in memory: queued for the medium and not landed yet, or refused by it (a full
  // quota), skipped by the open circuit, shed by the queue bound. Kept by sequence so a LIVE snapshot serves them in
  // their place even when the medium cannot be read (a hung or closed connection): the capture store counted them as
  // stored, and without this the largest record (a replay FullSnapshot) was the first one a full quota lost. A record
  // leaves the map when its write lands, and with its part; what a crash recovers is, by definition, only what landed.
  const unlanded = new Map<string, Map<number, StoredEntry>>();
  const openStarts = new Map<string, number>(); // chunkKey → start, for the closePart meta rewrite
  const openLanes = new Map<string, string>(); // chunkKey → visual lane, for the closePart meta rewrite
  const seqByChunk = new Map<string, number>(); // chunkKey → next data sequence number

  // Snapshot pinning: a part pinned by ≥1 live snapshot is not physically deleted until released.
  const pins = new Map<string, number>(); // chunkKey → active snapshot refcount
  const deferredDelete = new Set<string>(); // chunkKey → delete once unpinned

  const deleteChunk = (gen: number, number: number): void => {
    enqueue(() => store.deletePrefix(dataPrefix(gen, number)));
    enqueue(() => store.deletePrefix(metaKey(gen, number))); // padded → an exact single key
  };

  const writeMeta = (
    gen: number,
    number: number,
    start: number,
    end: number | null,
    byteSize: number,
    lane?: string,
  ): void => {
    // NOT a health signal (`write` false): a ~60-byte meta put succeeds on a medium that still refuses real records
    // (a per-origin quota, a data-full filesystem with free metadata), so counting it released the disk-pressure pin
    // on every tick. Only a successful DATA put (a record, or the pressure probe's record) says writes work again.
    enqueue(() =>
      store.put(
        metaKey(gen, number),
        enc({
          n: number,
          s: start,
          e: end,
          b: byteSize,
          ...(lane !== undefined ? { l: lane } : {}),
        }),
      ),
    );
  };

  // A fresh launch discards prior generations' leftovers (recovery — preserving them — is a later slice).
  if (options.cleanOtherGenerations !== false) {
    enqueue(async () => {
      const metas = await store.readPrefix('m/');
      const gens = new Set<number>();
      for (const [key] of metas) {
        const gen = genOfMetaKey(key);
        if (NumberIsInteger(gen) && gen !== generation) {
          gens.add(gen);
        }
      }
      for (const gen of gens) {
        await store.deletePrefix(dataGenPrefix(gen));
        await store.deletePrefix(metaGenPrefix(gen));
      }
    });
  }

  // Read a generation's durable part metadata. The PartMeta is tagged with the QUERIED gen (this is the
  // recovery seam — it reads any generation, not only this backend's own).
  const readMetas = (gen: number): Promise<PartMeta[]> =>
    settled()
      .then(() => store.readPrefix(metaGenPrefix(gen)))
      .then((entries) =>
        entries
          .map(([key, bytes], index) => {
            const m = dec<StoredMeta>(bytes);
            if (m === undefined) {
              // The chunk is KEPT with a derived default, not dropped — it still has data, and dropping
              // its meta would orphan those records where nothing reads or frees them. Same choice core
              // makes at file-chunk-backend.ts:66-69. The number comes from the key, which is intact.
              return {
                generation: gen,
                number: numberOfMetaKey(key) ?? index,
                start: 0,
                end: undefined,
                byteSize: 0,
              };
            }
            return {
              generation: gen,
              number: m.n,
              start: m.s,
              end: m.e ?? undefined,
              byteSize: m.b,
              ...(typeof m.l === 'string' ? { lane: m.l } : {}),
            };
          })
          .sort((a, b) => a.number - b.number),
      );

  return {
    generation,

    openPart(ref: PartRef, start: number, lane?: string): void {
      openStarts.set(chunkKey(ref), start);
      if (lane !== undefined) {
        openLanes.set(chunkKey(ref), lane);
      }
      seqByChunk.set(chunkKey(ref), 0);
      writeMeta(ref.generation, ref.number, start, null, 0, lane);
    },

    appendEntry(ref: PartRef, record: StoredEntry): number {
      const key = chunkKey(ref);
      const seq = seqByChunk.get(key) ?? 0;
      seqByChunk.set(key, seq + 1);
      // Created now (not at the first failure) so a snapshot taken before any write has failed already holds the list
      // that a later failure will fill.
      const held = unlanded.get(key) ?? new Map<number, StoredEntry>();
      unlanded.set(key, held);
      held.set(seq, record);
      const { bytes, payloadBytes } = frameData({
        t: record.timestamp,
        s: record.serialized,
        ty: record.type,
      });
      // The payload is encoded here rather than inside the closure, so its size is known to the queue's
      // byte bound — a closure that encodes lazily hides exactly the memory this is meant to cap.
      enqueue(
        () => store.put(dataKey(ref.generation, ref.number, seq), bytes),
        bytes.length,
        true,
        () => {
          held.delete(seq);
        },
      );
      return payloadBytes;
    },

    closePart(ref: PartRef, end: number, byteSize: number): void {
      const key = chunkKey(ref);
      const start = openStarts.get(key) ?? 0;
      openStarts.delete(key);
      const lane = openLanes.get(key);
      openLanes.delete(key);
      writeMeta(ref.generation, ref.number, start, end, byteSize, lane);
    },

    removePart(ref: PartRef): void {
      const key = chunkKey(ref);
      openStarts.delete(key);
      openLanes.delete(key);
      seqByChunk.delete(key);
      unlanded.delete(key); // a snapshot already holding the map keeps its own reference
      if ((pins.get(key) ?? 0) > 0) {
        deferredDelete.add(key); // a live snapshot still needs the data
      } else {
        deleteChunk(ref.generation, ref.number);
      }
    },

    removeGeneration(gen: number): void {
      for (const key of [...unlanded.keys()]) {
        if (key.startsWith(`${gen}/`)) {
          unlanded.delete(key);
        }
      }
      enqueue(() => store.deletePrefix(dataGenPrefix(gen)));
      enqueue(() => store.deletePrefix(metaGenPrefix(gen)));
    },

    snapshot(parts: readonly FrozenPart[]): CaptureSnapshot {
      const frozen = [...parts];
      // The in-memory maps are captured NOW (`seq < count` is the freeze), so a part evicted, or a write that lands, while
      // this snapshot is still being read does not take its records away.
      // COPIED (the maps hold only what is not on the medium yet, so the copy is small): a queued write that lands after the
      // freeze but before a failing read leaves the live map, and the in-memory fallback must still have it.
      const heldAtFreeze = frozen.map(({ ref }) => {
        const held = unlanded.get(chunkKey(ref));
        return held === undefined ? undefined : new Map(held);
      });
      const frozenQueue = settled(); // every write up to now must land before the read
      for (const { ref } of frozen) {
        const key = chunkKey(ref);
        pins.set(key, (pins.get(key) ?? 0) + 1);
      }
      // `release()` resolves this: a read abandoned by its caller (a timeout on a hung store) stops waiting and lets go
      // of everything it captured, instead of pinning it until a store that may never answer does.
      let cancel!: () => void; // assigned synchronously by the promise executor below
      const cancelled = new Promise<typeof CANCELLED>((resolve) => {
        cancel = () => resolve(CANCELLED);
      });
      const until = <T>(pending: Promise<T>): Promise<T | typeof CANCELLED> =>
        Promise.race([pending, cancelled]);

      /** Resolves when the queue drained, or `STALLED` once it has made no progress for `stallMs` (checked every 250 ms). */
      const waitForQueue = (queue: Promise<void>): Promise<void | typeof STALLED> =>
        new Promise((resolve) => {
          const watch = setInterval(() => {
            if (Date.now() - lastProgressAt >= stallMs) {
              clearInterval(watch);
              resolve(STALLED);
            }
          }, 250);
          void queue.then(() => {
            clearInterval(watch);
            resolve();
          });
          void cancelled.then(() => clearInterval(watch)); // an abandoned wait stops its timer too
        });

      /** The records held only in memory for one frozen part (`seq < count`), in sequence. */
      const heldFor = (index: number, count: number): Array<{ seq: number; record: StoredEntry }> =>
        [...(heldAtFreeze[index] ?? new Map<number, StoredEntry>())]
          .filter(([seq]) => seq < count)
          .map(([seq, record]) => ({ seq, record }))
          .sort((a, b) => a.seq - b.seq);

      // One part at a time: only the part being served is ever decoded and held, so a consumer that streams the
      // records (the export) pays for one part, not for the window. A failed read throws when its part is reached,
      // after the earlier parts were already served.
      const readParts = async function* (): AsyncGenerator<StoredEntry> {
        const waited = await until(waitForQueue(frozenQueue));
        if (waited === CANCELLED) {
          return;
        }
        if (waited === STALLED) {
          throw new Error(
            `bugsee: IndexedDB made no progress for ${stallMs} ms; the queued writes are served from memory`,
          );
        }
        for (let index = 0; index < frozen.length; index += 1) {
          const { ref, count, lane } = frozen[index] as (typeof frozen)[number];
          if (released) {
            return; // the consumer let go between parts: read nothing more
          }
          const records = await until(
            withDeadline(store.readPrefix(dataPrefix(ref.generation, ref.number)), readTimeoutMs),
          );
          if (records === CANCELLED) {
            return;
          }
          // By SEQUENCE, not by position: a refused write leaves a hole in the sequence, and the freeze is `seq < count`.
          const landed: Array<{ seq: number; record: StoredEntry }> = [];
          for (const [recordKey, bytes] of records) {
            const seq = Number(recordKey.slice(recordKey.lastIndexOf('/') + 1));
            if (!(seq < count)) {
              continue;
            }
            const d = decData(bytes);
            if (d === undefined) {
              continue; // one torn envelope loses ONE record, never the generation
            }
            landed.push({
              seq,
              record: {
                type: d.ty,
                timestamp: d.t,
                serialized: d.s,
                ...(lane !== undefined ? { lane } : {}),
              },
            });
          }
          // An entry can be BOTH landed (the read saw it) and in the frozen copy: by sequence it is one record.
          const landedSeqs = new Set(landed.map(({ seq }) => seq));
          const kept = heldFor(index, count).filter(({ seq }) => !landedSeqs.has(seq));
          const merged =
            kept.length === 0 ? landed : [...landed, ...kept].sort((a, b) => a.seq - b.seq);
          for (const { record } of merged) {
            yield record;
          }
        }
      };

      // Drops this snapshot's PINS: an evicted part may then be deleted at once. Idempotent, and shared by `release()`.
      let unpinned = false;
      const unpin = (): void => {
        if (unpinned) {
          return;
        }
        unpinned = true;
        for (const { ref } of frozen) {
          const key = chunkKey(ref);
          // The part was pinned at snapshot() time, so pins.get is defined here.
          const remaining = (pins.get(key) as number) - 1;
          if (remaining <= 0) {
            pins.delete(key);
            if (deferredDelete.has(key)) {
              deferredDelete.delete(key);
              deleteChunk(ref.generation, ref.number);
            }
          } else {
            pins.set(key, remaining);
          }
        }
      };

      let released = false;
      const release = (): void => {
        if (released) {
          return;
        }
        released = true;
        cancel();
        // Let go NOW (not when the abandoned read finally unwinds, which on a hung store may be never): the in-memory
        // maps of the frozen parts are retained by whoever holds this snapshot.
        heldAtFreeze.fill(undefined);
        unpin();
      };

      return {
        stream: (): AsyncIterableIterator<StoredEntry> => readParts(),
        async drainAll(): Promise<Map<FileType, StoredEntry[]>> {
          const all: StoredEntry[] = [];
          for await (const record of readParts()) {
            all.push(record);
          }
          return groupByType(all);
        },
        release,
        // The read goes on (its result is discarded) but must not delay evictions: pins dropped, nothing else.
        unpin,
        // What the medium is not needed for: records still queued for it or refused by it (see `unlanded`).
        inMemory(): Map<FileType, StoredEntry[]> {
          const out: StoredEntry[] = [];
          for (let index = 0; index < frozen.length; index += 1) {
            const { count } = frozen[index] as (typeof frozen)[number];
            for (const { record } of heldFor(index, count)) {
              out.push(record);
            }
          }
          return groupByType(out);
        },
      };
    },

    listParts(gen: number): Promise<PartMeta[]> {
      return readMetas(gen);
    },

    // The commit seam the page-hide hook awaits. Chaining on `queue` is the whole
    // implementation: every write is already a link in it, so waiting for the tail waits for all of them.
    // It resolves rather than rejects — each link already routes its own failure to `onError`, and a page
    // that is going away can do nothing with a rejection anyway.
    flush(): Promise<void> {
      return settled();
    },

    listGenerations(): Promise<number[]> {
      return settled()
        .then(() => store.readPrefix('m/'))
        .then((entries) => {
          const gens = new Set<number>();
          for (const [key] of entries) {
            const gen = genOfMetaKey(key);
            if (NumberIsInteger(gen)) {
              gens.add(gen);
            }
          }
          return [...gens].sort((a, b) => a - b);
        });
    },
  };
}

export interface IdbChunkCaptureStoreOptions extends ChunkCaptureStoreOptions {
  /** This launch's generation id. Default clock.wallNow() at construction. */
  generation?: number;
  /** On construction, delete OTHER generations' leftover chunks (prior launches). Default true. */
  cleanOtherGenerations?: boolean;
  /** Failure sink for the async write queue. Default no-op. */
  onError?: (error: unknown) => void;
  /** Every failed write / the first success after failures (see IdbChunkBackendOptions). */
  onWriteFailure?: (error: unknown) => void;
  onWriteRecovered?: () => void;
  /**
   * Disk pressure (C7): below the low threshold replay/log/network stop being written to IndexedDB, below the
   * out-of-space one nothing is; the in-memory window is kept either way (see `@bugsee/core`'s
   * `withDiskPressure`).
   */
  diskPressure?: DiskPressure;
}

/** The durable IndexedDB CaptureStore: the chunk store over {@link createIdbChunkBackend}. */
export function createIdbChunkCaptureStore(
  store: AsyncKeyedStore,
  options?: IdbChunkCaptureStoreOptions,
): CaptureStore {
  const clock = options?.clock ?? createSystemClock();
  const generation = options?.generation ?? clock.wallNow();
  const backend = createIdbChunkBackend(store, {
    generation,
    cleanOtherGenerations: options?.cleanOtherGenerations,
    onError: options?.onError,
    ...(options?.onWriteFailure !== undefined ? { onWriteFailure: options.onWriteFailure } : {}),
    ...(options?.onWriteRecovered !== undefined
      ? { onWriteRecovered: options.onWriteRecovered }
      : {}),
  });
  return createChunkCaptureStore(backend, {
    maxRecordingTimeMs: options?.maxRecordingTimeMs,
    maxDataSizeBytes: options?.maxDataSizeBytes,
    clock,
    ...(options?.diskPressure !== undefined ? { diskPressure: options.diskPressure } : {}),
    ...(options?.onDiskWriteError !== undefined
      ? { onDiskWriteError: options.onDiskWriteError }
      : {}),
    ...(options?.onDiskReadError !== undefined ? { onDiskReadError: options.onDiskReadError } : {}),
    ...(options?.onVisualReset !== undefined ? { onVisualReset: options.onVisualReset } : {}),
  });
}
