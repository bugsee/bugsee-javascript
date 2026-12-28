// @bugsee/replay — the STREAMING replay encoder: `replay.bin` built one event at a time (core's FileStreamEncoder), so
// a report never holds the window's rrweb events. Same bytes shape as `encodeReplay` (a gzip of the JSON event array),
// plus the two repairs the retained window needs:
//
//  * Orphan trim. rrweb events only mean something on top of a Meta (4) + FullSnapshot (2) base. The store keeps whole
//    base segments, but the oldest part may still start mid-segment, and a player would apply such events to the wrong DOM.
//    Everything before the first Meta that is IMMEDIATELY followed by a FullSnapshot is dropped. No such pair at all means
//    the encoder never writes a byte (the member is omitted).
//  * Clamp. The store keeps the base that the window's first events depend on even though it is older than the window.
//    Events older than the plan start are written with `timestamp = plan.start`, in order: replaying them at one instant
//    reproduces the page state at the window start, and the player's timeline equals the report's.
//  * Late clamp. The window ends at the freeze, and a player's position never passes the manifest end; rrweb applies only the
//    events BEFORE its baseline (the first event + the position), so a base stamped after the end would never be shown. The only
//    way an event is later than the end is the read-back of a report that was assembled before the recorder existed (#356): its
//    window had no replay entries, so no earlier event can sit at the end ahead of it. Such an event is written at `end - 1`
//    (the base then sits just before the end, where the position reaches it), never below the event written before it, so the
//    stream stays in order. The core one-shot `fileEncoders` entry has no plan, so only this streaming encoder (the one the
//    browser registers) can do it.

import type { ExportPlan, FileStreamEncoder, StreamEncoderSession } from '@bugsee/core';
import { JSONStringify } from '@bugsee/util';
import { Gzip, strToU8 } from 'fflate';
import type { GzipJob, GzipWorker } from './gzip-worker-types';

// The gzip codec. The PLATFORM's `CompressionStream` is preferred: it is native zlib, 2-3x faster than fflate (measured on an
// M4 Pro, per big rrweb event: 55-101 ms of fflate vs 22-37 ms). It is NOT off-thread everywhere: Node runs it on the libuv
// pool, but Chromium compresses inside the stream's transform on the calling thread (probed headless: an 8 MB write starved
// a 2 ms timer for its whole 88 ms), so there the win is speed, not freedom. Where it is missing (Safari < 16.4, old
// WebViews) fflate's streaming `Gzip` takes over, synchronously. Both write the same container (gzip, DEFLATE), so the
// dashboard's player reads either. `push` / `finish` return a promise only for the native codec.
/** A settled-nothing callback: an abort's own failure is of no interest. */
const ignore = (): undefined => undefined;

interface Codec {
  /** Compress one batch of serialized text. A promise only for a codec that applies backpressure (the native one). */
  push(text: string): Promise<void> | undefined;
  finish(): Promise<void> | undefined;
  /** Drop the stream without finishing it: release the native streams / the compressor. Never throws. */
  abort(): void;
}

interface NativeCompressionStream {
  readonly writable: {
    getWriter(): {
      write(data: Uint8Array): Promise<void>;
      close(): Promise<void>;
      abort(): Promise<void>;
    };
  };
  readonly readable: {
    getReader(): {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel(): Promise<void>;
    };
  };
}
type NativeCompressionStreamCtor = new (format: 'gzip') => NativeCompressionStream;

function createNativeCodec(
  Ctor: NativeCompressionStreamCtor,
  out: Uint8Array[],
): Codec | undefined {
  let stream: NativeCompressionStream;
  try {
    stream = new Ctor('gzip');
  } catch {
    return undefined; // a CompressionStream without gzip: the fallback takes over
  }
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  // The pump drains the readable side as the codec produces, so the writable side never stalls on backpressure. A read failure
  // is kept and rethrown by `finish`, so that nothing is left as an unhandled rejection and no truncated gzip is shipped.
  let failure: { error: unknown } | undefined;
  const pump = (async (): Promise<void> => {
    for (;;) {
      const result = await reader.read();
      if (result.done) {
        return;
      }
      out.push(result.value as Uint8Array);
    }
  })().catch((error: unknown) => {
    failure = { error };
  });
  return {
    push: (text) => writer.write(strToU8(text)),
    abort: () => {
      // A locked, idle native stream is rooted by the browser until it is cancelled: release both sides. The pump's pending
      // read settles (done) and nothing is left parked.
      writer.abort().catch(ignore);
      reader.cancel().catch(ignore);
    },
    finish: async () => {
      await writer.close();
      await pump;
      if (failure !== undefined) {
        throw failure.error; // the output is incomplete: the bundle must not carry a truncated gzip
      }
    },
  };
}

function createCodec(out: Uint8Array[]): Codec {
  const Native = (globalThis as unknown as { CompressionStream?: NativeCompressionStreamCtor })
    .CompressionStream;
  const native = typeof Native === 'function' ? createNativeCodec(Native, out) : undefined;
  if (native !== undefined) {
    return native;
  }
  const gzip = new Gzip({ mtime: 0 }); // MTIME 0, as the native zlib writes: deterministic bytes, no wall-clock stamp (#652)
  gzip.ondata = (chunk) => {
    out.push(chunk);
  };
  return {
    push: (text) => {
      gzip.push(strToU8(text));
      return undefined;
    },
    finish: () => {
      gzip.push(new Uint8Array(0), true);
      return undefined;
    },
    abort: ignore, // the synchronous compressor holds nothing outside the session
  };
}

// The OPTIONAL gzip worker (#482): the report-time UTF-8 encode + gzip off the main thread (the platform's CompressionStream compresses on
// the calling thread in Chromium: 60-70 ms per 8.5 MB event there, about 10 ms of it left on the main thread with the worker). The main thread
// still serializes (masking is already done) and only POSTS the string. THE REPORT IS NEVER LOST TO THE WORKER: the batches posted are
// kept until the worker answered, and a worker that failed, crashed or timed out has them gzipped on the main thread instead, by the codec
// above. The cost is that memory: the uncompressed window of this report, bounded by the capture store's `maxDataSize`.
const workerCodec = (job: GzipJob, out: Uint8Array[]): Codec => {
  let kept: string[] = [];
  return {
    push: (text) => {
      kept.push(text);
      job.push(text);
      return undefined;
    },
    abort: () => {
      kept = [];
      job.abort();
    },
    finish: () =>
      job.finish().then(
        (chunks) => {
          kept = [];
          out.push(...chunks);
        },
        async () => {
          const texts = kept;
          kept = [];
          const fallback = createCodec(out);
          try {
            for (const text of texts) {
              await fallback.push(text);
            }
            await fallback.finish();
          } catch (error) {
            fallback.abort();
            throw error;
          }
        },
      ),
  };
};
function createWorkerCodec(worker: GzipWorker | undefined, out: Uint8Array[]): Codec | undefined {
  const job = worker?.begin();
  return job === undefined ? undefined : workerCodec(job, out);
}

// Serialized text is handed to the codec in batches of about this many characters. A native write is a promise round trip
// (web streams, and a thread-pool hop in Node), so a session of tens of thousands of tiny mouse events would pay it per
// record: measured 337 ms native vs 93 ms fflate for 50,000 small events, per-record. Batched, the codec sees few large writes.
const BATCH_CHARS = 64 * 1024;

const META = 4;
const FULL_SNAPSHOT = 2;

const typeOf = (event: unknown): number | undefined =>
  typeof event === 'object' && event !== null ? (event as { type?: number }).type : undefined;

function clamp(event: unknown, start: number | undefined): unknown {
  if (start === undefined || typeof event !== 'object' || event === null) {
    return event;
  }
  return (event as { timestamp: number }).timestamp < start
    ? { ...event, timestamp: start }
    : event;
}

function beginSession(plan: ExportPlan, worker: GzipWorker | undefined): StreamEncoderSession {
  const out: Uint8Array[] = []; // shared with the codec: drained in place, never reassigned
  let codec: Codec | undefined;
  let buffered = ''; // serialized text not yet handed to the codec
  let count = 0;
  let pendingMeta: unknown;
  let hasPendingMeta = false;
  let ended = false;

  let lastTimestamp = -Infinity;
  const text = (event: unknown): string => {
    let written = clamp(event, plan.start);
    const at = (written as { timestamp?: unknown } | null)?.timestamp;
    if (typeof at === 'number' && at > plan.end) {
      const floor = plan.end - 1;
      written = {
        ...(written as object),
        timestamp: floor > lastTimestamp ? floor : lastTimestamp,
      };
    }
    const out = JSONStringify(written) ?? 'null';
    const kept = (written as { timestamp?: unknown } | null)?.timestamp;
    if (typeof kept === 'number' && kept > lastTimestamp) {
      lastTimestamp = kept; // after the stringify: an event that cannot be serialized leaves no trace
    }
    return out;
  };
  // Writes already-serialized events: serializing happens BEFORE anything is written, so a record that cannot be
  // serialized (a cycle, a BigInt) leaves the stream untouched instead of half of a base pair behind. The state (`count`)
  // is updated synchronously, before the codec is awaited: the assembler never overlaps two calls. Returns a promise only
  // for the native codec.
  const emit = (...texts: string[]): Promise<void> | undefined => {
    codec ??= createWorkerCodec(worker, out) ?? createCodec(out);
    let joined = '';
    for (const item of texts) {
      joined += (count === 0 ? '[' : ',') + item;
      count += 1;
    }
    buffered += joined;
    if (buffered.length < BATCH_CHARS) {
      return undefined; // small records ride along with the next ones: one codec round trip per batch, not per record
    }
    const batch = buffered;
    buffered = '';
    return codec.push(batch);
  };
  const drain = (): Uint8Array[] => out.splice(0);

  const settled = (pending: Promise<void> | undefined): Uint8Array[] | Promise<Uint8Array[]> =>
    pending === undefined ? drain() : pending.then(drain);

  return {
    write(entry): Uint8Array[] | Promise<Uint8Array[]> {
      if (ended) {
        return []; // a finished gzip stream takes no more input
      }
      const event = entry.data;
      let pending: Promise<void> | undefined;
      if (count === 0) {
        // Still looking for the base: only a Meta directly followed by a FullSnapshot opens it.
        const type = typeOf(event);
        if (type === META) {
          pendingMeta = event;
          hasPendingMeta = true;
        } else if (type === FULL_SNAPSHOT && hasPendingMeta) {
          const meta = text(pendingMeta);
          pending = emit(meta, text(event));
          hasPendingMeta = false;
          pendingMeta = undefined;
        } else {
          hasPendingMeta = false;
          pendingMeta = undefined;
        }
      } else {
        pending = emit(text(event));
      }
      return settled(pending);
    },
    abort(): void {
      ended = true;
      buffered = '';
      codec?.abort();
      codec = undefined;
    },
    end(): Uint8Array[] | Promise<Uint8Array[]> {
      if (ended) {
        return [];
      }
      ended = true;
      let pending: Promise<void> | undefined;
      const open = codec;
      if (open !== undefined) {
        const tail = `${buffered}]`;
        buffered = '';
        const last = open.push(tail);
        pending = last === undefined ? open.finish() : last.then(() => open.finish());
      }
      return settled(pending);
    },
  };
}

/**
 * The streaming replay encoder to register as the assembler's `streamEncoders.replay`. Its output is a gzip, so the zip
 * stores the member instead of deflating it again (`compressed`).
 */
export function createReplayStreamEncoder(worker?: GzipWorker): FileStreamEncoder {
  return { compressed: true, begin: (plan) => beginSession(plan, worker) };
}
