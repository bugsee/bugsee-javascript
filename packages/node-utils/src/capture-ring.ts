// CaptureRing — the shared, fixed, reused SAB byte-ring at the heart of the off-thread write path.
// A single PRODUCER (the main thread) encodes
// capture frames IN PLACE into the ring (zero-copy, zero-alloc — `encodeInto` writes straight into the SAB)
// and a single CONSUMER (the I/O worker) reads them in place and `writevSync`s them to disk. Nothing is ever
// copied between threads: the SAB is shared memory, the frame bytes live there from encode to syscall.
//
// Frame layout (little-endian): [pathId: u32][payloadLen: u32][payload: payloadLen bytes]. `pathId` demuxes
// to the worker's per-file fd. `SKIP_PATH_ID` is a wrap-pad marker the consumer follows to the ring start so
// frames are always physically CONTIGUOUS (one `writev` iovec each, `encodeInto` works directly).
//
// Indices are MONOTONIC byte counters (BigInt64, no 32-bit overflow over a long run); the physical offset is
// `pos % capacity`. Control words (BigInt64, in a second SAB): [HEAD, TAIL, DROPPED, READING].
//   HEAD    — oldest valid byte; advanced by the consumer (consume) AND the producer (drop-oldest).
//   TAIL    — next write byte; producer-owned.
//   DROPPED — cumulative dropped-record count (load-shedding telemetry).
//   READING — the offset of the frame the consumer is mid-read on, or -1; the producer's drop-oldest never
//             reclaims past it, so a frame being `writev`'d is never clobbered (the read-cursor protection).
// Single-producer / single-consumer: the only contended word is HEAD; both only ever advance it forward.

const HEADER = 8; // u32 pathId + u32 payloadLen
const HEAD = 0;
const TAIL = 1;
const DROPPED = 2;
const READING = 3;
const NO_READ = -1n;

/** A reserved pathId that marks wrap padding (never a real path). */
export const SKIP_PATH_ID = 0xffffffff;

/** Allocate the two SABs backing a ring of `capacity` data bytes (+ the BigInt64 control block). */
export function allocCaptureRing(capacity: number): {
  data: SharedArrayBuffer;
  control: SharedArrayBuffer;
} {
  const control = new SharedArrayBuffer(4 * 8); // 4 × BigInt64
  // The SAB is zero-initialized, but READING's "no active read" sentinel is -1 (0 is a valid head offset);
  // set it so the producer doesn't mistake a fresh ring for "the consumer is mid-read on offset 0".
  new BigInt64Array(control)[READING] = NO_READ;
  return { data: new SharedArrayBuffer(capacity), control };
}

/** Shared addressing over the data + control SABs (the producer and consumer each extend this). */
class RingBase {
  protected readonly cap: number;
  protected readonly capBig: bigint;
  protected readonly bytes: Uint8Array;
  protected readonly view: DataView;
  protected readonly ctl: BigInt64Array;

  constructor(data: SharedArrayBuffer, control: SharedArrayBuffer) {
    this.cap = data.byteLength;
    this.capBig = BigInt(this.cap);
    this.bytes = new Uint8Array(data);
    this.view = new DataView(data);
    this.ctl = new BigInt64Array(control);
  }

  protected phys(pos: bigint): number {
    return Number(pos % this.capBig);
  }

  /** The byte size of the frame at `pos` — a record (HEADER + payloadLen), a SKIP pad, or the trailing
   * <HEADER bytes that can't hold a header (an implicit wrap): all advance to the next ring boundary. */
  protected frameSizeAt(pos: bigint): number {
    const p = this.phys(pos);
    const toEnd = this.cap - p;
    if (toEnd < HEADER) {
      return toEnd; // can't hold a header here → the rest of this lap is padding
    }
    const pathId = this.view.getUint32(p, true);
    if (pathId === SKIP_PATH_ID) {
      return toEnd; // explicit wrap marker → skip to the boundary
    }
    return HEADER + this.view.getUint32(p + 4, true);
  }
}

/** The single producer (main thread): reserve → encode-in-place → commit. */
export class RingProducer extends RingBase {
  #pendingHeader = 0; // physical offset of the reserved frame header (between reserve and commit)
  #pendingTail = 0n; // the TAIL value the reserved frame starts at

  /** Cumulative count of records dropped (ring full + load-shed). */
  get dropped(): number {
    return Number(Atomics.load(this.ctl, DROPPED));
  }

  /** Whether a frame with a `maxPayload`-byte payload can EVER be placed in this ring (header included).
   * A `reserve` null for a payload that fits is transient (already counted in `dropped`), not oversized. */
  fits(maxPayload: number): boolean {
    return HEADER + maxPayload <= this.cap;
  }

  /**
   * Reserve room for a frame whose payload is at most `maxPayload` bytes, DROPPING the oldest committed
   * frames as needed to make room (bumping `dropped`), then return the payload subarray to `encodeInto`.
   * Returns null when the frame can't be placed: either it is OVERSIZED (HEADER + maxPayload > capacity —
   * the caller side-channels it) OR the ring is transiently full AND the only droppable-oldest frame is one
   * the consumer is mid-read on (counted as a drop). The caller tells them apart with {@link fits}.
   * `countRefusal: false` leaves that refusal uncounted, for a caller that retries it; frames dropped by
   * drop-oldest on the way are always counted.
   */
  reserve(maxPayload: number, countRefusal = true): Uint8Array | null {
    const need = HEADER + maxPayload;
    if (!this.fits(maxPayload)) {
      return null; // oversized — can never fit; NOT counted as a drop (caller side-channels)
    }
    for (;;) {
      const tail = Atomics.load(this.ctl, TAIL);
      const head = Atomics.load(this.ctl, HEAD);
      const physTail = this.phys(tail);
      const toEnd = this.cap - physTail;
      const pad = toEnd < need ? toEnd : 0; // pad to the boundary when the frame would straddle the end
      // A frame the consumer holds BEHIND HEAD: our Dekker back-off (below) returns AFTER its CAS moved HEAD
      // past the frame the consumer had just claimed, and cannot undo that. Until the consumer's `consume`,
      // those bytes are still being written to disk, so space is counted from the held frame, not from HEAD.
      // Accepted cost: `READING < HEAD` is also briefly true when nobody holds a frame there: between the
      // consumer's two stores in `consume` (HEAD, then READING), and after a failed VERIFY until its next
      // claim. A record that does not fit in those few instructions is dropped (counted) where drop-oldest
      // would have placed it. Conservative, never a corruption. The consumer's store order must NOT be
      // swapped to clear READING first: we could then advance HEAD past the frame, and its unconditional
      // HEAD store would move HEAD backward.
      const reading = Atomics.load(this.ctl, READING);
      const heldBehind = reading >= 0n && reading < head;
      const free = this.cap - Number(tail - (heldBehind ? reading : head));
      if (free >= pad + need) {
        if (pad > 0) {
          if (pad >= HEADER) {
            this.view.setUint32(physTail, SKIP_PATH_ID, true); // a SKIP marker the consumer follows
          }
          const base = tail + BigInt(pad);
          Atomics.store(this.ctl, TAIL, base);
          this.#pendingTail = base;
          this.#pendingHeader = this.phys(base); // 0 — base is a ring boundary
        } else {
          this.#pendingTail = tail;
          this.#pendingHeader = physTail;
        }
        const h = this.#pendingHeader;
        return this.bytes.subarray(h + HEADER, h + HEADER + maxPayload);
      }
      // Nothing between the held frame and HEAD can be dropped (HEAD is already past it), and neither the
      // drop below nor the empty-ring reposition may reuse its bytes: drop THIS record instead.
      if (heldBehind) {
        return this.#refuse(countRefusal);
      }
      // WAVE 6.7 — an EMPTY ring has no oldest frame to drop.
      //
      // `need > this.cap` is not the only unplaceability: a frame that fits the ring is still unplaceable
      // when it would straddle the end and `pad + need > cap`, which on an empty ring (`free == cap`)
      // happens whenever `need > cap/2` and TAIL sits too close to the boundary. The code's only answer to
      // "doesn't fit" was drop-oldest — so it parsed whatever bytes happened to sit at `phys(HEAD)` (zeros
      // on a fresh ring, a PREVIOUS LAP'S frame header afterwards) and CAS-advanced HEAD by that bogus
      // length. Measured on the broken code at cap=64 KiB: `dropped` 0 → 3299 with nothing in the ring, and
      // 2446 phantom frames drained out of stale bytes; the review's stale layout instead sent HEAD ~1.9
      // GiB past TAIL, after which `peek()` reports "empty" for the life of the process.
      //
      // Nothing is lost by repositioning: the ring is empty, so the bytes being skipped are dead. Move HEAD
      // first and TAIL after — a consumer that observes the intermediate state sees `head >= tail`, i.e.
      // "empty", which is exactly what it is.
      if (head === tail) {
        const base = tail + BigInt(this.cap - physTail);
        if (Atomics.compareExchange(this.ctl, HEAD, head, base) === head) {
          // Moving TAIL too is deliberately belt-and-braces: measured over a 38-point sweep, omitting it
          // produces byte-identical results, because the retry's pad path re-derives this same base and
          // stores TAIL there anyway. It stays because it keeps `HEAD <= TAIL` true at every instant, which
          // is what every other reader of these cursors assumes — without it `free` transiently computes
          // as greater than the capacity, which is only harmless by accident.
          Atomics.store(this.ctl, TAIL, base);
        }
        continue; // retry from the boundary, where a frame up to `cap` always fits
      }

      // Not enough free → drop the oldest committed frame, unless the consumer is mid-read on it.
      const readingNow = Atomics.load(this.ctl, READING);
      if (readingNow >= 0n && head === readingNow) {
        return this.#refuse(countRefusal); // can't reclaim the in-flight read → drop THIS record instead
      }
      const physHead = this.phys(head);
      const isPad =
        this.cap - physHead < HEADER || this.view.getUint32(physHead, true) === SKIP_PATH_ID;
      // Advance HEAD past the oldest frame via CAS so a concurrent consumer advance (consume / pad-skip) is
      // never clobbered and HEAD only ever moves forward. If the consumer won the race, retry from the new HEAD.
      const next = head + BigInt(this.frameSizeAt(head));
      if (Atomics.compareExchange(this.ctl, HEAD, head, next) === head) {
        if (!isPad) {
          Atomics.add(this.ctl, DROPPED, 1n); // a real record was discarded (pad skips don't count)
        }
        // Dekker completion (the symmetric half of the consumer's CLAIM-then-VERIFY): re-check READING AFTER
        // advancing HEAD. If the consumer CLAIMED this frame in the store-buffer window after our pre-check
        // (the `readingNow` check above) — i.e. its VERIFY observed HEAD still unmoved and it is now mid-`writev` on these bytes —
        // we must NOT reuse them. Back off: drop THIS record instead of overwriting an in-flight read. (Seq-cst
        // guarantees at least one side observes the other: either we see READING here, or the consumer's
        // VERIFY saw our advanced HEAD and retried.)
        // concurrency-only: needs the consumer claiming between our pre-check and CAS (a 2nd thread);
        // validated by the real-worker drop-storm integration test.
        /* v8 ignore next 3 */
        if (Atomics.load(this.ctl, READING) === head) {
          return this.#refuse(countRefusal);
        }
      }
    }
  }

  /** A record that fits but cannot be placed now: dropped instead of an in-flight read (optionally counted). */
  #refuse(count: boolean): null {
    if (count) {
      Atomics.add(this.ctl, DROPPED, 1n);
    }
    return null;
  }

  /** Commit the reservation as a frame for `pathId` with the actual encoded payload length. */
  commit(pathId: number, payloadLen: number): void {
    const h = this.#pendingHeader;
    this.view.setUint32(h, pathId, true);
    this.view.setUint32(h + 4, payloadLen, true);
    Atomics.store(this.ctl, TAIL, this.#pendingTail + BigInt(HEADER + payloadLen));
  }
}

/** The single consumer (I/O worker): peek → writev → consume. */
export class RingConsumer extends RingBase {
  #peekedSize = 0; // the byte size of the frame the last peek returned (so consume never re-reads ring bytes)

  /**
   * Return the next committed frame at HEAD WITHOUT consuming it — `{ pathId, payload }`, where `payload` is
   * a subarray INTO the ring (zero-copy; `writev` it before `consume`). Skips wrap-pads. Null when empty.
   *
   * CLAIM-then-VERIFY: it publishes the READING protection BEFORE trusting the frame bytes, then re-checks
   * HEAD — so the producer's drop-oldest can never overwrite a frame between our HEAD observation and our
   * read of its header/payload (a torn read of the shared region). If the producer dropped it under us
   * (HEAD moved), we retry from the new HEAD. Pad/wrap skips advance HEAD via CAS (never clobber a drop).
   */
  peek(): { pathId: number; payload: Uint8Array } | null {
    for (;;) {
      const head = Atomics.load(this.ctl, HEAD);
      const tail = Atomics.load(this.ctl, TAIL);
      if (head >= tail) {
        Atomics.store(this.ctl, READING, NO_READ);
        return null; // empty
      }
      const physHead = this.phys(head);
      if (this.cap - physHead < HEADER || this.view.getUint32(physHead, true) === SKIP_PATH_ID) {
        // wrap pad (explicit marker or <HEADER trailing) → advance via CAS, then re-read HEAD next pass
        Atomics.compareExchange(this.ctl, HEAD, head, head + BigInt(this.frameSizeAt(head)));
        continue;
      }
      Atomics.store(this.ctl, READING, head); // CLAIM: protect from drop-oldest
      if (Atomics.load(this.ctl, HEAD) !== head) {
        /* v8 ignore next -- concurrency-only: the producer dropping between CLAIM and VERIFY needs a 2nd
           thread (unreachable single-threaded); validated by the real-worker drop-storm integration test */
        continue; // VERIFY failed — the producer dropped this frame before we claimed it; retry from new HEAD
      }
      const pathId = this.view.getUint32(physHead, true);
      const len = this.view.getUint32(physHead + 4, true);
      this.#peekedSize = HEADER + len; // cache so consume() advances HEAD without re-reading the (mutable) ring
      return { pathId, payload: this.bytes.subarray(physHead + HEADER, physHead + HEADER + len) };
    }
  }

  /** Consume the frame returned by the last `peek` (advance HEAD past it; clear the read cursor). The frame
   * stays READING-protected through here, so its size is stable — but use the cached size, never a re-read. */
  consume(): void {
    const head = Atomics.load(this.ctl, READING);
    if (head < 0n) {
      return; // nothing peeked
    }
    Atomics.store(this.ctl, HEAD, head + BigInt(this.#peekedSize));
    Atomics.store(this.ctl, READING, NO_READ);
  }
}
