import {
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileChunkBackend } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { allocCaptureRing, RingConsumer, RingProducer } from './capture-ring';
import { encodePathId } from './capture-ring-drainer';
import {
  type CaptureRingWriterOptions,
  createCaptureRingWriter,
  createSyncRingWorker,
  type RingWorker,
  type RingWorkerArgs,
} from './capture-ring-writer';

const GEN = 1;
const FILE_TYPES = ['log', 'network', 'traces.system']; // index 0/1/2

const dirs: string[] = [];
const mkRoot = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'bugsee-ring-writer-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const mk = (root: string, over: Partial<CaptureRingWriterOptions> = {}) =>
  createCaptureRingWriter(root, { generation: GEN, fileTypes: FILE_TYPES, ...over });

// The on-disk path the writer/worker uses for (GEN, chunk, file).
const diskPath = (root: string, chunk: number, file: string): string =>
  join(root, '0000000000001', `00000000000${chunk}`, file);

describe('createSyncRingWorker + CaptureRingWriter', () => {
  it('append → flushSync → read sees the frame; nothing on disk until a flush (buffered in the ring)', () => {
    const root = mkRoot();
    const s = mk(root);
    s.append(GEN, 0, 'log', '1\thello\n');
    expect(existsSync(diskPath(root, 0, 'log'))).toBe(false); // buffered in the ring, not yet drained
    s.flushSync?.();
    expect(readFileSync(diskPath(root, 0, 'log'), 'utf8')).toBe('1\thello\n'); // worker drained it
    s.dispose?.();
  });

  it('read() flushes first, so a buffered append is visible', () => {
    const root = mkRoot();
    const s = mk(root);
    s.append(GEN, 0, 'log', '2\tx\n');
    expect(s.read(GEN, 0, 'log')).toBe('2\tx\n'); // flush-on-read
    s.dispose?.();
  });

  it('demuxes appends to the right files by type, preserving per-file order', () => {
    const root = mkRoot();
    const s = mk(root);
    s.append(GEN, 0, 'log', 'L1\n');
    s.append(GEN, 0, 'network', 'N1\n');
    s.append(GEN, 0, 'log', 'L2\n');
    s.flushSync?.();
    expect(readFileSync(diskPath(root, 0, 'log'), 'utf8')).toBe('L1\nL2\n');
    expect(readFileSync(diskPath(root, 0, 'network'), 'utf8')).toBe('N1\n');
    s.dispose?.();
  });

  it('append round-trips MULTI-BYTE utf-8 exactly (the *3 reserve bound + the encodeInto byte length)', () => {
    // char-length !== byte-length here, so it pins both the upper-bound reserve (a `length` reserve would
    // truncate) AND committing `written` not `dataStr.length` (a char-count commit → a wrong frame length).
    const root = mkRoot();
    const s = mk(root);
    const payload = '日本語\tcafé€ — \u{1F680}\n'; // CJK (3B) + accent (2B) + euro (3B) + astral emoji (4B)
    s.append(GEN, 0, 'log', payload);
    s.flushSync?.();
    expect(readFileSync(diskPath(root, 0, 'log'), 'utf8')).toBe(payload);
    s.dispose?.();
  });

  it('write() replaces a file straight-through on the MAIN thread (meta), independent of the ring', () => {
    const root = mkRoot();
    const s = mk(root);
    s.write(GEN, 0, 'meta', '{"n":0}');
    expect(s.read(GEN, 0, 'meta')).toBe('{"n":0}'); // no flush needed — main wrote it
    s.dispose?.();
  });

  it('sealChunk flushes the chunk then closes its handles (a later append reopens)', () => {
    const root = mkRoot();
    const s = mk(root);
    s.append(GEN, 0, 'log', 'sealed\n');
    s.sealChunk?.(GEN, 0);
    expect(readFileSync(diskPath(root, 0, 'log'), 'utf8')).toBe('sealed\n'); // flushed on seal
    s.append(GEN, 0, 'log', 'more\n'); // reopens
    s.flushSync?.();
    expect(readFileSync(diskPath(root, 0, 'log'), 'utf8')).toBe('sealed\nmore\n');
    s.dispose?.();
  });

  it('removeChunk closes handles + deletes the chunk dir; removeGeneration deletes the gen', () => {
    const root = mkRoot();
    const s = mk(root);
    s.append(GEN, 0, 'log', 'r\n');
    s.flushSync?.();
    s.removeChunk(GEN, 0);
    expect(existsSync(diskPath(root, 0, 'log'))).toBe(false);
    s.append(GEN, 5, 'log', 'g\n');
    s.flushSync?.();
    s.removeGeneration(GEN);
    expect(existsSync(join(root, '0000000000001'))).toBe(false);
    s.dispose?.();
  });

  it('files() flushes the worker first, so a LIVE snapshot of an un-sealed part is visible (the e2e bug)', () => {
    // file-chunk-backend.snapshot lists files() BEFORE read()ing them. The ring writer creates each file
    // only when the worker DRAINS a frame, so without flushing in files() a live snapshot of an OPEN
    // (un-sealed) part sees an empty dir → an empty bundle (the bug the worker→live-assembly e2e caught).
    const root = mkRoot();
    const s = mk(root);
    s.append(GEN, 0, 'log', 'L1\n'); // committed to the ring, NOT yet drained / sealed
    expect(s.files(GEN, 0)).toContain('log'); // files() must drain → the data file exists to be listed
    expect(s.read(GEN, 0, 'log')).toBe('L1\n');
    s.dispose?.();
  });

  it('chunks() flushes the worker first, so a still-pending chunk is enumerable', () => {
    const root = mkRoot();
    const s = mk(root);
    s.append(GEN, 7, 'log', 'X\n'); // chunk 7, in the ring, not drained
    expect(s.chunks(GEN)).toContain(7);
    s.dispose?.();
  });

  it('generations() flushes the worker first, so a still-pending generation is enumerable', () => {
    const root = mkRoot();
    const s = mk(root);
    s.append(GEN, 0, 'log', 'Y\n'); // gen GEN, in the ring, not drained
    expect(s.generations()).toContain(GEN);
    s.dispose?.();
  });

  it('lists chunks + generations + files by their on-disk names', () => {
    const root = mkRoot();
    const s = mk(root);
    s.append(GEN, 0, 'log', 'a\n');
    s.append(GEN, 2, 'network', 'b\n');
    s.write(GEN, 0, 'meta', 'm');
    s.flushSync?.();
    expect(s.chunks(GEN).sort((a, b) => a - b)).toEqual([0, 2]);
    expect(s.generations()).toEqual([GEN]);
    expect(new Set(s.files(GEN, 0))).toEqual(new Set(['log', 'meta']));
    s.dispose?.();
  });

  it('read of an absent file returns undefined', () => {
    const root = mkRoot();
    const s = mk(root);
    expect(s.read(GEN, 0, 'log')).toBeUndefined();
    s.dispose?.();
  });

  it('an unknown file type (not in fileTypes) falls back to a MAIN-thread append', () => {
    const root = mkRoot();
    const s = mk(root);
    s.append(GEN, 0, 'crash', 'boom\n'); // 'crash' not in FILE_TYPES → main-thread append, no flush needed
    expect(readFileSync(diskPath(root, 0, 'crash'), 'utf8')).toBe('boom\n');
    s.dispose?.();
  });

  it('a foreign generation in append falls back to a MAIN-thread append (the live worker writes only its own)', () => {
    const root = mkRoot();
    const s = mk(root);
    s.append(99, 0, 'log', 'foreign\n'); // gen 99 ≠ the writer's gen 1
    expect(readFileSync(join(root, '0000000000099', '000000000000', 'log'), 'utf8')).toBe(
      'foreign\n',
    );
    s.dispose?.();
  });

  it('a known-type record too big for the ring falls back to a MAIN-thread append (oversized)', () => {
    const root = mkRoot();
    const s = mk(root, { ringCapacity: 64 }); // tiny ring: a 100-byte record can never fit
    s.append(GEN, 0, 'log', `${'B'.repeat(100)}\n`); // oversized for the ring → main-thread append
    expect(readFileSync(diskPath(root, 0, 'log'), 'utf8')).toBe(`${'B'.repeat(100)}\n`);
    s.dispose?.();
  });

  it('a record that FITS but is refused for now (the worker holds the oldest frame) is shed — no blocking flush, no main-thread write', () => {
    // `reserve` returns null for two different things: a record that can never fit (oversized → the
    // flush-then-main-append fallback) and a ring that is full while the worker is mid-read on the only
    // droppable frame (transient). The second used to take the first's path: a blocking `flushAndWait`
    // plus a synchronous write on the host thread, exactly when the worker is slow. Now it only NUDGES the
    // worker (`flushAndWait(0)`: never waits) and retries once; still refused, it is shed and counted.
    const root = mkRoot();
    let ring: { data: SharedArrayBuffer; control: SharedArrayBuffer } | undefined;
    const flushAndWait = vi.fn();
    const s = mk(root, {
      ringCapacity: 64,
      workerFactory: (args: RingWorkerArgs): RingWorker => {
        ring = { data: args.data, control: args.control };
        return { flushAndWait, closeChunk: vi.fn(), closeAll: vi.fn(), stop: vi.fn() };
      },
    });
    // A 3-char record reserves 8 + 9 bytes but commits 8 + 3 = 11: five fill 55 of 64, and the sixth
    // (9 left before the end) needs the oldest frame dropped, which the worker holds.
    for (const s5 of ['a1\n', 'a2\n', 'a3\n', 'a4\n', 'a5\n']) s.append(GEN, 0, 'log', s5);
    const { data, control } = ring as { data: SharedArrayBuffer; control: SharedArrayBuffer };
    expect(new BigInt64Array(control)[1]).toBe(55n); // TAIL: the ring is as full as computed
    const held = new RingConsumer(data, control).peek(); // the worker is mid-read on the oldest frame
    expect(held?.pathId).toBe(encodePathId(0, 0));
    s.append(GEN, 0, 'log', 'a6\n');
    expect(flushAndWait.mock.calls).toEqual([[0]]); // one nudge, a zero budget: the host never waits
    expect(existsSync(diskPath(root, 0, 'log'))).toBe(false); // nothing written on the host thread
    expect(new BigInt64Array(control)[1]).toBe(55n); // not placed
    expect(new BigInt64Array(control)[2]).toBe(1n); // DROPPED: the refused record is counted, once
    // the oversized fallback still flushes first (with the real budget) and appends on the main thread
    s.append(GEN, 0, 'log', `${'B'.repeat(100)}\n`);
    expect(flushAndWait.mock.calls.slice(1)).toEqual([[3000]]); // DEFAULT_FLUSH_TIMEOUT_MS
    expect(readFileSync(diskPath(root, 0, 'log'), 'utf8')).toBe(`${'B'.repeat(100)}\n`);
    s.dispose?.();
  });

  it('a SAME-THREAD worker drains on the nudge, so a refused record is placed on the retry and not counted', () => {
    // The sync fallback drains only when asked: after a failed drain it keeps holding the oldest frame,
    // and once the disk recovers nothing would free the ring until the next scheduled flush. The nudge IS
    // that drain for a same-thread worker, so the refused record lands instead of being lost.
    const root = mkRoot();
    let consumer: RingConsumer | undefined;
    let control: SharedArrayBuffer | undefined;
    const s = mk(root, {
      ringCapacity: 64,
      workerFactory: (args: RingWorkerArgs): RingWorker => {
        consumer = new RingConsumer(args.data, args.control);
        control = args.control;
        return {
          flushAndWait: () => {
            // the disk is back: finish the held frame and drain the rest
            while ((consumer as RingConsumer).peek() !== null) (consumer as RingConsumer).consume();
          },
          closeChunk: vi.fn(),
          closeAll: vi.fn(),
          stop: vi.fn(),
        };
      },
    });
    for (const s5 of ['a1\n', 'a2\n', 'a3\n', 'a4\n', 'a5\n']) s.append(GEN, 0, 'log', s5);
    (consumer as RingConsumer).peek(); // a failed drain left the oldest frame claimed
    const ctl = new BigInt64Array(control as SharedArrayBuffer);
    s.append(GEN, 0, 'log', 'a6\n');
    expect(ctl[1]).toBe(55n + 11n + 9n); // placed (after the 9-byte wrap pad), not shed
    expect(ctl[2]).toBe(0n); // and the refusal that the retry undid is not a drop
    s.dispose?.();
  });

  it('"oversized" is judged on the RESERVED bytes (3 per char), not the character count', () => {
    // 30 chars: 8 + 30 would fit a 64-byte ring, but the writer reserves 8 + 90, which never can. That is
    // the oversized path (flush, then main-thread append), not a transient refusal to shed.
    const root = mkRoot();
    const flushAndWait = vi.fn();
    const s = mk(root, {
      ringCapacity: 64,
      workerFactory: (): RingWorker => ({
        flushAndWait,
        closeChunk: vi.fn(),
        closeAll: vi.fn(),
        stop: vi.fn(),
      }),
    });
    s.append(GEN, 0, 'log', `${'C'.repeat(29)}\n`);
    expect(flushAndWait).toHaveBeenCalledTimes(1);
    expect(readFileSync(diskPath(root, 0, 'log'), 'utf8')).toBe(`${'C'.repeat(29)}\n`);
    s.dispose?.();
  });

  it('swallows a worker error through the default no-op onError (no onError supplied)', () => {
    const root = mkRoot();
    const fakeFactory = (args: RingWorkerArgs): RingWorker => {
      args.onError(new Error('worker boom')); // exercise the writer's default sink
      return { flushAndWait: vi.fn(), closeChunk: vi.fn(), closeAll: vi.fn(), stop: vi.fn() };
    };
    expect(() => mk(root, { workerFactory: fakeFactory })).not.toThrow();
  });

  it('round-trips through the real file chunk backend (append → snapshot reads it back)', async () => {
    const root = mkRoot();
    const s = mk(root);
    const backend = createFileChunkBackend(s, { generation: GEN, cleanOtherGenerations: false });
    backend.openPart({ generation: GEN, number: 0 }, GEN);
    backend.appendEntry(
      { generation: GEN, number: 0 },
      { type: 'log', timestamp: 1, serialized: JSON.stringify({ timestamp: 1, data: 'hi' }) },
    );
    backend.closePart({ generation: GEN, number: 0 }, GEN + 10, 0);
    const snap = backend.snapshot([
      { ref: { generation: GEN, number: 0 }, count: Number.MAX_SAFE_INTEGER },
    ]);
    const records = await snap.drainAll();
    snap.release();
    const logs = records.get('log') ?? [];
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]?.serialized ?? '{}').data).toBe('hi');
    s.dispose?.();
  });

  it('uses the injected workerFactory (the seam the worker_threads impl swaps into)', () => {
    const root = mkRoot();
    const flushAndWait = vi.fn();
    const stop = vi.fn();
    const fakeFactory = (args: RingWorkerArgs): RingWorker => {
      expect(args.captureDir).toBe(root);
      expect(args.generation).toBe(GEN);
      expect(args.fileTypes).toEqual(FILE_TYPES);
      return { flushAndWait, closeChunk: vi.fn(), closeAll: vi.fn(), stop };
    };
    const s = mk(root, { workerFactory: fakeFactory });
    s.flushSync?.();
    expect(flushAndWait).toHaveBeenCalledTimes(1);
    s.dispose?.();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('drives the worker control protocol: seal/removeChunk close the chunk; removeGeneration/dispose close all', () => {
    const root = mkRoot();
    const w = { flushAndWait: vi.fn(), closeChunk: vi.fn(), closeAll: vi.fn(), stop: vi.fn() };
    const s = mk(root, { workerFactory: () => w });

    s.sealChunk?.(GEN, 3);
    expect(w.flushAndWait).toHaveBeenCalledTimes(1); // seal flushes the chunk first…
    expect(w.closeChunk).toHaveBeenCalledWith(3); // …then closes its handles

    s.removeChunk(GEN, 4);
    expect(w.closeChunk).toHaveBeenCalledWith(4); // removeChunk releases the worker's fds before deleting

    s.removeChunk(99, 4); // a FOREIGN generation must NOT touch the worker
    expect(w.closeChunk).toHaveBeenCalledTimes(2); // still only the two own-gen closes

    s.removeGeneration(GEN);
    expect(w.closeAll).toHaveBeenCalledTimes(1); // removing the own gen closes everything

    s.removeGeneration(7); // a foreign gen: pure fs, no worker
    expect(w.closeAll).toHaveBeenCalledTimes(1);

    s.dispose?.();
    expect(w.stop).toHaveBeenCalledTimes(1);
  });

  it('append fallback: a disk error on the main-thread append routes to onError, never throws into the caller', () => {
    // The mainAppend fallback (unknown type / foreign gen / oversized) runs on the MAIN thread — reached
    // synchronously from interceptors + the tick — so a broken disk must NEVER throw out of append.
    const root = mkRoot();
    const errors: unknown[] = [];
    const s = mk(root, {
      onError: (e) => errors.push(e),
      open: () => {
        throw new Error('EROFS main-append');
      },
    });
    expect(() => s.append(GEN, 0, 'crash', 'boom\n')).not.toThrow(); // 'crash' ∉ fileTypes → mainAppend
    expect(errors.map((e) => (e as Error).message)).toEqual(['EROFS main-append']);
    expect(s.read(GEN, 0, 'crash')).toBeUndefined(); // SHED, not silently retained
    s.dispose?.();
  });

  it('append fallback: a write/close failure on the opened fd is fully contained (the finally-close guard)', () => {
    const root = mkRoot();
    const errors: unknown[] = [];
    const s = mk(root, {
      onError: (e) => errors.push(e),
      open: () => 999, // a bogus fd → writeSync AND the finally closeSync both fail (EBADF), both contained
    });
    expect(() => s.append(GEN, 0, 'crash', 'x\n')).not.toThrow();
    expect(errors).toHaveLength(2); // the write error AND the close error are both routed, never thrown
    s.dispose?.();
  });

  it('write: a disk error on the meta write routes to onError, never throws into the caller (the tick)', () => {
    const root = mkRoot();
    const errors: unknown[] = [];
    const s = mk(root, {
      onError: (e) => errors.push(e),
      writeFile: () => {
        throw new Error('ENOSPC meta');
      },
    });
    expect(() => s.write(GEN, 0, 'meta', '{}')).not.toThrow();
    expect(errors.map((e) => (e as Error).message)).toEqual(['ENOSPC meta']);
    s.dispose?.();
  });

  it('removeChunk / removeGeneration: a disk error deleting the dir routes to onError, never throws (eviction)', () => {
    const root = mkRoot();
    const errors: unknown[] = [];
    const s = mk(root, {
      onError: (e) => errors.push(e),
      removeDir: () => {
        throw new Error('EIO unlink');
      },
    });
    expect(() => s.removeChunk(GEN, 0)).not.toThrow();
    expect(() => s.removeGeneration(GEN)).not.toThrow();
    expect(errors).toHaveLength(2);
    s.dispose?.();
  });

  it('creates data files 0600 + chunk dirs 0700 (no group/other access — captured data is private)', () => {
    const root = mkRoot();
    const s = mk(root);
    s.append(GEN, 0, 'log', 'm\n');
    s.flushSync?.();
    const file = diskPath(root, 0, 'log');
    expect(statSync(file).mode & 0o077).toBe(0); // data file: owner-only
    expect(statSync(join(file, '..')).mode & 0o077).toBe(0); // chunk dir: owner-only
    s.dispose?.();
  });

  it('createSyncRingWorker is the default worker (drains on the main thread)', () => {
    // No workerFactory → the sync worker is used; a flush drains to disk.
    const root = mkRoot();
    const s = mk(root);
    s.append(GEN, 0, 'log', 'default-worker\n');
    s.flushSync?.();
    expect(readFileSync(diskPath(root, 0, 'log'), 'utf8')).toBe('default-worker\n');
    s.dispose?.();
  });

  it('createSyncRingWorker directly: drains, closes a chunk, closes all', () => {
    const root = mkRoot();
    const onError = vi.fn();
    const { data, control } = allocCaptureRing(4096);
    const flags = new SharedArrayBuffer(16);
    const args: RingWorkerArgs = {
      data,
      control,
      flags,
      captureDir: root,
      generation: GEN,
      fileTypes: FILE_TYPES,
      onError,
    };
    const worker = createSyncRingWorker(args);
    const p = new RingProducer(data, control);
    const enc = new TextEncoder();
    const frame = enc.encode('Z\n');
    const view = p.reserve(frame.length) as Uint8Array;
    view.set(frame);
    p.commit(encodePathId(0, 0), frame.length); // chunk 0, type 0 = 'log'
    worker.flushAndWait(1000);
    expect(readFileSync(diskPath(root, 0, 'log'), 'utf8')).toBe('Z\n');
    worker.closeChunk(0);
    worker.closeAll();
    worker.stop();
    expect(onError).not.toHaveBeenCalled();
  });
});

// WAVE 6.7 (the aggravating half) — an out-of-range pathId must not wedge the drainer forever.
//
// The review's finding: with a corrupted pathId, `pathForId` indexes `fileTypes[...]` out of range and
// calls `join(..., undefined)`, which throws a TypeError inside `RingDrainer.drain`'s try. The frame is
// then never consumed and READING stays pinned, so the producer's drop-oldest also bails and EVERY later
// append is counted as dropped. One bad frame permanently stops capture.
//
// (The worker_threads twin instead concatenates `undefined` into the filename, creating a file literally
// named `undefined` — the same unvalidated index, a different symptom.)
describe('a corrupt pathId does not wedge the drainer', () => {
  /** A sync ring worker over a fresh root, plus its producer — the real drainer, no mocks. */
  const ringWorker = (onError = vi.fn()) => {
    const root = mkRoot();
    const { data, control } = allocCaptureRing(4096);
    const worker = createSyncRingWorker({
      data,
      control,
      flags: new SharedArrayBuffer(16),
      captureDir: root,
      generation: GEN,
      fileTypes: FILE_TYPES,
      onError,
    });
    const producer = new RingProducer(data, control);
    return { root, worker, producer, onError };
  };

  const pushFrame = (p: RingProducer, pathId: number, text: string): void => {
    const bytes = new TextEncoder().encode(text);
    const view = p.reserve(bytes.length) as Uint8Array;
    view.set(bytes);
    p.commit(pathId, bytes.length);
  };

  // A type index past the end of `fileTypes` — what a corrupted frame header decodes to.
  const BAD = encodePathId(0, FILE_TYPES.length + 5);

  it('skips the bad frame and keeps draining the rest', () => {
    const { root, worker, producer } = ringWorker();
    pushFrame(producer, BAD, 'poison\n');
    pushFrame(producer, encodePathId(0, 0), 'good-after\n');
    expect(() => worker.flushAndWait(1000)).not.toThrow();
    expect(readFileSync(diskPath(root, 0, 'log'), 'utf8')).toBe('good-after\n');
    worker.stop();
  });

  it('reports the bad frame rather than discarding it silently', () => {
    const { worker, producer, onError } = ringWorker();
    pushFrame(producer, BAD, 'poison\n');
    worker.flushAndWait(1000);
    expect(onError).toHaveBeenCalled();
    worker.stop();
  });

  it('leaves the ring unpinned, so later appends are not all counted as dropped', () => {
    // The permanence: a frame that never gets consumed pins READING, so the producer's drop-oldest bails
    // and EVERY later append is counted as a drop — one bad frame stopping capture for good.
    const { root, worker, producer } = ringWorker();
    pushFrame(producer, BAD, 'poison\n');
    worker.flushAndWait(1000);
    const before = producer.dropped;
    for (let i = 0; i < 50; i += 1) {
      pushFrame(producer, encodePathId(0, 0), `later-${i}\n`);
    }
    worker.flushAndWait(1000);
    expect(producer.dropped).toBe(before); // nothing shed — the ring drained normally
    expect(readFileSync(diskPath(root, 0, 'log'), 'utf8')).toContain('later-49');
    worker.stop();
  });

  it('never creates a file named after a missing type', () => {
    const { root, worker, producer } = ringWorker();
    pushFrame(producer, BAD, 'poison\n');
    worker.flushAndWait(1000);
    expect(existsSync(join(root, 'undefined'))).toBe(false);
    worker.stop();
  });
});

describe('CaptureRingWriter — health hooks (onWriteFailure / onWriteRecovered)', () => {
  const full = (): Error => Object.assign(new Error('no space'), { code: 'ENOSPC' });
  const sinks = () => {
    const failures: unknown[] = [];
    const state = { recovered: 0 };
    return {
      failures,
      state,
      options: {
        onWriteFailure: (e: unknown) => void failures.push(e),
        onWriteRecovered: () => {
          state.recovered += 1;
        },
      } satisfies Partial<CaptureRingWriterOptions>,
    };
  };

  it('meta writes: every failure counts; a meta write that works does NOT recover (only a drained data frame does)', () => {
    const h = sinks();
    let broken = true;
    const s = mk(mkRoot(), {
      ...h.options,
      writeFile: () => {
        if (broken) throw full();
      },
    });
    s.write(GEN, 0, 'meta', '{}');
    s.write(GEN, 0, 'meta', '{}');
    expect(h.failures).toHaveLength(2);
    broken = false;
    s.write(GEN, 0, 'meta', '{}');
    s.write(GEN, 0, 'meta', '{}');
    expect(h.state.recovered).toBe(0);
  });

  it('a drained DATA frame after failed drains recovers once (sync worker)', () => {
    const h = sinks();
    const root = mkRoot();
    writeFileSync(join(root, '0000000000001'), 'x'); // the generation dir is a file: the drain cannot open
    const s = mk(root, { ...h.options, onError: () => {} });
    s.append(GEN, 0, 'log', 'one\n');
    s.flushSync?.();
    expect(h.failures.length).toBeGreaterThan(0);
    expect(h.state.recovered).toBe(0);
    rmSync(join(root, '0000000000001'));
    s.flushSync?.(); // the stuck frame now lands
    expect(h.state.recovered).toBe(1);
    s.append(GEN, 0, 'log', 'two\n');
    s.flushSync?.();
    expect(h.state.recovered).toBe(1); // only the first success after a failure
    s.dispose?.();
  });

  it('a failed chunk or generation removal counts, a later one that works does NOT recover (only a write proves it)', () => {
    const h = sinks();
    let broken = true;
    const s = mk(mkRoot(), {
      ...h.options,
      removeDir: () => {
        if (broken) throw full();
      },
    });
    s.removeChunk(GEN, 0);
    s.removeGeneration(GEN);
    expect(h.failures).toHaveLength(2);
    broken = false;
    s.removeChunk(GEN, 0);
    s.removeGeneration(GEN);
    expect(h.state.recovered).toBe(0);
  });

  it('a failed fallback append counts', () => {
    const h = sinks();
    const s = mk(mkRoot(), {
      ...h.options,
      open: () => {
        throw full();
      },
    });
    s.append(GEN + 1, 0, 'log', 'x\n'); // a foreign generation takes the main-thread fallback
    expect(h.failures).toHaveLength(1);
  });

  it('a failing drain (sync worker) reaches the health hook as well as onError', () => {
    const h = sinks();
    const onError = vi.fn();
    const root = mkRoot();
    writeFileSync(join(root, '0000000000001'), 'x'); // the generation dir is a file: the drain cannot open
    const s = mk(root, { ...h.options, onError });
    s.append(GEN, 0, 'log', 'x\n');
    s.flushSync?.();
    expect(onError).toHaveBeenCalled();
    expect(h.failures.length).toBeGreaterThan(0);
  });

  it('throwing hooks never reach the capture path', () => {
    let broken = true;
    const s = mk(mkRoot(), {
      onWriteFailure: () => {
        throw new Error('hook');
      },
      onWriteRecovered: () => {
        throw new Error('hook');
      },
      writeFile: () => {
        if (broken) throw full();
      },
    });
    expect(() => s.write(GEN, 0, 'meta', '{}')).not.toThrow();
    broken = false;
    expect(() => s.write(GEN, 0, 'meta', '{}')).not.toThrow();
  });
});

describe('CaptureRingWriter — a host-side failure arms the worker', () => {
  it('asks the worker to report its next drained frame whenever a meta write, a removal or a fallback append fails', () => {
    const arm = vi.fn();
    const inner = (args: RingWorkerArgs) => {
      const sync = createSyncRingWorker(args);
      return { ...sync, expectRecovery: arm } as RingWorker;
    };
    const s = mk(mkRoot(), {
      workerFactory: inner,
      writeFile: () => {
        throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      },
      removeDir: () => {
        throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      },
      open: () => {
        throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      },
      onError: () => {},
    });
    s.write(GEN, 0, 'meta', '{}');
    s.removeChunk(GEN, 0);
    s.append(GEN + 1, 0, 'log', 'x\n');
    expect(arm).toHaveBeenCalledTimes(3);
  });

  it('works with a worker that has no expectRecovery', () => {
    const s = mk(mkRoot(), {
      writeFile: () => {
        throw new Error('no space');
      },
      onError: () => {},
    });
    expect(() => s.write(GEN, 0, 'meta', '{}')).not.toThrow();
  });
});

describe('CaptureRingWriter — appendNow (the disk-pressure probe)', () => {
  it('writes synchronously on the calling thread: on disk at once, and NEVER as a ring frame', () => {
    const root = mkRoot();
    const frames = vi.fn();
    const s = mk(root, {
      fileTypes: [...FILE_TYPES, 'probe'], // even a file the RING knows is written directly by appendNow, not queued
      workerFactory: (args) => {
        const sync = createSyncRingWorker(args);
        return {
          ...sync,
          flushAndWait: (ms: number) => {
            frames();
            sync.flushAndWait(ms);
          },
        } as RingWorker;
      },
    });
    s.write(GEN, 0, 'meta', '{}');
    s.appendNow?.(GEN, 0, 'probe', '###\n');
    expect(readFileSync(diskPath(root, 0, 'probe'), 'utf8')).toBe('###\n'); // no flushSync needed
    expect(frames).not.toHaveBeenCalled(); // nothing queued, nothing drained
    s.dispose?.();
  });

  it('a successful probe write is a DATA success (it recovers after failures); a failed one is a failure', () => {
    const failures: unknown[] = [];
    let recovered = 0;
    let broken = true;
    const s = mk(mkRoot(), {
      onWriteFailure: (e) => void failures.push(e),
      onWriteRecovered: () => {
        recovered += 1;
      },
      open: (p) => {
        if (broken) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        return openSync(p, 'a', 0o600);
      },
      onError: () => {},
    });
    s.appendNow?.(GEN, 0, 'probe', '###\n');
    expect(failures).toHaveLength(1);
    expect(recovered).toBe(0);
    broken = false;
    s.appendNow?.(GEN, 0, 'probe', '###\n');
    expect(recovered).toBe(1);
    s.dispose?.();
  });
});
