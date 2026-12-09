import { describe, expect, it } from 'vitest';
import { attachmentData, byteView, MAX_REPORT_ATTACHMENT_BYTES } from './attachment-data';

// Round 20: an attachment's data is caller-supplied (the app, a report handler, a forwarded or recovered report). Its bytes are read
// ONLY through the intrinsic getters, never the object's own `length`/`byteLength`, and copied once: these tests pin both, and count
// every read of an overridden getter as a tripwire (a hostile value must never be walked by what it claims, only by what it is).

const MAX = 16;
const bytesOf = (value: unknown): number[] => {
  const result = attachmentData(value, MAX);
  if (!('data' in result) || typeof result.data === 'string') throw new Error('not bytes');
  return [...result.data];
};

describe('attachmentData: legitimate data, byte-identical', () => {
  it('a Uint8Array is COPIED (a later edit of the original never reaches it), with its size', () => {
    const original = new Uint8Array([1, 2, 3]);
    const result = attachmentData(original, MAX);
    expect(result).toEqual({ data: new Uint8Array([1, 2, 3]), size: 3 });
    original[0] = 9;
    expect((result as { data: Uint8Array }).data[0]).toBe(1);
    expect((result as { data: Uint8Array }).data).not.toBe(original);
    expect(Object.getPrototypeOf((result as { data: Uint8Array }).data)).toBe(Uint8Array.prototype);
  });

  it('a string is kept as it is, its size counted in UTF-8 bytes', () => {
    expect(attachmentData('héllo ✓ 🎉', MAX)).toEqual({ data: 'héllo ✓ 🎉', size: 15 });
    expect(attachmentData('', MAX)).toEqual({ data: '', size: 0 });
  });

  it('an ArrayBuffer, a DataView and a Uint16Array are their BYTES (not their elements cut to 8 bits)', () => {
    expect(bytesOf(new Uint8Array([1, 2, 3]).buffer)).toEqual([1, 2, 3]);
    const view = new DataView(new ArrayBuffer(4));
    view.setUint8(1, 7);
    expect(bytesOf(view)).toEqual([0, 7, 0, 0]);
    expect(bytesOf(new Uint16Array([0x0102, 0x0304]))).toEqual([
      ...new Uint8Array(new Uint16Array([0x0102, 0x0304]).buffer),
    ]);
  });

  it('an offset view (a pooled Buffer-like slice) is ITS bytes only, typed array and DataView alike', () => {
    const pool = new Uint8Array([10, 11, 12, 13, 14, 15]);
    expect(bytesOf(new Uint8Array(pool.buffer, 2, 3))).toEqual([12, 13, 14]);
    expect(bytesOf(new DataView(pool.buffer, 1, 2))).toEqual([11, 12]);
    expect(bytesOf(new Uint16Array(pool.buffer, 2, 1))).toEqual([12, 13]);
  });

  it('a subclass that is honest is its bytes (a node Buffer is one)', () => {
    class Bytes extends Uint8Array {}
    expect(bytesOf(Bytes.from([4, 5]))).toEqual([4, 5]);
  });

  it('a detached buffer, and a view on one, are empty data', () => {
    const buffer = new ArrayBuffer(4);
    const view = new Uint8Array(buffer);
    // Detached by a transfer (the type lib of this tier has no `structuredClone`).
    (
      globalThis as unknown as { structuredClone: (v: unknown, o: unknown) => unknown }
    ).structuredClone(buffer, { transfer: [buffer] });
    expect(attachmentData(buffer, MAX)).toEqual({ data: new Uint8Array(0), size: 0 });
    expect(attachmentData(view, MAX)).toEqual({ data: new Uint8Array(0), size: 0 });
  });
});

describe('attachmentData: the bound, exact, in bytes', () => {
  it('binary data of exactly the bound is accepted; one byte more is refused, with its size', () => {
    expect(attachmentData(new Uint8Array(MAX), MAX)).toEqual({
      data: new Uint8Array(MAX),
      size: MAX,
    });
    expect(attachmentData(new Uint8Array(MAX + 1), MAX)).toEqual({
      refused: 'too large',
      size: MAX + 1,
    });
    expect(attachmentData(new ArrayBuffer(MAX + 1), MAX)).toEqual({
      refused: 'too large',
      size: MAX + 1,
    });
    expect(attachmentData(new DataView(new ArrayBuffer(MAX + 1)), MAX)).toEqual({
      refused: 'too large',
      size: MAX + 1,
    });
  });

  it('a string of exactly the bound in UTF-8 bytes is accepted; one byte more is refused, with its size', () => {
    expect(attachmentData('a'.repeat(MAX), MAX)).toEqual({ data: 'a'.repeat(MAX), size: MAX });
    // Fewer characters than the bound, more BYTES: 9 x 2-byte characters is 18 bytes.
    expect(attachmentData('é'.repeat(9), MAX)).toEqual({ refused: 'too large', size: 18 });
    expect(attachmentData(`${'é'.repeat(7)}ab`, MAX)).toEqual({
      data: `${'é'.repeat(7)}ab`,
      size: MAX,
    });
    expect(attachmentData(`${'é'.repeat(7)}abc`, MAX)).toEqual({
      refused: 'too large',
      size: MAX + 1,
    });
  });

  it('a string longer than the bound in CHARACTERS is refused before it is scanned (no size: it is at least that many bytes)', () => {
    expect(attachmentData('a'.repeat(MAX + 1), MAX)).toEqual({ refused: 'too large' });
  });

  it('the default bound is 64 MiB', () => {
    expect(MAX_REPORT_ATTACHMENT_BYTES).toBe(64 * 1024 * 1024);
  });
});

describe('attachmentData: hostile values are refused without being walked', () => {
  it('what is not bytes or text is refused', () => {
    for (const value of [
      undefined,
      null,
      5,
      true,
      {},
      [1, 2],
      { length: 3, 0: 1 },
      () => 1,
      Symbol('s'),
      1n,
    ]) {
      expect(attachmentData(value, MAX)).toEqual({ refused: 'not bytes' });
    }
  });

  it('an object that only CLAIMS to be a Uint8Array (its prototype) is refused, its own length and byteLength never read', () => {
    let reads = 0;
    const spoof = Object.setPrototypeOf(
      {
        get byteLength() {
          reads += 1;
          return 5;
        },
        get length() {
          reads += 1;
          return 1e7;
        },
      },
      Uint8Array.prototype,
    );
    expect(spoof instanceof Uint8Array).toBe(true);
    expect(attachmentData(spoof, MAX)).toEqual({ refused: 'not bytes' });
    expect(reads).toBe(0);
  });

  it('a real Uint8Array subclass whose length/byteLength/byteOffset/buffer LIE is its real bytes, the lying getters never read', () => {
    let reads = 0;
    class Lying extends Uint8Array {
      override get length(): number {
        reads += 1;
        return 2 ** 32 - 1;
      }
      override get byteLength(): number {
        reads += 1;
        return 2;
      }
      override get byteOffset(): number {
        reads += 1;
        return 1;
      }
      override get buffer(): ArrayBuffer {
        reads += 1;
        return new ArrayBuffer(1);
      }
    }
    const lying = new Lying(MAX + 1);
    expect(attachmentData(lying, MAX)).toEqual({ refused: 'too large', size: MAX + 1 });
    expect(attachmentData(Lying.from([1, 2, 3]), MAX)).toEqual({
      data: new Uint8Array([1, 2, 3]),
      size: 3,
    });
    expect(reads).toBe(0);
  });

  it('a DataView subclass with lying getters, and an ArrayBuffer whose byteLength lies, are their real bytes', () => {
    let reads = 0;
    class LyingView extends DataView<ArrayBuffer> {
      override get byteLength(): number {
        reads += 1;
        return 2 ** 40;
      }
    }
    class LyingBuffer extends ArrayBuffer {
      override get byteLength(): number {
        reads += 1;
        return 2 ** 40;
      }
    }
    expect(attachmentData(new LyingView(new ArrayBuffer(3)), MAX)).toEqual({
      data: new Uint8Array(3),
      size: 3,
    });
    expect(attachmentData(new LyingBuffer(2), MAX)).toEqual({ data: new Uint8Array(2), size: 2 });
    expect(reads).toBe(0);
  });

  it('a Proxy around a Uint8Array (or an ArrayBuffer) is refused: its traps are never run', () => {
    let traps = 0;
    const handler: ProxyHandler<object> = {
      get(target, key) {
        traps += 1;
        return key === 'length' ? 2 ** 32 - 1 : Reflect.get(target, key);
      },
      getPrototypeOf(target) {
        traps += 1;
        return Reflect.getPrototypeOf(target);
      },
    };
    expect(attachmentData(new Proxy(new Uint8Array(5), handler), MAX)).toEqual({
      refused: 'not bytes',
    });
    expect(attachmentData(new Proxy(new ArrayBuffer(5), handler), MAX)).toEqual({
      refused: 'not bytes',
    });
    expect(traps).toBe(0);
  });

  it('a revoked Proxy is refused, never thrown', () => {
    const { proxy, revoke } = Proxy.revocable(new Uint8Array(2), {});
    revoke();
    expect(attachmentData(proxy, MAX)).toEqual({ refused: 'not bytes' });
  });

  it('the global prototypes patched AFTER load (length, byteLength, set, slice) change nothing', () => {
    const typed = Object.getPrototypeOf(Uint8Array.prototype) as object;
    const saved = ['length', 'byteLength', 'byteOffset', 'buffer', 'set', 'slice', 'subarray'].map(
      (key) => [key, Object.getOwnPropertyDescriptor(typed, key) as PropertyDescriptor] as const,
    );
    const savedView = Object.getOwnPropertyDescriptor(
      DataView.prototype,
      'byteLength',
    ) as PropertyDescriptor;
    const savedBuffer = Object.getOwnPropertyDescriptor(
      ArrayBuffer.prototype,
      'byteLength',
    ) as PropertyDescriptor;
    // The results are checked after the prototypes are restored (the assertions themselves read `length`).
    let results: unknown[] = [];
    try {
      for (const [key] of saved) {
        Object.defineProperty(typed, key, {
          configurable: true,
          get() {
            throw new Error(`patched ${key}`);
          },
        });
      }
      Object.defineProperty(DataView.prototype, 'byteLength', {
        configurable: true,
        get: () => 1e9,
      });
      Object.defineProperty(ArrayBuffer.prototype, 'byteLength', {
        configurable: true,
        get: () => 1e9,
      });
      results = [
        attachmentData(new Uint8Array([1, 2]), MAX),
        attachmentData(new DataView(new ArrayBuffer(2)), MAX),
        attachmentData(new ArrayBuffer(2), MAX),
      ];
    } finally {
      for (const [key, descriptor] of saved) Object.defineProperty(typed, key, descriptor);
      Object.defineProperty(DataView.prototype, 'byteLength', savedView);
      Object.defineProperty(ArrayBuffer.prototype, 'byteLength', savedBuffer);
    }
    expect(results).toEqual([
      { data: new Uint8Array([1, 2]), size: 2 },
      { data: new Uint8Array(2), size: 2 },
      { data: new Uint8Array(2), size: 2 },
    ]);
  });
});

describe('byteView', () => {
  it('is a view over the SAME memory (no copy), of exactly the bytes, for every kind of binary data', () => {
    const pool = new Uint8Array([1, 2, 3, 4]);
    const view = byteView(new DataView(pool.buffer, 1, 2)) as Uint8Array;
    expect([...view]).toEqual([2, 3]);
    pool[1] = 9;
    expect(view[0]).toBe(9);
    expect([...(byteView(pool.buffer) as Uint8Array)]).toEqual([1, 9, 3, 4]);
    expect([...(byteView(new Uint16Array([0x0101])) as Uint8Array)]).toEqual([1, 1]);
  });

  it('is undefined for what is not binary data (a string, a spoof, a Proxy), never throwing', () => {
    const { proxy, revoke } = Proxy.revocable(new Uint8Array(2), {});
    revoke();
    for (const value of [
      'ab',
      Object.setPrototypeOf({}, Uint8Array.prototype),
      new Proxy(new Uint8Array(1), {}),
      proxy,
      null,
    ]) {
      expect(byteView(value)).toBeUndefined();
    }
  });
});
