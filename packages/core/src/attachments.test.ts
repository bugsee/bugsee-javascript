import { describe, expect, it, vi } from 'vitest';
import { MAX_REPORT_ATTACHMENT_BYTES } from './attachment-data';
import {
  addReportAttachment,
  decodeRequestFromMarker,
  encodeRequestForMarker,
  limitAttachmentsForMarker,
  MAX_USER_ATTACHMENT_BYTES,
  MAX_USER_ATTACHMENTS,
  normalizeReportAttachments,
  reportChangeSignature,
  resolveUserAttachments,
  sanitizeAttachmentFileName,
  signatureHasOverLimit,
} from './attachments';
import { buildReportMembers } from './bundle-assembler';
import { createReportingRequest, MAX_REPORT_LIST } from './reporting';

const fixedName = (): string => 'rand';

describe('limits', () => {
  it('match iOS: 3 attachments of 3 MB', () => {
    expect(MAX_USER_ATTACHMENTS).toBe(3);
    expect(MAX_USER_ATTACHMENT_BYTES).toBe(3 * 1024 * 1024);
  });
});

describe('sanitizeAttachmentFileName', () => {
  it.each([
    ['report.txt', 'report.txt'],
    ['../../etc/passwd', 'passwd'],
    ['..\\..\\win\\system.ini', 'system.ini'],
    ['/abs/path/a.log', 'a.log'],
    ['a\u0000b\nc.txt', 'abc.txt'],
    ['..', 'attachment'],
    ['.', 'attachment'],
    ['', 'attachment'],
    ['dir/', 'attachment'],
    ['   ', 'attachment'],
  ])('%j -> %j', (input, expected) => {
    expect(sanitizeAttachmentFileName(input)).toBe(expected);
  });

  it('caps the length at 128 characters', () => {
    expect(sanitizeAttachmentFileName('a'.repeat(300))).toHaveLength(128);
  });
});

describe('resolveUserAttachments', () => {
  it('returns [] for undefined input', () => {
    expect(resolveUserAttachments(undefined, vi.fn(), fixedName)).toEqual([]);
  });

  it('returns [] for null input, silently (null is absent)', () => {
    const onError = vi.fn();
    expect(resolveUserAttachments(null as never, onError, fixedName)).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('resolves bytes and strings with defaults and a namespaced bundle file name', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const out = resolveUserAttachments(
      [
        { name: 'blob', data: bytes },
        { name: 'note', data: 'héllo', mimeType: 'text/markdown', fileName: 'n.md' },
        { name: 'text', data: 'x' },
      ],
      vi.fn(),
      (() => {
        let n = 0;
        return () => {
          n += 1;
          return `r${n}`;
        };
      })(),
    );
    expect(out).toEqual([
      {
        bundleName: 'r1.attachment.bgsfile',
        name: 'blob',
        mimeType: 'application/octet-stream',
        fileName: 'blob',
        data: bytes,
      },
      {
        bundleName: 'r2.attachment.bgsfile',
        name: 'note',
        mimeType: 'text/markdown',
        fileName: 'n.md',
        data: 'héllo',
      },
      {
        bundleName: 'r3.attachment.bgsfile',
        name: 'text',
        mimeType: 'text/plain',
        fileName: 'text',
        data: 'x',
      },
    ]);
  });

  it('sanitizes a traversal fileName and derives it from the name when absent', () => {
    const [a, b] = resolveUserAttachments(
      [
        { name: 'a', data: 'x', fileName: '../../evil.sh' },
        { name: '../b.txt', data: 'x' },
      ],
      vi.fn(),
      fixedName,
    );
    expect(a?.fileName).toBe('evil.sh');
    expect(b?.fileName).toBe('b.txt');
    expect(a?.bundleName).not.toContain('/');
  });

  it('drops attachments past the third and reports each', () => {
    const onError = vi.fn();
    const inputs = [1, 2, 3, 4, 5].map((n) => ({ name: `f${n}`, data: 'x' }));
    const out = resolveUserAttachments(inputs, onError, fixedName);
    expect(out.map((a) => a.name)).toEqual(['f1', 'f2', 'f3']);
    expect(onError).toHaveBeenCalledTimes(2);
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/f4/);
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/at most 3/);
  });

  it('drops an oversize attachment (bytes and utf-8 strings) without counting it against the budget', () => {
    const onError = vi.fn();
    const out = resolveUserAttachments(
      [
        { name: 'big', data: new Uint8Array(MAX_USER_ATTACHMENT_BYTES + 1) },
        { name: 'bigstr', data: '€'.repeat(MAX_USER_ATTACHMENT_BYTES / 3 + 1) },
        { name: 'exact', data: new Uint8Array(MAX_USER_ATTACHMENT_BYTES) },
        { name: 'ok', data: 'x' },
      ],
      onError,
      fixedName,
    );
    expect(out.map((a) => a.name)).toEqual(['exact', 'ok']);
    expect(onError).toHaveBeenCalledTimes(2);
    expect((onError.mock.calls[0]?.[0] as Error).message).toMatch(/big.*3 MB/);
  });

  it('drops malformed entries and reports them', () => {
    const onError = vi.fn();
    const bad = [
      null,
      'str',
      { name: '', data: 'x' },
      { name: 5, data: 'x' },
      { name: 'nodata' },
      { name: 'num', data: 42 },
    ] as never;
    expect(resolveUserAttachments(bad, onError, fixedName)).toEqual([]);
    expect(onError).toHaveBeenCalledTimes(6);
  });

  it('reports a non-array input and attaches nothing', () => {
    const onError = vi.fn();
    expect(resolveUserAttachments('nope' as never, onError, fixedName)).toEqual([]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('uses a random 20-char default bundle name per attachment', () => {
    const [a, b] = resolveUserAttachments(
      [
        { name: 'a', data: 'x' },
        { name: 'b', data: 'x' },
      ],
      vi.fn(),
    );
    expect(a?.bundleName).toMatch(/^[a-z0-9]{20}\.attachment\.bgsfile$/);
    expect(a?.bundleName).not.toBe(b?.bundleName);
  });

  it('never lets two attachments share a bundle name even if the generator repeats', () => {
    const out = resolveUserAttachments(
      [
        { name: 'a', data: 'x' },
        { name: 'b', data: 'x' },
      ],
      vi.fn(),
      fixedName,
    );
    expect(new Set(out.map((a) => a.bundleName)).size).toBe(2);
  });
});

describe('addReportAttachment', () => {
  it('appends to the report without replacing earlier ones', () => {
    const { report } = createReportingRequest({ source: { type: 'code_upload' } });
    addReportAttachment(report, { name: 'a', data: 'x' });
    addReportAttachment(report, { name: 'b', data: 'y' });
    expect(report.userAttachments?.map((a) => a.name)).toEqual(['a', 'b']);
  });
});

describe('resolveUserAttachments hardening', () => {
  it('a list of up to MAX_REPORT_LIST entries is resolved; a longer one is none, told, and its entries never read', () => {
    const onError = vi.fn();
    const within = Array.from({ length: MAX_REPORT_LIST }, () => ({ name: 'x', data: 'y' }));
    expect(resolveUserAttachments(within, onError, fixedName).length).toBeGreaterThan(0);
    expect(onError.mock.calls.flat().map(String).join()).not.toMatch(/longer than/);
    onError.mockClear();
    const over = new Array(MAX_REPORT_LIST + 1);
    Object.defineProperty(over, 0, {
      get: () => {
        throw new Error('read an entry');
      },
    });
    expect(resolveUserAttachments(over, onError, fixedName)).toEqual([]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toContain(
      `Report attachments is longer than ${MAX_REPORT_LIST} entries: none were attached`,
    );
  });
  it('drops a non-string fileName / mimeType, keeps the attachment, and reports each', () => {
    const onError = vi.fn();
    const out = resolveUserAttachments(
      [{ name: 'x', data: 'y', fileName: 42, mimeType: {} } as never],
      onError,
      fixedName,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ name: 'x', fileName: 'x', mimeType: 'text/plain' });
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('never lets one hostile attachment lose the others (throwing getter)', () => {
    const onError = vi.fn();
    const hostile = {
      get name(): string {
        throw new Error('boom');
      },
      data: 'y',
    };
    const out = resolveUserAttachments(
      [hostile as never, { name: 'ok', data: 'z' }],
      onError,
      fixedName,
    );
    expect(out.map((a) => a.name)).toEqual(['ok']);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  // Round 21: the thrown Error's own `message` getter threw out of the catch that told about it, and the whole report was lost.
  it('drops only the entry whose getter throws an Error with a throwing message, told once', () => {
    const onError = vi.fn();
    const evil = Object.create(Error.prototype, {
      message: {
        get() {
          throw new Error('inner');
        },
      },
    });
    const hostile = {
      get name(): string {
        throw evil;
      },
      data: 'y',
    };
    const out = resolveUserAttachments(
      [hostile as never, { name: 'ok', data: 'z' }],
      onError,
      fixedName,
    );
    expect(out.map((a) => a.name)).toEqual(['ok']);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toBe(
      'Error: Report attachment (unreadable) dropped: unreadable',
    );
  });

  it('bounds the message of what a getter threw', () => {
    const onError = vi.fn();
    const hostile = {
      get name(): string {
        throw new Error('m'.repeat(5_000_000));
      },
      data: 'y',
    };
    expect(resolveUserAttachments([hostile as never], onError, fixedName)).toEqual([]);
    const text = (onError.mock.calls[0]?.[0] as Error).message;
    expect(text.length).toBeLessThan(1024 + 100);
    expect(text.endsWith('… [truncated]')).toBe(true);
  });

  // Round 21: a 10 M-character name reached manifest.json twice (the entry's `name` and `attrs.name`), and a 10 M-character mimeType
  // once. A name is a display label: cut like every other free text (1,024 characters, ending in the marker), silently. A mimeType
  // that long is not a media type (RFC 6838 caps one at 127 + 1 + 127): ignored like a non-string one, told, the default sent.
  it('cuts a long name to 1,024 characters ending in the marker, and the download name derived from it', () => {
    const onError = vi.fn();
    const [out] = resolveUserAttachments(
      [{ name: `${'n'.repeat(10_000_000)}`, data: 'x' }],
      onError,
      fixedName,
    );
    expect(out?.name).toHaveLength(1024);
    expect(out?.name.endsWith('… [truncated]')).toBe(true);
    expect(out?.fileName).toBe('n'.repeat(128));
    expect(onError).not.toHaveBeenCalled();
    const [kept] = resolveUserAttachments(
      [{ name: 'k'.repeat(1024), data: 'x' }],
      onError,
      fixedName,
    );
    expect(kept?.name).toBe('k'.repeat(1024));
  });

  it('quotes a long name bounded in what it tells', () => {
    const onError = vi.fn();
    resolveUserAttachments([{ name: 'n'.repeat(5_000_000), data: '' }], onError, fixedName);
    const text = (onError.mock.calls[0]?.[0] as Error).message;
    expect(text.length).toBeLessThan(1024 + 100);
    expect(text).toMatch(/^Report attachment "n+… \[truncated\]" dropped: it has no data$/);
  });

  it('labels an attachment that a later getter breaks by its bounded name', () => {
    const onError = vi.fn();
    const hostile = {
      name: 'n'.repeat(5_000_000),
      get data(): string {
        throw new Error('data getter');
      },
    };
    expect(resolveUserAttachments([hostile as never], onError, fixedName)).toEqual([]);
    const text = (onError.mock.calls[0]?.[0] as Error).message;
    expect(text.length).toBeLessThan(1024 + 100);
    expect(text).toMatch(/^Report attachment "n+… \[truncated\]" dropped: data getter$/);
  });

  it('ignores a mimeType longer than 255 characters, told, and sends the default; one at the bound is kept', () => {
    const onError = vi.fn();
    const [out] = resolveUserAttachments(
      [{ name: 'a', data: 'x', mimeType: 'm'.repeat(10_000_000) }],
      onError,
      fixedName,
    );
    expect(out?.mimeType).toBe('text/plain');
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'Report attachment "a": ignoring a mimeType longer than 255 characters',
    );
    const atBound = `${'t'.repeat(127)}/${'s'.repeat(127)}`;
    const [kept] = resolveUserAttachments(
      [{ name: 'a', data: 'x', mimeType: atBound }],
      onError,
      fixedName,
    );
    expect(kept?.mimeType).toBe(atBound);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('reports an attachment that throws a non-Error as unreadable', () => {
    const onError = vi.fn();
    const hostile = {
      get name(): string {
        throw 'plain string';
      },
      data: 'y',
    };
    expect(resolveUserAttachments([hostile as never], onError, fixedName)).toEqual([]);
    expect(String(onError.mock.calls[0]?.[0])).toContain('unreadable');
  });

  it('names a hostile attachment (3rd+ getter call) as unreadable even when labelling it throws', () => {
    const onError = vi.fn();
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('trap');
        },
      },
    );
    expect(resolveUserAttachments([hostile as never], onError, fixedName)).toEqual([]);
    expect(String(onError.mock.calls[0]?.[0])).toContain('(unreadable)');
  });

  it('drops empty data (iOS parity) and reports it', () => {
    const onError = vi.fn();
    const out = resolveUserAttachments(
      [
        { name: 'a', data: '' },
        { name: 'b', data: new Uint8Array(0) },
        { name: 'c', data: 'x' },
      ],
      onError,
      fixedName,
    );
    expect(out.map((a) => a.name)).toEqual(['c']);
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('strips bidi override characters from the file name', () => {
    expect(sanitizeAttachmentFileName('a\u202Etxt.exe\u2066\u200F')).toBe('atxt.exe');
  });

  it('does not split a surrogate pair at the 128-character cut', () => {
    const name = `${'a'.repeat(127)}\u{1F600}`;
    const cut = sanitizeAttachmentFileName(name);
    expect(cut).toBe('a'.repeat(127));
  });
});

describe('normalizeReportAttachments + marker round trip', () => {
  const binary = new Uint8Array([0, 1, 2, 254, 255]);

  it('applies the limits to the report in place, once, at submit time', () => {
    const onError = vi.fn();
    const request = createReportingRequest({
      source: { type: 'code_upload' },
      userAttachments: [
        { name: 'a', data: 'x' },
        { name: 'b', data: 'y' },
        { name: 'c', data: 'z' },
        { name: 'd', data: 'w' },
      ],
    });
    normalizeReportAttachments(request.report, onError);
    expect(request.report.userAttachments?.map((a) => a.name)).toEqual(['a', 'b', 'c']);
    expect(request.report.userAttachments?.[0]).toEqual({
      name: 'a',
      data: 'x',
      mimeType: 'text/plain',
      fileName: 'a',
    });
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('leaves a report without attachments untouched', () => {
    const request = createReportingRequest({ source: { type: 'code_upload' } });
    normalizeReportAttachments(request.report, vi.fn());
    expect(request.report.userAttachments).toBeUndefined();
  });

  it('round-trips binary data through JSON as base64', () => {
    const request = createReportingRequest({
      source: { type: 'code_upload' },
      userAttachments: [
        { name: 'bin', data: binary, mimeType: 'application/x-test', fileName: 'b.bin' },
        { name: 'txt', data: 'héllo' },
      ],
    });
    normalizeReportAttachments(request.report, vi.fn());
    const wire = JSON.stringify(encodeRequestForMarker(request));
    expect(wire.length).toBeLessThan(600); // base64, not {"0":..} per byte
    const back = decodeRequestFromMarker(JSON.parse(wire), vi.fn());
    const [bin, txt] = back.report.userAttachments as { data: unknown }[];
    expect(bin?.data).toBeInstanceOf(Uint8Array);
    expect(Array.from(bin?.data as Uint8Array)).toEqual(Array.from(binary));
    expect(txt?.data).toBe('héllo');
    expect(back.report.userAttachments?.[0]).toMatchObject({
      name: 'bin',
      mimeType: 'application/x-test',
      fileName: 'b.bin',
    });
    // the live request is not mutated by encoding
    expect(request.report.userAttachments?.[0]?.data).toBeInstanceOf(Uint8Array);
  });

  // Round 22: the encoder read an attachment's `data` once for itself and again while listing the attachment's other fields (only to
  // drop it there). A getter ran twice: work done twice, and a getter that answers differently could be read as two values.
  it('reads each field of an attachment ONCE (a counting getter on data and on name)', () => {
    const reads: Record<string, number> = { data: 0, name: 0, dataBase64: 0, dataRefused: 0 };
    const attachment = {};
    for (const [key, value] of [
      ['data', 'payload'],
      ['name', 'n'],
      ['dataBase64', 'QUFB'],
      ['dataRefused', 'no'],
    ] as const) {
      Object.defineProperty(attachment, key, {
        enumerable: true,
        get() {
          reads[key] = (reads[key] ?? 0) + 1;
          return value;
        },
      });
    }
    const request = createReportingRequest({ source: { type: 'code_upload' } });
    (request.report as unknown as { userAttachments: unknown[] }).userAttachments = [attachment];
    const encoded = encodeRequestForMarker(request);
    expect(reads).toEqual({ data: 1, name: 1, dataBase64: 0, dataRefused: 0 });
    expect(encoded.report.userAttachments).toEqual([{ name: 'n', data: 'payload' }]);
  });

  it('carries an SDK-internal binary attachment (a native-crash .dmp) across the JSON hop, with no user attachments', () => {
    const dmp = new Uint8Array([77, 68, 77, 80, 0, 255]);
    const request = createReportingRequest({
      source: { type: 'crash' },
      attachments: [
        { name: 'crash.dmp', data: dmp },
        { name: 'note.txt', data: 'text' },
      ],
    });
    const wire = JSON.stringify(encodeRequestForMarker(request));
    expect(wire).not.toContain('"0":77');
    const onError = vi.fn();
    const back = decodeRequestFromMarker(JSON.parse(wire), onError);
    expect(back.report.attachments?.[0]).toEqual({ name: 'crash.dmp', data: dmp });
    expect(back.report.attachments?.[1]).toEqual({ name: 'note.txt', data: 'text' });
    expect(onError).not.toHaveBeenCalled();
  });

  // Round 21: the encoder copied the caller's OWN `dataRefused` / `dataBase64` fields beside the ones it writes. After a JSON hop a stray
  // `dataRefused` dropped a legitimate attachment, and a stray `dataBase64` replaced its data. The encoder's field names are its own.
  it('never carries the caller’s own dataRefused / dataBase64 across a JSON hop: what is sent is the real data', () => {
    const request = createReportingRequest({ source: { type: 'crash' } });
    request.report.userAttachments = [
      { name: 'a', data: 'hello', dataRefused: 'x' } as never,
      { name: 'b', data: new Uint8Array([1, 2]), dataBase64: 'AAAA' } as never,
      { name: 'c', data: 'plain', dataBase64: 'AQID' } as never,
      { name: 'd', data: 'kept', dataRefused: undefined, dataBase64: null } as never,
    ];
    request.report.attachments = [
      { name: 'x.dmp', data: new Uint8Array([7]), dataBase64: 'AAAA', dataRefused: 'x' } as never,
    ];
    const encoded = JSON.parse(JSON.stringify(encodeRequestForMarker(request)));
    expect(encoded.report.userAttachments).toEqual([
      { name: 'a', data: 'hello' },
      { name: 'b', data: '', dataBase64: 'AQI=' },
      { name: 'c', data: 'plain' },
      { name: 'd', data: 'kept' },
    ]);
    const onError = vi.fn();
    const back = decodeRequestFromMarker(encoded, onError);
    expect(onError).not.toHaveBeenCalled();
    expect(
      back.report.userAttachments?.map((a) => [
        a.name,
        a.data instanceof Uint8Array ? Array.from(a.data) : a.data,
      ]),
    ).toEqual([
      ['a', 'hello'],
      ['b', [1, 2]],
      ['c', 'plain'],
      ['d', 'kept'],
    ]);
    expect(back.report.attachments?.map((a) => Array.from(a.data as Uint8Array))).toEqual([[7]]);
    // And what assembly sends from the decoded request: each attachment with its own data (the fourth user one is over the limit of 3).
    const members = buildReportMembers(back.report, { onError } as never, []);
    const sent = members.typedFiles.map((f) =>
      typeof f.data === 'string' ? f.data : Array.from(f.data as Uint8Array),
    );
    expect(sent).toEqual([[7], 'hello', [1, 2], 'plain']);
    expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
      'Report attachment "d" dropped: at most 3 attachments per report',
    ]);
  });

  it('decoding survives hostile lists: a non-list, null / primitive elements are dropped, the rest kept', () => {
    const onError = vi.fn();
    const request = {
      source: { type: 'crash' },
      report: {
        userAttachments: [null, 7, { name: 'ok', data: 'x' }],
        attachments: 'nope',
      },
    } as never;
    const back = decodeRequestFromMarker(request, onError);
    expect(back.report.userAttachments).toEqual([{ name: 'ok', data: 'x' }]);
    expect(back.report.attachments).toEqual([]);
    expect(onError).toHaveBeenCalledTimes(3);
  });

  // JSON's absent: a null list is no list, silently, in every reader (a forwarded renderer report, a recovery marker).
  it.each([
    ['both null', { userAttachments: null, attachments: null }],
    ['user null', { userAttachments: null }],
    ['sdk null', { attachments: null }],
  ])('a null attachment list is absent (%s): no throw, no diagnostic, the request itself', (_, lists) => {
    const request = createReportingRequest({ source: { type: 'code_upload' } });
    Object.assign(request.report, lists);
    const onError = vi.fn();
    expect(encodeRequestForMarker(request)).toEqual(JSON.parse(JSON.stringify(request)));
    expect(decodeRequestFromMarker(request, onError)).toBe(request);
    expect(limitAttachmentsForMarker(request)).toBe(request);
    normalizeReportAttachments(request.report, onError);
    expect(request.report.userAttachments ?? null).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    ['userAttachments', 'attachments'],
    ['attachments', 'userAttachments'],
  ] as const)('a null list beside a real one (%s real): only the real one is encoded and decoded', (real, nulled) => {
    const request = createReportingRequest({
      source: { type: 'code_upload' },
      [real]: [{ name: 'u', data: new Uint8Array([1]) }],
    });
    Object.assign(request.report, { [nulled]: null });
    const onError = vi.fn();
    const encoded = JSON.parse(JSON.stringify(encodeRequestForMarker(request)));
    expect(encoded.report[nulled]).toBeNull();
    const back = decodeRequestFromMarker(encoded, onError);
    expect(back.report[real]?.[0]?.data).toEqual(new Uint8Array([1]));
    expect(back.report[nulled]).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it('encodes a request with no attachments as its plain JSON copy, never the request itself', () => {
    const request = createReportingRequest({ source: { type: 'code_upload' } });
    const encoded = encodeRequestForMarker(request);
    expect(encoded).toEqual(JSON.parse(JSON.stringify(request)));
    expect(encoded).not.toBe(request);
    expect(encoded.report).not.toBe(request.report);
    expect(encoded.source).not.toBe(request.source);
    expect(decodeRequestFromMarker(request, vi.fn())).toBe(request);
  });

  // Round 14: the marker is JSON. A value a handler left that JSON cannot hold (a cycle, a BigInt, a throwing toJSON or getter) made
  // the marker write throw, and the marker written BEFORE the handler, with what it had scrubbed, stayed on disk to be uploaded on the
  // next launch. The encoding is TOLERANT: it never throws, and holds what assembly would send.
  describe('tolerant encoding', () => {
    const seeded = () =>
      createReportingRequest({
        source: { type: 'error', mechanism: 'uncaught', origin: 'o' },
        id: 'r1',
        summary: '[R]',
        crash: {
          exception_type: 'error',
          ndkCrash: false,
          handled: false,
          exception: { name: 'E', reason: 'SECRET', frames: [{ trace: 'at f', user: true }] },
        },
      });

    it('a crash that cannot be serialised is the stripped crash assembly sends', () => {
      const request = seeded();
      (request.report.crash as unknown as Record<string, unknown>).fiber = request.report.crash;
      const encoded = encodeRequestForMarker(request);
      expect(encoded.report.crash).toEqual({
        exception_type: 'error',
        ndkCrash: false,
        handled: false,
        exception: { name: 'E', frames: [{ trace: 'at f', user: true }] },
      });
      expect(JSON.stringify(encoded)).not.toContain('SECRET');
    });

    it('a crash whose parts do not fit is fitted, silently; one that cannot be sent is left out', () => {
      const request = seeded();
      (request.report.crash as unknown as Record<string, unknown>).exception = {
        name: 'E',
        frames: 'x',
      };
      expect(encodeRequestForMarker(request).report.crash).toEqual({
        exception_type: 'error',
        ndkCrash: false,
        handled: false,
        exception: { name: 'E', frames: [] },
      });
      (request.report.crash as unknown as Record<string, unknown>).exception = '[REDACTED]';
      expect(encodeRequestForMarker(request).report).not.toHaveProperty('crash');
      (request.report as unknown as Record<string, unknown>).crash = 'x';
      expect(encodeRequestForMarker(request).report.crash).toBe('x'); // not an object: kept, for assembly to tell
    });

    it('a value JSON cannot hold is left out where it sits; the rest is kept', () => {
      const request = seeded();
      const cyclic: Record<string, unknown> = { keep: 1 };
      cyclic.self = cyclic;
      Object.assign(request.report, {
        attributes: { big: BigInt(1), ok: 'yes' },
        labels: ['a', BigInt(2), () => 1, Symbol('s'), undefined, Number.NaN],
        extra: cyclic,
        when: new Date(0),
        part: {
          toJSON: () => {
            throw new Error('tj');
          },
          ok: 1,
        },
        nested: { deeper: { fn: () => 1, value: 'v', inf: Number.POSITIVE_INFINITY } },
      });
      Object.defineProperty(request.report, 'hostile', {
        enumerable: true,
        get: () => {
          throw new Error('getter');
        },
      });
      const encoded = encodeRequestForMarker(request).report as unknown as Record<string, unknown>;
      expect(encoded.attributes).toEqual({ ok: 'yes' });
      expect(encoded.labels).toEqual(['a', null, null, null, null, null]);
      expect(encoded.extra).toEqual({ keep: 1 });
      expect(encoded.when).toBe('1970-01-01T00:00:00.000Z');
      expect(encoded).not.toHaveProperty('part');
      expect(encoded).not.toHaveProperty('hostile');
      expect(encoded.nested).toEqual({ deeper: { value: 'v', inf: null } });
      expect(() => JSON.stringify(encoded)).not.toThrow();
    });

    it("never runs the report's, the source's or the request's own toJSON: their fields are what is kept", () => {
      const request = seeded();
      Object.assign(request.report, { toJSON: () => ({ summary: 'TOJSON' }) });
      Object.assign(request.source, { toJSON: () => ({ type: 'TOJSON' }) });
      Object.assign(request, { toJSON: () => ({ id: 'TOJSON' }) });
      const encoded = encodeRequestForMarker(request);
      expect(encoded.report.summary).toBe('[R]');
      expect(encoded.source).toEqual({ type: 'error', mechanism: 'uncaught', origin: 'o' });
      expect(encoded.id).toBe('r1');
      expect(JSON.stringify(encoded)).not.toContain('TOJSON');
    });

    it('a value nested deeper than 64 levels is left out', () => {
      const request = seeded();
      let deep: Record<string, unknown> = { leaf: 'x' };
      for (let i = 0; i < 70; i += 1) deep = { d: deep };
      Object.assign(request.report, { deep });
      const text = JSON.stringify(encodeRequestForMarker(request));
      expect(text).not.toContain('leaf');
      expect(text).toContain('"d":{');
    });

    it('never throws on a request whose parts cannot be read', () => {
      const trap = new Proxy(
        {},
        {
          get: () => {
            throw new Error('trap');
          },
          ownKeys: () => {
            throw new Error('keys');
          },
        },
      );
      expect(encodeRequestForMarker({ id: 'r', source: trap, report: trap } as never)).toEqual({
        id: 'r',
        source: {},
        report: {},
      });
      expect(encodeRequestForMarker(trap as never)).toEqual({});
      expect(encodeRequestForMarker({ source: 5, report: 'x', id: BigInt(1) } as never)).toEqual({
        source: 5,
        report: 'x',
      });
    });

    it('an attachment list that is not a list, and entries that are not objects, are kept as JSON holds them', () => {
      const request = seeded();
      Object.assign(request.report, {
        userAttachments: 'x',
        attachments: [5, null, { name: 'a', data: new Uint8Array([1]) }],
      });
      const encoded = encodeRequestForMarker(request).report as unknown as Record<string, unknown>;
      expect(encoded.userAttachments).toBe('x');
      expect(encoded.attachments).toEqual([5, null, { name: 'a', data: '', dataBase64: 'AQ==' }]);
    });
  });

  it('drops an attachment whose marker payload is corrupt, reports it, keeps the rest', () => {
    const onError = vi.fn();
    const request = createReportingRequest({ source: { type: 'code_upload' } });
    request.report.userAttachments = [
      { name: 'bad', data: '', dataBase64: '***not base64***' },
      { name: 'ok', data: 'fine' },
    ] as never;
    const back = decodeRequestFromMarker(request, onError);
    expect(back.report.userAttachments?.map((a) => a.name)).toEqual(['ok']);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('a throwing sink never loses the attachments or the report', () => {
  const boom = (): never => {
    throw new Error('the app\u2019s onError is broken');
  };

  it('resolveUserAttachments keeps the good ones whatever is wrong with the rest', () => {
    const out = resolveUserAttachments(
      [
        { name: 'ok', data: 'fine' },
        { name: '', data: 'x' },
        'junk',
        { name: 'big', data: new Uint8Array(MAX_USER_ATTACHMENT_BYTES + 1) },
        { name: 'empty', data: '' },
        { name: 'm', data: 'x', mimeType: 7, fileName: 8 },
        { name: 'over', data: 'cap' },
        { name: 'over2', data: 'cap' },
      ] as never,
      boom,
      fixedName,
    );
    expect(out.map((a) => a.name)).toEqual(['ok', 'm', 'over']);
  });

  it('a hostile getter plus a throwing sink still yields the others', () => {
    const hostile = {
      get name(): string {
        throw new Error('getter');
      },
    };
    const out = resolveUserAttachments(
      [hostile, { name: 'ok', data: 'x' }] as never,
      boom,
      fixedName,
    );
    expect(out.map((a) => a.name)).toEqual(['ok']);
  });

  it('a non-array value with a throwing sink returns no attachments instead of throwing', () => {
    expect(resolveUserAttachments('nope' as never, boom, fixedName)).toEqual([]);
  });
});

describe('marker hardening', () => {
  const requestWith = (attachments: unknown) => {
    const request = createReportingRequest({ source: { type: 'code_upload' } });
    request.report.userAttachments = attachments as never;
    return request;
  };

  it('decode drops an attachment whose dataBase64 is not a string, and reports it', () => {
    for (const bad of [42, null, {}, true, ['AAAA']]) {
      const onError = vi.fn();
      const back = decodeRequestFromMarker(
        requestWith([
          { name: 'bad', data: '', dataBase64: bad },
          { name: 'ok', data: 'fine' },
        ]),
        onError,
      );
      expect(
        back.report.userAttachments?.map((a) => a.name),
        String(bad),
      ).toEqual(['ok']);
      expect(onError, String(bad)).toHaveBeenCalledTimes(1);
    }
  });

  it('limitAttachmentsForMarker applies the count and size limits to a COPY (frozen reports)', () => {
    const request = requestWith([
      { name: 'a', data: 'x' },
      { name: 'huge', data: new Uint8Array(MAX_USER_ATTACHMENT_BYTES + 1) },
      { name: 'b', data: 'y' },
      { name: 'c', data: 'z' },
      { name: 'd', data: 'w' },
    ]);
    Object.freeze(request.report);
    const limited = limitAttachmentsForMarker(request);
    expect(limited.report.userAttachments?.map((a) => a.name)).toEqual(['a', 'b', 'c']);
    expect(request.report.userAttachments).toHaveLength(5); // the original is untouched
    expect(limited).not.toBe(request);
  });

  it('limitAttachmentsForMarker returns the request itself when there are none, and drops a hostile list', () => {
    const none = createReportingRequest({ source: { type: 'code_upload' } });
    expect(limitAttachmentsForMarker(none)).toBe(none);
    const hostile = createReportingRequest({ source: { type: 'code_upload' } });
    Object.defineProperty(hostile.report, 'userAttachments', {
      enumerable: true,
      get() {
        throw new Error('getter');
      },
    });
    expect(limitAttachmentsForMarker(hostile).report.userAttachments ?? []).toEqual([]);
  });
});

// What `after` is compared against (a marker is rewritten only when the report changed). Round 18: it runs BEFORE the lists are settled,
// on what a `before` that kept the request may have edited since, so each list is read once, bounded, and only real content is hashed.
describe('reportChangeSignature', () => {
  const request = () =>
    createReportingRequest({
      source: { type: 'error' },
      summary: 's',
      userAttachments: [{ name: 'a.txt', data: 'abc' }],
    });

  it('a request with no attachments has a signature, the same for the same report', () => {
    const plain = createReportingRequest({ source: { type: 'error' }, id: 'r', summary: 's' });
    const again = createReportingRequest({ source: { type: 'error' }, id: 'r', summary: 's' });
    expect(reportChangeSignature(plain)).toEqual(expect.any(String));
    expect(reportChangeSignature(plain)).toBe(reportChangeSignature(again));
  });

  it("an attachment's content changing (same length) changes it", () => {
    const r = request();
    const before = reportChangeSignature(r);
    (r.report.userAttachments as Array<{ data: string }>)[0] = {
      name: 'a.txt',
      data: 'abd',
    } as never;
    expect(reportChangeSignature(r)).not.toBe(before);
  });

  // #806: a signature walks every byte, which cost 0.9 s for the 68 MiB of one hostile-input case (and 16 s on a starved CI runner), including
  // attachments that assembly then refuses for being over its limit. Over the limit an attachment is signed by its LENGTH only: the refusal does not
  // depend on its content, so a same-length edit cannot change what the report sends.
  describe('an attachment over the size it is accepted at is signed by its length, not walked (#806)', () => {
    const withUser = (data: Uint8Array) => {
      const r = request();
      (r.report.userAttachments as unknown[])[0] = { name: 'a.bin', data };
      return r;
    };
    const withSdk = (data: Uint8Array) => {
      const r = request();
      (r.report as { attachments?: unknown }).attachments = [{ name: 'a.dmp', data }];
      return r;
    };
    const flipped = (size: number, index: number) => {
      const bytes = new Uint8Array(size);
      const before = reportChangeSignature(withUser(bytes));
      bytes[index] = 1;
      return [before, reportChangeSignature(withUser(bytes))] as const;
    };

    it('at the user limit a same-length edit anywhere still changes the signature', () => {
      for (const index of [0, MAX_USER_ATTACHMENT_BYTES - 1]) {
        const [before, after] = flipped(MAX_USER_ATTACHMENT_BYTES, index);
        expect(after, `byte ${index}`).not.toBe(before);
      }
    });

    it('one byte over the user limit, a same-length edit does not change it, but a length change does', () => {
      const size = MAX_USER_ATTACHMENT_BYTES + 1;
      const [before, after] = flipped(size, 0);
      expect(after).toBe(before);
      expect(reportChangeSignature(withUser(new Uint8Array(size + 1)))).not.toBe(before);
    });

    it("the SDK attachment list has its own, larger limit: 3 MiB + 1 (over the user's) is still hashed, one byte over 64 MiB is not", () => {
      const four = new Uint8Array(MAX_USER_ATTACHMENT_BYTES + 1);
      const fourBefore = reportChangeSignature(withSdk(four));
      four[0] = 1;
      expect(reportChangeSignature(withSdk(four))).not.toBe(fourBefore);
      const over = new Uint8Array(MAX_REPORT_ATTACHMENT_BYTES + 1); // zero pages are never touched: signing it is by length
      const overBefore = reportChangeSignature(withSdk(over));
      over[0] = 1;
      expect(reportChangeSignature(withSdk(over))).toBe(overBefore);
      expect(
        reportChangeSignature(withSdk(new Uint8Array(MAX_REPORT_ATTACHMENT_BYTES + 2))),
      ).not.toBe(overBefore);
    });

    it('signatureHasOverLimit tells a signature that holds a length-only attachment (user or SDK list) from one that does not (#809)', () => {
      const r = request();
      expect(signatureHasOverLimit(reportChangeSignature(r) as string)).toBe(false);
      (r.report.userAttachments as unknown[])[0] = {
        name: 'a',
        data: new Uint8Array(MAX_USER_ATTACHMENT_BYTES),
      };
      expect(signatureHasOverLimit(reportChangeSignature(r) as string)).toBe(false); // at the limit it is still hashed
      (r.report.userAttachments as unknown[])[0] = {
        name: 'a',
        data: new Uint8Array(MAX_USER_ATTACHMENT_BYTES + 1),
      };
      expect(signatureHasOverLimit(reportChangeSignature(r) as string)).toBe(true);
      const sdk = request();
      (sdk.report as { attachments?: unknown[] }).attachments = [
        { name: 'x.dmp', data: new Uint8Array(MAX_REPORT_ATTACHMENT_BYTES + 1) },
      ];
      expect(signatureHasOverLimit(reportChangeSignature(sdk) as string)).toBe(true);
    });

    it('text over the limit is signed by its length too', () => {
      const r = request();
      const base = 'a'.repeat(MAX_USER_ATTACHMENT_BYTES + 1);
      (r.report.userAttachments as unknown[])[0] = { name: 'a.txt', data: base };
      const before = reportChangeSignature(r);
      expect(before).toBeDefined();
      (r.report.userAttachments as unknown[])[0] = { name: 'a.txt', data: `b${base.slice(1)}` };
      expect(reportChangeSignature(r)).toBe(before);
    });
  });

  it('a look-alike of bytes (a length it would walk 2^53 times) is never walked: a signature, at once', () => {
    let reads = 0;
    const lookAlike = new Proxy(
      { byteLength: 2 ** 53 },
      {
        get(target, key) {
          if (typeof key === 'string' && /^\d+$/.test(key) && ++reads > 1_000)
            throw new Error('walked');
          return Reflect.get(target, key);
        },
      },
    );
    const r = request();
    (r.report.userAttachments as unknown[])[0] = { name: 'a.bin', data: lookAlike };
    expect(reportChangeSignature(r)).toEqual(expect.any(String));
    expect(reads).toBe(0);
  });

  it('a list that cannot be kept (longer than the cap, unreadable) counts as changed', () => {
    const r = request();
    (r.report as unknown as Record<string, unknown>).attachments = new Proxy([], {
      get: (target, key) => (key === 'length' ? 2 ** 32 - 1 : Reflect.get(target, key)),
    });
    expect(reportChangeSignature(r)).toBeUndefined();
  });
});
