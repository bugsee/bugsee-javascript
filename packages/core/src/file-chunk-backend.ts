import type { FileType } from '@bugsee/protocol';
import { JSONParse, JSONStringify, MathMax, NumberIsFinite, utf8ByteLength } from '@bugsee/util';
import { createRecordSnapshot } from './capture-snapshot';
import type { ChunkBackend, FrozenPart, PartMeta, PartRef } from './chunk-backend';
import type { ChunkStorage } from './chunk-storage';
import type { CaptureSnapshot, StoredEntry } from './contracts';

// The durable directory-style ChunkBackend (Android-parity): each part is a chunk GROUP holding a `meta`
// file (`{n,s,e,b}` — number/start/end/byteSize, written on open and rewritten on close) and one
// append-only data file per source/FileType. Records are written through as captured (loss window ≤1
// entry); part metadata is persisted (durable index → recovery, no data scan). `removePart` drops the
// whole chunk group. Realized over any sync ChunkStorage (node fs, or the in-memory fake in tests); the
// browser tier supplies the async IndexedDB equivalent.

// The reserved metadata file name within a chunk group; never a FileType, so it never collides with data.
const META_FILE = 'meta';
// The data file the probe's padding goes into. Every file in a part is read back by name and a line without a timestamp
// separator is skipped, so this one yields no record (it is not a FileType); readers do list and open it, they skip its
// lines. It is deleted with the part.
const PROBE_FILE = 'probe';

/** A disk-pressure probe found the part without its meta file (its creation failed): the gate re-creates it. */
export class PartMetaMissingError extends Error {}

interface StoredMeta {
  readonly n: number;
  readonly s: number;
  readonly e: number | null;
  readonly b: number;
  readonly l?: string;
}

export interface FileChunkBackendOptions {
  /** Generation id (the launch epoch); namespaces this run's chunks. Default 0. */
  generation?: number;
  /** Delete other generations' leftover chunks on construction (a fresh launch). Default true. */
  cleanOtherGenerations?: boolean;
}

export function createFileChunkBackend(
  storage: ChunkStorage,
  options?: FileChunkBackendOptions,
): ChunkBackend {
  const generation = options?.generation ?? 0;

  // A fresh launch discards prior generations' leftovers (recovery — preserving them — is a later slice).
  if (options?.cleanOtherGenerations !== false) {
    for (const gen of storage.generations()) {
      if (gen !== generation) {
        storage.removeGeneration(gen);
      }
    }
  }

  const writeMeta = (
    gen: number,
    number: number,
    start: number,
    end: number | null,
    byteSize: number,
    lane?: string,
  ): void => {
    const meta: StoredMeta = {
      n: number,
      s: start,
      e: end,
      b: byteSize,
      ...(lane !== undefined ? { l: lane } : {}),
    };
    storage.write(gen, number, META_FILE, JSONStringify(meta));
  };

  // The part's start, kept only while it is open so closePart can rewrite a complete meta record. Keyed
  // by generation + number (the store only ever uses this backend's generation, but stay explicit).
  const openStarts = new Map<string, number>();
  // The lane of each OPEN part, so closePart does not depend on reading back a meta that may never have reached the medium.
  const openLanes = new Map<string, string>();
  const startKey = (ref: PartRef): string => `${ref.generation}/${ref.number}`;

  const readMeta = (gen: number, number: number): PartMeta => {
    const raw = storage.read(gen, number, META_FILE);
    if (raw !== undefined) {
      try {
        const m = JSONParse(raw) as StoredMeta;
        return {
          generation: gen,
          number,
          start: m.s,
          end: m.e ?? undefined,
          byteSize: m.b,
          ...(typeof m.l === 'string' ? { lane: m.l } : {}),
        };
      } catch {
        // fall through to the derived default below
      }
    }
    return { generation: gen, number, start: 0, end: undefined, byteSize: 0 };
  };

  return {
    generation,

    openPart(ref: PartRef, start: number, lane?: string): void {
      openStarts.set(startKey(ref), start);
      if (lane !== undefined) {
        openLanes.set(startKey(ref), lane);
      } else {
        openLanes.delete(startKey(ref)); // a reopened ref must not inherit the lane of its previous life
      }
      writeMeta(ref.generation, ref.number, start, null, 0, lane);
    },

    appendEntry(ref: PartRef, record: StoredEntry): number {
      // Frame = `<timestamp>\t<serialized>\n` — no double-JSON-wrap, no escaping. `serialized` is the
      // provider's COMPACT single-line JSON (no literal tab/newline), so `\t` separates the timestamp and
      // `\n` delimits records. Smaller + faster than the former `JSON.stringify({t,s})` re-wrap.
      const encoded = `${record.timestamp}\t${record.serialized}\n`;
      storage.append(ref.generation, ref.number, record.type, encoded);
      return utf8ByteLength(encoded);
    },

    closePart(ref: PartRef, end: number, byteSize: number): void {
      const open = openStarts.get(startKey(ref));
      const openLane = openLanes.get(startKey(ref));
      // Only a part this instance did not open (or whose lane it never saw) needs its meta read back.
      const known = open === undefined ? readMeta(ref.generation, ref.number) : undefined;
      const start = open ?? known?.start ?? 0;
      const lane = openLane ?? known?.lane;
      openStarts.delete(startKey(ref));
      openLanes.delete(startKey(ref));
      writeMeta(ref.generation, ref.number, start, end, byteSize, lane);
      // A sealed chunk: let a batched storage flush + close its file handles (no-op otherwise), keeping the
      // open-handle count bounded to the active chunk rather than the whole rolling window.
      storage.sealChunk?.(ref.generation, ref.number);
    },

    probeWrite(ref: PartRef, bytes: number): void {
      // Never pad a directory that has no meta: a writer that REPORTS failures instead of throwing (the batched and ring
      // writers) leaves the directory its failed meta write created, and padding it would turn that into a part that
      // recovery finds with data and no meta. Drop it (deleting works on a full disk) and fail the probe.
      if (storage.read(ref.generation, ref.number, META_FILE) === undefined) {
        storage.removeChunk(ref.generation, ref.number);
        throw new PartMetaMissingError(
          'bugsee: the part has no meta on the medium; the disk is still refusing writes',
        );
      }
      // `#`-padding with NO tab, in a file of its own: `snapshot` skips a line that has no timestamp separator, and a
      // separate file cannot split a real record that a writer is still completing after a short write.
      const padding = `${'#'.repeat(MathMax(bytes - 1, 0))}\n`;
      if (storage.appendNow !== undefined) {
        storage.appendNow(ref.generation, ref.number, PROBE_FILE, padding);
        return;
      }
      storage.append(ref.generation, ref.number, PROBE_FILE, padding);
      storage.flushNow?.();
    },

    removePart(ref: PartRef): void {
      openStarts.delete(startKey(ref));
      openLanes.delete(startKey(ref));
      storage.removeChunk(ref.generation, ref.number);
    },

    removeGeneration(gen: number): void {
      // The open parts of a removed generation are never closed: forget their starts and lanes with it.
      for (const key of [...openStarts.keys()]) {
        if (key.startsWith(`${gen}/`)) {
          openStarts.delete(key);
        }
      }
      for (const key of [...openLanes.keys()]) {
        if (key.startsWith(`${gen}/`)) {
          openLanes.delete(key);
        }
      }
      storage.removeGeneration(gen);
    },

    snapshot(parts: readonly FrozenPart[]): CaptureSnapshot {
      // EAGER read at snapshot() time: the data files hold exactly the records captured so far (add is
      // sync), so reading them now freezes the view — post-snapshot appends land after and are excluded.
      const frozen: StoredEntry[] = [];
      for (const { ref, lane } of parts) {
        for (const file of storage.files(ref.generation, ref.number)) {
          if (file === META_FILE) {
            continue;
          }
          const type = file as FileType;
          const content = storage.read(ref.generation, ref.number, file) ?? '';
          for (const line of content.split('\n')) {
            if (line === '') {
              continue;
            }
            const tab = line.indexOf('\t');
            if (tab === -1) {
              continue; // a torn/foreign line with no timestamp separator — skip
            }
            const timestamp = Number(line.slice(0, tab));
            if (!NumberIsFinite(timestamp)) {
              continue; // skip a corrupt timestamp
            }
            frozen.push({
              type,
              timestamp,
              serialized: line.slice(tab + 1),
              ...(lane !== undefined ? { lane } : {}),
            });
          }
        }
      }
      return createRecordSnapshot(frozen);
    },

    listParts(gen: number): PartMeta[] {
      return storage
        .chunks(gen)
        .sort((a, b) => a - b)
        .map((number) => readMeta(gen, number));
    },

    listGenerations(): number[] {
      return storage.generations().sort((a, b) => a - b);
    },
  };
}
