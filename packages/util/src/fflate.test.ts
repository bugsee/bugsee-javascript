import { describe, expect, it } from 'vitest';
import {
  gunzipSync,
  gzipSync,
  strFromU8,
  strToU8,
  unzipSync,
  Zip,
  ZipDeflate,
  ZipPassThrough,
  zipSync,
} from './fflate';

// Integration test across the @bugsee/util -> fflate boundary: the round-trips
// fail if any re-exported binding is wrong or missing.
describe('fflate re-export', () => {
  it('round-trips gzip', () => {
    const data = strToU8('hello bugsee');
    expect(strFromU8(gunzipSync(gzipSync(data)))).toBe('hello bugsee');
  });

  it('round-trips a zip archive', () => {
    const zipped = zipSync({ 'a.txt': strToU8('content') });
    const out = unzipSync(zipped);
    expect(strFromU8(out['a.txt'] ?? new Uint8Array())).toBe('content');
  });
});

describe('streaming zip (the export path depends on this fflate behaviour)', () => {
  it('accepts pushes to several members in INTERLEAVED order and still writes a valid archive', async () => {
    const chunks: Uint8Array[] = [];
    // fflate >= 0.8.4 hands a finished member's successor over on a microtask, so the archive is complete only when the
    // `final` chunk arrives (not when `end()` returns). The export path awaits exactly that signal.
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const done = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const zip = new Zip((error, data, final) => {
      if (error) {
        fail(error);
        return;
      }
      chunks.push(data);
      if (final) finish();
    });
    const a = new ZipDeflate('a.json');
    const b = new ZipDeflate('b.json');
    zip.add(a);
    zip.add(b);
    b.push(strToU8('B1'), false); // the later member is pushed first
    a.push(strToU8('A1'), false);
    b.push(strToU8('B2'), true);
    a.push(strToU8('A2'), true);
    zip.end();
    await done;
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    const files = unzipSync(out);
    expect(strFromU8(files['a.json'] as Uint8Array)).toBe('A1A2');
    expect(strFromU8(files['b.json'] as Uint8Array)).toBe('B1B2');
  });
});

describe('streaming zip, stored members (already-compressed data must not be deflated again)', () => {
  it('writes a ZipPassThrough member with the STORE method (0) next to a deflated one, both readable', async () => {
    const chunks: Uint8Array[] = [];
    // fflate >= 0.8.4 hands the next member over on a microtask: the archive is complete only at the `final` chunk.
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const done = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const zip = new Zip((error, data, final) => {
      if (error) {
        fail(error);
        return;
      }
      chunks.push(data);
      if (final) finish();
    });
    const stored = new ZipPassThrough('s.bin');
    const deflated = new ZipDeflate('d.json');
    zip.add(stored);
    zip.add(deflated);
    const payload = gzipSync(strToU8('x'.repeat(5000)));
    stored.push(payload.subarray(0, 10), false);
    stored.push(payload.subarray(10), true);
    deflated.push(strToU8('{}'), true);
    zip.end();
    await done;
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    const files = unzipSync(out);
    expect(files['s.bin']).toEqual(payload);
    expect(strFromU8(files['d.json'] as Uint8Array)).toBe('{}');
    // The central directory records the method per member: stored = 0, deflate = 8.
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    const methods: Record<string, number> = {};
    for (let i = out.length - 22; i >= 0; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        let p = view.getUint32(i + 16, true);
        for (let n = view.getUint16(i + 10, true); n > 0; n--) {
          const nameLen = view.getUint16(p + 28, true);
          const name = strFromU8(out.subarray(p + 46, p + 46 + nameLen));
          methods[name] = view.getUint16(p + 10, true);
          p += 46 + nameLen + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
        }
        break;
      }
    }
    expect(methods).toEqual({ 's.bin': 0, 'd.json': 8 });
  });
});
