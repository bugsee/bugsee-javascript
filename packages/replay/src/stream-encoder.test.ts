import { CompressionStream as NodeCompressionStream } from 'node:stream/web';
import { CaptureDataEntryBase, type StreamEncoderSession } from '@bugsee/core';
import { gunzipSync, gzipSync, strFromU8 } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeReplay } from './encoder';
import { createReplayStreamEncoder } from './stream-encoder';

// The synchronous suite below pins the fflate FALLBACK (no CompressionStream: Safari < 16.4); the native codec has its own
// suite at the end. The session of the fallback never returns a promise: `sync` narrows the type and proves it.
const asArray = (value: Uint8Array[] | Promise<Uint8Array[]>): Uint8Array[] => {
  if (!Array.isArray(value)) {
    throw new Error('expected a synchronous result');
  }
  return value;
};
const beginSync = (plan: { start: number | undefined; end: number }) => {
  const session = createReplayStreamEncoder().begin(plan);
  return {
    write: (entry: Parameters<StreamEncoderSession['write']>[0]) => asArray(session.write(entry)),
    end: () => asArray(session.end()),
  };
};

const META = 4;
const FULL = 2;
const INC = 3;
const ev = (type: number, timestamp: number, extra: Record<string, unknown> = {}) => ({
  type,
  timestamp,
  data: { n: `${type}@${timestamp}`, ...extra },
});

function encode(
  events: unknown[],
  plan: { start: number | undefined; end: number } = { start: undefined, end: 10_000 },
) {
  const session = beginSync(plan);
  const chunks: Uint8Array[] = [];
  for (const e of events) {
    chunks.push(
      ...session.write(
        new CaptureDataEntryBase('replay', (e as { timestamp?: number } | null)?.timestamp ?? 0, e),
      ),
    );
  }
  chunks.push(...session.end());
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return { bytes, produced: total > 0 };
}
const decode = (bytes: Uint8Array): Array<{ type: number; timestamp: number }> =>
  JSON.parse(strFromU8(gunzipSync(bytes)));
const shape = (events: Array<{ type: number; timestamp: number }>) =>
  events.map((e) => `${e.type}@${e.timestamp}`);

describe('createReplayStreamEncoder', () => {
  beforeEach(() => {
    vi.stubGlobal('CompressionStream', undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('writes arrays as arrays when the page put a toJSON on Array.prototype (#912)', () => {
    const proto = Array.prototype as unknown as { toJSON?: unknown };
    const events = [{ ...ev(META, 100), list: [1] }, ev(FULL, 100)];
    proto.toJSON = function (this: unknown[]) {
      return `[${this.join(', ')}]`; // what a library's answers
    };
    let bytes: Uint8Array;
    try {
      bytes = encode(events).bytes;
    } finally {
      delete proto.toJSON;
    }
    expect(decode(bytes)).toEqual(events);
  });

  it('writes a gzip of the JSON event array that decodes to exactly what the one-shot encoder encodes for a clean stream', () => {
    const events = [ev(META, 100), ev(FULL, 100), ev(INC, 116), ev(INC, 132)];
    const { bytes } = encode(events);
    expect(bytes[0]).toBe(0x1f);
    expect(bytes[1]).toBe(0x8b);
    expect(decode(bytes)).toEqual(events);
    expect(decode(bytes)).toEqual(decode(encodeReplay(events)));
  });

  it('drops events before the first Meta+FullSnapshot pair (orphans of an evicted base)', () => {
    const { bytes } = encode([ev(INC, 10), ev(INC, 20), ev(META, 30), ev(FULL, 30), ev(INC, 40)]);
    expect(shape(decode(bytes))).toEqual(['4@30', '2@30', '3@40']);
  });

  it('keeps the LAST Meta before the base when several precede it', () => {
    const { bytes } = encode([ev(META, 1), ev(META, 2), ev(FULL, 2), ev(INC, 3)]);
    expect(shape(decode(bytes))).toEqual(['4@2', '2@2', '3@3']);
  });

  it('drops a FullSnapshot that has no Meta directly before it, and a Meta with another event after it', () => {
    const { bytes } = encode([
      ev(FULL, 1),
      ev(META, 2),
      ev(INC, 3),
      ev(FULL, 4),
      ev(META, 5),
      ev(FULL, 5),
      ev(INC, 6),
    ]);
    expect(shape(decode(bytes))).toEqual(['4@5', '2@5', '3@6']);
  });

  it('keeps later Meta/FullSnapshot pairs (checkouts) and everything after the base', () => {
    const events = [ev(META, 1), ev(FULL, 1), ev(INC, 2), ev(META, 3), ev(FULL, 3), ev(INC, 4)];
    expect(decode(encode(events).bytes)).toEqual(events);
  });

  it('produces no bytes at all when no base exists', () => {
    const { produced } = encode([ev(INC, 1), ev(FULL, 2), ev(META, 3)]);
    expect(produced).toBe(false);
  });

  it('produces no bytes for no events', () => {
    expect(encode([]).produced).toBe(false);
  });

  it('clamps events older than the plan start to the plan start, in order, leaving later ones alone', () => {
    const { bytes } = encode(
      [ev(META, 100), ev(FULL, 100), ev(INC, 150), ev(INC, 200), ev(INC, 300)],
      { start: 200, end: 1000 },
    );
    expect(shape(decode(bytes))).toEqual(['4@200', '2@200', '3@200', '3@200', '3@300']);
  });

  it('clamps only strictly older events: start-1 is clamped, start and start+1 are kept', () => {
    const { bytes } = encode([ev(META, 199), ev(FULL, 199), ev(INC, 200), ev(INC, 201)], {
      start: 200,
      end: 1000,
    });
    expect(shape(decode(bytes))).toEqual(['4@200', '2@200', '3@200', '3@201']);
  });

  it('does not clamp an event exactly at the plan start, and keeps its payload', () => {
    const { bytes } = encode([ev(META, 200, { w: 1 }), ev(FULL, 200, { w: 2 })], {
      start: 200,
      end: 1000,
    });
    expect(decode(bytes)).toEqual([ev(META, 200, { w: 1 }), ev(FULL, 200, { w: 2 })]);
  });

  it('clamping keeps the rest of the event untouched and does not mutate the captured entry', () => {
    const base = ev(FULL, 50, { deep: { a: [1, 2] } });
    const session = beginSync({ start: 200, end: 1000 });
    session.write(new CaptureDataEntryBase('replay', 50, ev(META, 50)));
    const chunks = [
      ...session.write(new CaptureDataEntryBase('replay', 50, base)),
      ...session.end(),
    ];
    expect(base.timestamp).toBe(50);
    const total = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) {
      total.set(c, at);
      at += c.length;
    }
    expect((decode(total)[1] as unknown as typeof base).data).toEqual(base.data);
  });

  it('with no plan start nothing is clamped', () => {
    const events = [ev(META, 1), ev(FULL, 1), ev(INC, 5)];
    expect(decode(encode(events, { start: undefined, end: 9 }).bytes)).toEqual(events);
  });

  it('passes non-object payloads after the base through unchanged and drops them before it', () => {
    const { bytes } = encode(['junk', ev(META, 1), ev(FULL, 1), 'tail', null]);
    expect(decode(bytes)).toEqual([ev(META, 1), ev(FULL, 1), 'tail', null]);
  });

  it('with a plan start, leaves null, primitive and undefined events after the base alone (undefined reads null)', () => {
    const { bytes } = encode([ev(META, 300), ev(FULL, 300), null, 'x', undefined, ev(INC, 100)], {
      start: 200,
      end: 1000,
    });
    expect(decode(bytes)).toEqual([
      ev(META, 300),
      ev(FULL, 300),
      null,
      'x',
      null,
      { ...ev(INC, 100), timestamp: 200 },
    ]);
  });

  it('streams: output appears before end() and the chunks concatenate to exactly the event array', () => {
    const events = [
      ev(META, 1),
      ev(FULL, 1),
      ...Array.from({ length: 3000 }, (_, i) => ev(INC, 2 + i, { pad: `${i}-${'x'.repeat(100)}` })),
    ];
    const session = beginSync({ start: undefined, end: 10_000 });
    const chunks: Uint8Array[] = [];
    let beforeEnd = 0;
    for (const e of events) {
      for (const c of session.write(new CaptureDataEntryBase('replay', 1, e))) {
        chunks.push(c);
        beforeEnd += 1;
      }
    }
    expect(beforeEnd).toBeGreaterThan(1); // several gzip chunks left before end()
    chunks.push(...session.end());
    const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) {
      bytes.set(c, at);
      at += c.length;
    }
    expect(decode(bytes)).toEqual(events);
  });

  it('a base whose FullSnapshot cannot be serialized leaves no half base: later events stay orphans', () => {
    const cyclic: Record<string, unknown> = { type: 2, timestamp: 1 };
    cyclic.self = cyclic;
    const session = beginSync({ start: undefined, end: 10_000 });
    session.write(new CaptureDataEntryBase('replay', 1, ev(META, 1)));
    expect(() => session.write(new CaptureDataEntryBase('replay', 1, cyclic))).toThrow();
    expect(session.write(new CaptureDataEntryBase('replay', 2, ev(INC, 2)))).toEqual([]);
    // ...and a later healthy base still opens the stream, with nothing of the failed one before it.
    const chunks = [
      ...session.write(new CaptureDataEntryBase('replay', 3, ev(META, 3))),
      ...session.write(new CaptureDataEntryBase('replay', 3, ev(FULL, 3))),
      ...session.end(),
    ];
    const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) {
      bytes.set(c, at);
      at += c.length;
    }
    expect(shape(decode(bytes))).toEqual(['4@3', '2@3']);
  });

  it('end() twice and write() after end() do not throw or duplicate output', () => {
    const session = beginSync({ start: undefined, end: 10_000 });
    session.write(new CaptureDataEntryBase('replay', 1, ev(META, 1)));
    session.write(new CaptureDataEntryBase('replay', 1, ev(FULL, 1)));
    const first = session.end();
    expect(first.length).toBeGreaterThan(0);
    expect(session.end()).toEqual([]);
    expect(session.write(new CaptureDataEntryBase('replay', 2, ev(INC, 2)))).toEqual([]);
  });

  it('an object event without a numeric timestamp passes through unclamped', () => {
    const { bytes } = encode([ev(META, 300), ev(FULL, 300), { type: 3, data: {} }], {
      start: 200,
      end: 1000,
    });
    expect(decode(bytes)[2]).toEqual({ type: 3, data: {} });
  });

  describe('late events (after the plan end)', () => {
    // The read-back of a report that was assembled before the recorder existed (#356): its opening snapshot is stamped
    // AFTER the window's end, where the viewer (position <= manifest end, rrweb applies only events before its baseline)
    // would never reach it.
    const plan = { start: 0, end: 5000 };

    it('writes a late base at end - 1, order kept', () => {
      const { bytes } = encode([ev(META, 5400), ev(FULL, 5402), ev(INC, 5500)], plan);
      expect(shape(decode(bytes))).toEqual(['4@4999', '2@4999', '3@4999']);
    });

    it('leaves an event AT the end, and every normal window, byte-identical', () => {
      const events = [ev(META, 100), ev(FULL, 100), ev(INC, 4999), ev(INC, 5000)];
      expect(decode(encode(events, plan).bytes)).toEqual(events);
      expect(encode(events, plan).bytes).toEqual(encode(events, { start: 0, end: 10_000 }).bytes);
    });

    it('is deterministic across a second boundary: the gzip MTIME is 0, never the wall clock (#652)', () => {
      vi.useFakeTimers();
      try {
        const events = [ev(META, 100), ev(FULL, 100), ev(INC, 4999)];
        vi.setSystemTime(new Date('2026-01-01T00:00:00.999Z'));
        const first = encode(events, plan).bytes;
        vi.setSystemTime(new Date('2026-01-01T00:00:01.001Z'));
        const second = encode(events, plan).bytes;
        expect(second).toEqual(first);
        expect(Array.from(first.subarray(4, 8))).toEqual([0, 0, 0, 0]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('never goes backwards: an earlier event at the end keeps the later ones from dropping below it', () => {
      const { bytes } = encode(
        [ev(META, 4000), ev(FULL, 4000), ev(INC, 5000), ev(INC, 5200)],
        plan,
      );
      expect(shape(decode(bytes))).toEqual(['4@4000', '2@4000', '3@5000', '3@5000']);
    });

    it('clamps a late event nested in the payload only through the event timestamp (the payload is untouched)', () => {
      const late = { ...ev(INC, 6000), data: { n: 'x', timestamp: 6000 } };
      const { bytes } = encode([ev(META, 1), ev(FULL, 1), late], plan);
      expect(decode(bytes)[2]).toEqual({ ...late, timestamp: 4999 });
    });
  });
});

describe('createReplayStreamEncoder with the native CompressionStream', () => {
  const plan = { start: undefined, end: 10_000 };
  const entryOf = (e: unknown) =>
    new CaptureDataEntryBase('replay', (e as { timestamp?: number } | null)?.timestamp ?? 0, e);
  const concat = (chunks: Uint8Array[]): Uint8Array => {
    const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) {
      bytes.set(c, at);
      at += c.length;
    }
    return bytes;
  };
  async function encodeNative(events: unknown[]): Promise<Uint8Array[]> {
    const session = createReplayStreamEncoder().begin(plan);
    const chunks: Uint8Array[] = [];
    for (const e of events) {
      chunks.push(...(await session.write(entryOf(e))));
    }
    chunks.push(...(await session.end()));
    return chunks;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses the platform CompressionStream (gzip) when it exists, never the fflate codec', async () => {
    const formats: string[] = [];
    class Spy extends NodeCompressionStream {
      constructor(format: 'gzip') {
        super(format);
        formats.push(format);
      }
    }
    vi.stubGlobal('CompressionStream', Spy);
    const events = [ev(META, 1), ev(FULL, 1), ev(INC, 2)];
    const out = concat(await encodeNative(events));
    expect(formats).toEqual(['gzip']);
    expect(out[0]).toBe(0x1f);
    expect(out[1]).toBe(0x8b);
    expect(decode(out)).toEqual(events);
    expect(Array.from(out.subarray(4, 8))).toEqual([0, 0, 0, 0]); // native zlib: MTIME 0, like the fflate fallback (#652)
  });

  it('produces a stream that decodes to exactly what the fflate fallback decodes to, big events included', async () => {
    vi.stubGlobal('CompressionStream', NodeCompressionStream);
    const events = [
      ev(META, 1),
      ev(FULL, 1, { dom: 'x'.repeat(300_000) }),
      ...Array.from({ length: 200 }, (_, i) => ev(INC, 2 + i, { pad: `${i}-${'y'.repeat(2000)}` })),
    ];
    const native = concat(await encodeNative(events));
    vi.stubGlobal('CompressionStream', undefined);
    const fallback = encode(events).bytes;
    expect(decode(native)).toEqual(decode(fallback));
    expect(decode(native)).toEqual(events);
  });

  it('streams: compressed bytes leave write() before end() is called (the whole gzip is not held to the end)', async () => {
    vi.stubGlobal('CompressionStream', NodeCompressionStream);
    const session = createReplayStreamEncoder().begin(plan);
    const events = [
      ev(META, 1),
      ev(FULL, 1),
      ...Array.from({ length: 2000 }, (_, i) =>
        ev(INC, 2 + i, { pad: `${i}-${Math.random().toString(36).repeat(20)}` }),
      ),
    ];
    const chunks: Uint8Array[] = [];
    let beforeEnd = 0;
    for (const e of events) {
      const out = await session.write(entryOf(e));
      beforeEnd += out.length;
      chunks.push(...out);
    }
    expect(beforeEnd).toBeGreaterThan(0);
    chunks.push(...(await session.end()));
    expect(decode(concat(chunks))).toEqual(events);
  });

  it('batches small records: they reach the codec in few large writes, a write only returns a promise when it flushes', async () => {
    vi.stubGlobal('CompressionStream', NodeCompressionStream);
    const writes: number[] = [];
    const real = WritableStreamDefaultWriter.prototype.write;
    const spy = vi
      .spyOn(WritableStreamDefaultWriter.prototype, 'write')
      .mockImplementation(function (this: WritableStreamDefaultWriter, chunk?: unknown) {
        writes.push((chunk as Uint8Array).length);
        return real.call(this, chunk);
      });
    const session = createReplayStreamEncoder().begin(plan);
    expect(session.write(entryOf(ev(INC, 1)))).toEqual([]); // an orphan: nothing to compress yet
    expect(session.write(entryOf(ev(META, 2)))).toEqual([]);
    expect(session.write(entryOf(ev(FULL, 2)))).toEqual([]); // buffered: no codec round trip
    const small = Array.from({ length: 100 }, (_, i) => ev(INC, 3 + i));
    for (const e of small) {
      expect(session.write(entryOf(e))).toEqual([]);
    }
    expect(writes).toEqual([]);
    const big = ev(INC, 200, { pad: 'p'.repeat(70_000) });
    const flushed = session.write(entryOf(big));
    expect(flushed).toBeInstanceOf(Promise);
    const first = await flushed;
    expect(writes).toHaveLength(1);
    expect(writes[0]).toBeGreaterThan(70_000);
    const ending = session.end();
    expect(ending).toBeInstanceOf(Promise);
    const rest = await ending;
    spy.mockRestore();
    expect(writes).toHaveLength(2); // the tail (and the closing bracket) is one more write
    expect(decode(concat([...first, ...rest]))).toEqual([ev(META, 2), ev(FULL, 2), ...small, big]);
  });

  it('leaves no bytes behind when no base exists, and ends cleanly twice', async () => {
    vi.stubGlobal('CompressionStream', NodeCompressionStream);
    expect(await encodeNative([ev(INC, 1)])).toEqual([]);
    const session = createReplayStreamEncoder().begin(plan);
    await session.write(entryOf(ev(META, 1)));
    await session.write(entryOf(ev(FULL, 1)));
    expect((await session.end()).length).toBeGreaterThan(0);
    expect(await session.end()).toEqual([]);
    expect(await session.write(entryOf(ev(INC, 2)))).toEqual([]);
  });

  it('falls back to fflate when the CompressionStream constructor cannot do gzip', async () => {
    vi.stubGlobal(
      'CompressionStream',
      class {
        constructor() {
          throw new TypeError('unsupported format');
        }
      },
    );
    const events = [ev(META, 1), ev(FULL, 1), ev(INC, 2)];
    const session = createReplayStreamEncoder().begin(plan);
    const chunks: Uint8Array[] = [];
    for (const e of events) {
      const result = session.write(entryOf(e));
      expect(Array.isArray(result)).toBe(true); // the synchronous codec
      chunks.push(...asArray(result));
    }
    chunks.push(...asArray(session.end()));
    expect(decode(concat(chunks))).toEqual(events);
  });

  it('rejects a write when the native stream has failed, leaving no unhandled rejection', async () => {
    vi.stubGlobal('CompressionStream', NodeCompressionStream);
    const session = createReplayStreamEncoder().begin(plan);
    await session.write(entryOf(ev(META, 1)));
    await session.write(entryOf(ev(FULL, 1)));
    // The codec dies under the encoder: the next write rejects (the assembler then skips that record).
    const spy = vi
      .spyOn(WritableStreamDefaultWriter.prototype, 'write')
      .mockRejectedValueOnce(new Error('codec died'));
    await expect(session.write(entryOf(ev(INC, 2, { pad: 'p'.repeat(70_000) })))).rejects.toThrow(
      'codec died',
    );
    spy.mockRestore();
  });

  it('end() waits for the codec output that is still in flight after close()', async () => {
    // A CompressionStream whose readable side delivers the compressed bytes a macrotask AFTER the writable side closed.
    const compressed: number[][] = [];
    class SlowOut {
      private closed = false;
      private input: Uint8Array[] = [];
      private delivered = false;
      readonly writable = {
        getWriter: () => ({
          write: async (data: Uint8Array) => {
            this.input.push(data);
          },
          close: async () => {
            this.closed = true;
          },
        }),
      };
      readonly readable = {
        getReader: () => ({
          read: async () => {
            await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 20));
            if (!this.closed || this.delivered) {
              return { done: this.delivered };
            }
            this.delivered = true;
            const all = new Uint8Array(this.input.reduce((n, c) => n + c.length, 0));
            let at = 0;
            for (const c of this.input) {
              all.set(c, at);
              at += c.length;
            }
            const gz = gzipSync(all);
            compressed.push([...gz]);
            return { done: false, value: gz };
          },
        }),
      };
    }
    vi.stubGlobal('CompressionStream', SlowOut);
    const events = [ev(META, 1), ev(FULL, 1)];
    expect(decode(concat(await encodeNative(events)))).toEqual(events);
    expect(compressed).toHaveLength(1);
  });

  it('fails end() (no truncated gzip) when the readable side fails, with no unhandled rejection', async () => {
    class ReadFails {
      readonly writable = {
        getWriter: () => ({ write: async () => undefined, close: async () => undefined }),
      };
      readonly readable = {
        getReader: () => ({
          read: async () => {
            throw new Error('read failed');
          },
        }),
      };
    }
    vi.stubGlobal('CompressionStream', ReadFails);
    const session = createReplayStreamEncoder().begin(plan);
    await session.write(entryOf(ev(META, 1)));
    await session.write(entryOf(ev(FULL, 1)));
    await expect(session.end()).rejects.toThrow('read failed');
  });

  it('abort() cancels both sides of the native stream (nothing stays locked), drops buffered text, and silences the session', async () => {
    vi.stubGlobal('CompressionStream', NodeCompressionStream);
    const aborts = vi.spyOn(WritableStreamDefaultWriter.prototype, 'abort');
    const cancels = vi.spyOn(ReadableStreamDefaultReader.prototype, 'cancel');
    const session = createReplayStreamEncoder().begin(plan);
    await session.write(entryOf(ev(META, 1)));
    await session.write(entryOf(ev(FULL, 1)));
    session.abort?.();
    expect(aborts).toHaveBeenCalledTimes(1);
    expect(cancels).toHaveBeenCalledTimes(1);
    expect(session.write(entryOf(ev(INC, 2)))).toEqual([]);
    expect(await session.end()).toEqual([]);
    aborts.mockRestore();
    cancels.mockRestore();
  });

  it('abort() before any record, and on the fflate fallback, is a harmless no-op', () => {
    const fresh = createReplayStreamEncoder().begin(plan);
    expect(() => fresh.abort?.()).not.toThrow();
    vi.stubGlobal('CompressionStream', undefined);
    const session = beginSync(plan);
    session.write(entryOf(ev(META, 1)));
    session.write(entryOf(ev(FULL, 1)));
    const raw = createReplayStreamEncoder().begin(plan);
    raw.write(entryOf(ev(META, 1)));
    raw.write(entryOf(ev(FULL, 1)));
    expect(() => raw.abort?.()).not.toThrow();
    expect(raw.write(entryOf(ev(INC, 2)))).toEqual([]);
  });

  it('flags its output as already compressed so the zip stores it', () => {
    expect(createReplayStreamEncoder().compressed).toBe(true);
  });
});
