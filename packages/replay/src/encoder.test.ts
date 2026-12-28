import { gunzipSync, strFromU8 } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeReplay } from './encoder';

/** Decode a replay.bin back to the rrweb event array (what the dashboard player does). */
function decode(bytes: Uint8Array): unknown {
  return JSON.parse(strFromU8(gunzipSync(bytes)));
}

describe('encodeReplay', () => {
  it('writes arrays as arrays when the page put a toJSON on Array.prototype (#912)', () => {
    const proto = Array.prototype as unknown as { toJSON?: unknown };
    proto.toJSON = function (this: unknown[]) {
      return `[${this.join(', ')}]`; // what a library's answers
    };
    let bytes: Uint8Array;
    try {
      bytes = encodeReplay([{ type: 4, list: [1] }]);
    } finally {
      delete proto.toJSON;
    }
    expect(decode(bytes)).toEqual([{ type: 4, list: [1] }]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes MTIME 0, so the bytes do not depend on the wall clock (#652)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.999Z'));
    const first = encodeReplay([{ type: 4 }]);
    vi.setSystemTime(new Date('2026-01-01T00:00:01.001Z'));
    const second = encodeReplay([{ type: 4 }]);
    expect(Array.from(first.subarray(4, 8))).toEqual([0, 0, 0, 0]);
    expect(second).toEqual(first);
  });

  it('gzips the rrweb event stream (replay.bin) and round-trips back to the events', () => {
    const events = [
      { type: 2, data: { node: 'full-snapshot' }, timestamp: 1000 },
      { type: 3, data: { source: 0 }, timestamp: 1016 },
    ];
    const bytes = encodeReplay(events);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(decode(bytes)).toEqual(events); // gunzip → JSON.parse recovers the exact stream
  });

  it('emits a real gzip stream (magic bytes 0x1f 0x8b)', () => {
    const bytes = encodeReplay([{ type: 4 }]);
    expect(bytes[0]).toBe(0x1f);
    expect(bytes[1]).toBe(0x8b);
  });

  it('compresses (repetitive events → output smaller than the raw JSON)', () => {
    const events = Array.from({ length: 200 }, (_, i) => ({
      type: 3,
      data: { x: i % 5 },
      timestamp: i,
    }));
    const bytes = encodeReplay(events);
    const raw = JSON.stringify(events).length;
    expect(bytes.length).toBeLessThan(raw);
  });

  it('handles an empty stream (valid gzip of [])', () => {
    expect(decode(encodeReplay([]))).toEqual([]);
  });
});
