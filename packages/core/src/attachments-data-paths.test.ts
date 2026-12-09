import { describe, expect, it, vi } from 'vitest';
import {
  decodeRequestFromMarker,
  encodeRequestForMarker,
  MAX_USER_ATTACHMENT_BYTES,
  reportChangeSignature,
  resolveUserAttachments,
} from './attachments';
import { createReportingRequest } from './reporting';

// Round 20: one normalisation (`attachmentData`) for every path an attachment's data takes: the application's list, the SDK's own,
// the change signature, the marker and every JSON hop (an Electron renderer's, a WebView's report).

const fixedName = (): string => 'rand';
const NOT_BYTES = 'its data is not a string, an ArrayBuffer, a typed array or a DataView';

class LyingByteLength extends Uint8Array {
  static reads = 0;
  override get byteLength(): number {
    LyingByteLength.reads += 1;
    return 1;
  }
}

describe('resolveUserAttachments reads data through the intrinsic getters and copies it once (round 20)', () => {
  it('the application may attach an ArrayBuffer, a DataView or any typed array: its bytes, COPIED, typed as binary', () => {
    const view = new Uint8Array([0, 1, 2, 3, 0]);
    const out = resolveUserAttachments(
      [
        { name: 'ab', data: new Uint8Array([4, 5]).buffer as never },
        { name: 'dv', data: new DataView(view.buffer, 1, 3) as never },
        { name: 'u16', data: new Uint16Array([0x0102]) as never },
      ],
      vi.fn(),
      fixedName,
    );
    expect(out.map((a) => [a.name, [...(a.data as Uint8Array)], a.mimeType])).toEqual([
      ['ab', [4, 5], 'application/octet-stream'],
      ['dv', [1, 2, 3], 'application/octet-stream'],
      ['u16', [...new Uint8Array(new Uint16Array([0x0102]).buffer)], 'application/octet-stream'],
    ]);
    view[1] = 9; // a later edit of the application's bytes never reaches the attachment
    expect([...(out[1]?.data as Uint8Array)]).toEqual([1, 2, 3]);
    expect(out.every((a) => Object.getPrototypeOf(a.data) === Uint8Array.prototype)).toBe(true);
  });

  it('a Uint8Array whose own byteLength lies is measured by what it holds: over 3 MB, dropped, its getter never read', () => {
    LyingByteLength.reads = 0;
    const onError = vi.fn();
    const out = resolveUserAttachments(
      [{ name: 'liar', data: new LyingByteLength(MAX_USER_ATTACHMENT_BYTES + 1) }],
      onError,
      fixedName,
    );
    expect(out).toEqual([]);
    expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
      `Report attachment "liar" dropped: ${MAX_USER_ATTACHMENT_BYTES + 1} bytes exceeds the 3 MB limit`,
    ]);
    expect(LyingByteLength.reads).toBe(0);
  });

  it('each refusal is told accurately: no name, data that is not bytes, a string with more characters than the limit has bytes', () => {
    const onError = vi.fn();
    resolveUserAttachments(
      [
        { name: '', data: 'x' },
        null,
        { name: 'num', data: 42 },
        { name: 'spoof', data: Object.setPrototypeOf({ length: 1e7 }, Uint8Array.prototype) },
        { name: 'long', data: 'x'.repeat(MAX_USER_ATTACHMENT_BYTES + 1) },
      ] as never,
      onError,
      fixedName,
    );
    expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
      'Report attachment (unnamed) is malformed (it needs a name); dropped',
      'Report attachment (unnamed) is malformed (it needs a name); dropped',
      `Report attachment "num" dropped: ${NOT_BYTES}`,
      `Report attachment "spoof" dropped: ${NOT_BYTES}`,
      `Report attachment "long" dropped: more than ${MAX_USER_ATTACHMENT_BYTES} bytes exceeds the 3 MB limit`,
    ]);
  });

  it('a field is read ONCE: name and data getters that answer differently per read send what was checked', () => {
    let nameReads = 0;
    let dataReads = 0;
    const entry = {
      get name() {
        nameReads += 1;
        return nameReads === 1 ? 'first' : '';
      },
      get data() {
        dataReads += 1;
        return dataReads === 1 ? 'checked' : new Uint8Array(MAX_USER_ATTACHMENT_BYTES * 2);
      },
    };
    const [out] = resolveUserAttachments([entry as never], vi.fn(), fixedName);
    expect(out?.name).toBe('first');
    expect(out?.data).toBe('checked');
    expect([nameReads, dataReads]).toEqual([1, 1]);
  });

  it('past the third attachment the rest are told by the count, their data never read', () => {
    let dataReads = 0;
    const fourth = {
      name: 'd',
      get data() {
        dataReads += 1;
        return 'x';
      },
    };
    const onError = vi.fn();
    const out = resolveUserAttachments(
      [{ name: 'a', data: 'x' }, { name: 'b', data: 'x' }, { name: 'c', data: 'x' }, fourth],
      onError,
      fixedName,
    );
    expect(out).toHaveLength(3);
    expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
      'Report attachment "d" dropped: at most 3 attachments per report',
    ]);
    expect(dataReads).toBe(0);
  });
});

describe('the marker and every JSON hop carry the bytes assembly sends (round 20)', () => {
  const hop = (attachments: unknown[]) => {
    const request = createReportingRequest({ source: { type: 'code_upload' } });
    Object.assign(request.report, { attachments, userAttachments: attachments });
    const onError = vi.fn();
    const encoded = JSON.parse(JSON.stringify(encodeRequestForMarker(request)));
    const decoded = decodeRequestFromMarker(encoded, onError);
    return {
      encoded: encoded.report.attachments as unknown[],
      decoded: decoded.report.attachments as Array<{ name: string; data: unknown }>,
      users: decoded.report.userAttachments as Array<{ name: string; data: unknown }>,
      told: onError.mock.calls.map(([e]) => (e as Error).message),
    };
  };

  it('an ArrayBuffer, a DataView, a Uint16Array and an offset view cross as base64 of their bytes, decoded to the same bytes', () => {
    const { encoded, decoded, users, told } = hop([
      { name: 'ab', data: new Uint8Array([1, 2]).buffer },
      { name: 'dv', data: new DataView(new Uint8Array([0, 3, 4]).buffer, 1) },
      { name: 'u16', data: new Uint16Array([0x0605]) },
      { name: 'off', data: new Uint8Array([7, 8, 9]).subarray(1) },
      { name: 'text', data: 'héllo' },
    ]);
    expect(encoded).toEqual([
      { name: 'ab', data: '', dataBase64: 'AQI=' },
      { name: 'dv', data: '', dataBase64: 'AwQ=' },
      { name: 'u16', data: '', dataBase64: 'BQY=' },
      { name: 'off', data: '', dataBase64: 'CAk=' },
      { name: 'text', data: 'héllo' },
    ]);
    const bytes = (list: Array<{ data: unknown }>) =>
      list.map((a) => (typeof a.data === 'string' ? a.data : [...(a.data as Uint8Array)]));
    const expected = [[1, 2], [3, 4], [5, 6], [8, 9], 'héllo'];
    expect(bytes(decoded)).toEqual(expected);
    expect(bytes(users)).toEqual(expected);
    expect(told).toEqual([]);
  });

  it('data assembly would refuse crosses as its refusal, is told on the far side once per entry, and dropped there', () => {
    const { encoded, decoded, told } = hop([
      { name: 'spoof', data: Object.setPrototypeOf({ length: 1e7 }, Uint8Array.prototype) },
      { name: 'num', data: 5 },
      { name: 'nul', data: null },
      { name: 'ok', data: 'y' },
    ]);
    expect(encoded).toEqual([
      { name: 'spoof', dataRefused: 'not bytes' },
      { name: 'num', dataRefused: 'not bytes' },
      { name: 'nul', dataRefused: 'not bytes' },
      { name: 'ok', data: 'y' },
    ]);
    expect(decoded).toEqual([{ name: 'ok', data: 'y' }]);
    const each = [
      `Recovered attachment "spoof" dropped: ${NOT_BYTES}`,
      `Recovered attachment "num" dropped: ${NOT_BYTES}`,
      `Recovered attachment "nul" dropped: ${NOT_BYTES}`,
    ];
    expect(told).toEqual([...each, ...each]); // the userAttachments list, then the SDK's
  });

  it('data over 64 MiB crosses as "too large" (never encoded), told as such on the far side', () => {
    const { encoded, told } = hop([{ name: 'big', data: new Uint8Array(64 * 1024 * 1024 + 1) }]);
    expect(encoded).toEqual([{ name: 'big', dataRefused: 'too large' }]);
    expect(told[0]).toBe('Recovered attachment "big" dropped: its data is over 67108864 bytes');
  });

  it('absent and unreadable data stay absent; a refusal the far side does not know (a damaged marker) is told as not bytes', () => {
    const request = createReportingRequest({ source: { type: 'code_upload' } });
    const unreadable = Object.defineProperty({ name: 'g' }, 'data', {
      enumerable: true,
      get() {
        throw new Error('trap');
      },
    });
    Object.assign(request.report, { attachments: [{ name: 'none' }, unreadable] });
    expect(
      (encodeRequestForMarker(request).report as unknown as { attachments: unknown }).attachments,
    ).toEqual([{ name: 'none' }, { name: 'g' }]);
    const onError = vi.fn();
    const damaged = createReportingRequest({ source: { type: 'code_upload' } });
    Object.assign(damaged.report, { attachments: [{ name: 'x', dataRefused: 42 }] });
    expect(decodeRequestFromMarker(damaged, onError).report.attachments).toEqual([]);
    expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
      `Recovered attachment "x" dropped: ${NOT_BYTES}`,
    ]);
  });
});

describe('the change signature hashes the real bytes (round 20)', () => {
  it('a lying byteLength is never asked, and an edit of an ArrayBuffer is a change', () => {
    LyingByteLength.reads = 0;
    const buffer = new Uint8Array([1, 2, 3]).buffer;
    const request = createReportingRequest({ source: { type: 'error' } });
    Object.assign(request.report, {
      attachments: [
        { name: 'b', data: buffer },
        { name: 'l', data: LyingByteLength.from([1, 2]) },
      ],
    });
    const before = reportChangeSignature(request) as string;
    new Uint8Array(buffer)[2] = 4;
    expect(reportChangeSignature(request)).not.toBe(before);
    expect(JSON.parse(before)[10]).toEqual([
      ['b', expect.stringMatching(/^3:/)],
      ['l', expect.stringMatching(/^2:/)],
    ]);
    expect(LyingByteLength.reads).toBe(0);
  });
});
