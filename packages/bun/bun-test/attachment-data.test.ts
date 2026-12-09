// Runs under the REAL Bun runtime (`bun test`, the package's `test:e2e`). Round 20: attachment data that only CLAIMS to be bytes (an
// object with the Uint8Array prototype, a Uint8Array subclass whose length or byteLength lies, a Proxy around a Uint8Array) lost the
// report, leaked unhandled rejections, blocked for tens of seconds or passed the 64 MiB bound on Bun as on Node. JavaScriptCore has its
// own typed arrays, so the core client is run here: each shape in the application's AND the SDK's attachment list, through `before`,
// a `before` that returns a promise (a detached copy) and `after`. Tripwires count the shape's own getter reads (no wall clock).
import { afterEach, beforeEach, expect, test } from 'bun:test';
import process from 'node:process';
import {
  createClient,
  decodeRequestFromMarker,
  encodeRequestForMarker,
  type ReportingRequest,
} from '@bugsee/core';
import { strFromU8, unzipSync } from '@bugsee/util';

const MiB = 1024 * 1024;
interface Reads {
  n: number;
}
const read = (reads: Reads): void => {
  reads.n += 1;
  if (reads.n > 1000) throw new Error('tripwire: a hostile value was walked');
};

class LyingLength extends Uint8Array {
  static reads: Reads = { n: 0 };
  override get length(): number {
    read(LyingLength.reads);
    return 2 ** 32 - 1;
  }
}
class LyingByteLength extends Uint8Array {
  static reads: Reads = { n: 0 };
  override get byteLength(): number {
    read(LyingByteLength.reads);
    return 5;
  }
}

const NOT_BYTES = 'its data is not a string, an ArrayBuffer, a typed array or a DataView';
const spoof = (length: number) => (reads: Reads) =>
  Object.setPrototypeOf(
    {
      get byteLength() {
        read(reads);
        return 5;
      },
      get length() {
        read(reads);
        return length;
      },
    },
    Uint8Array.prototype,
  );

interface Shape {
  name: string;
  make: (reads: Reads, list: 'user' | 'sdk') => unknown;
  /** How each list tells it; `undefined`: its REAL bytes (1..5) are sent, untold. */
  told?: { user: string; sdk: string };
}
const SHAPES: Shape[] = [
  {
    name: 'an object claiming the Uint8Array prototype, length 1e7',
    make: spoof(1e7),
    told: {
      user: `Report attachment "bad" dropped: ${NOT_BYTES}`,
      sdk: `Report attachment "bad.dmp" skipped: ${NOT_BYTES}`,
    },
  },
  {
    name: 'an object claiming the Uint8Array prototype, length 2^32-1',
    make: spoof(2 ** 32 - 1),
    told: {
      user: `Report attachment "bad" dropped: ${NOT_BYTES}`,
      sdk: `Report attachment "bad.dmp" skipped: ${NOT_BYTES}`,
    },
  },
  {
    name: 'a Proxy around a Uint8Array answering length 2^32-1',
    make: (reads) =>
      new Proxy(new Uint8Array(5), {
        get(target, key) {
          read(reads);
          if (key === 'length' || key === 'byteLength') return 2 ** 32 - 1;
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    told: {
      user: `Report attachment "bad" dropped: ${NOT_BYTES}`,
      sdk: `Report attachment "bad.dmp" skipped: ${NOT_BYTES}`,
    },
  },
  {
    name: 'a Uint8Array subclass whose length is 2^32-1',
    make: (reads) => {
      LyingLength.reads = reads;
      return LyingLength.from([1, 2, 3, 4, 5]);
    },
  },
  {
    name: 'a Uint8Array subclass whose byteLength says 5, over the bound',
    make: (reads, list) => {
      LyingByteLength.reads = reads;
      return new LyingByteLength(list === 'user' ? 4 * MiB : 64 * MiB + 1);
    },
    told: {
      user: `Report attachment "bad" dropped: ${4 * MiB} bytes exceeds the 3 MB limit`,
      sdk: `Report attachment "bad.dmp" skipped: its data is over ${64 * MiB} bytes`,
    },
  },
];

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};
beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});
afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
});

function setup() {
  const sent: Array<{ body: Uint8Array }> = [];
  const errors: string[] = [];
  const client = createClient({
    uploadPipeline: {
      enqueue: async (bundle: { body: Uint8Array }) => {
        sent.push(bundle);
        return { ok: true };
      },
      flush: async () => true,
      drop: () => {},
    } as never,
    appToken: 't',
    getEnvironment: () =>
      ({
        platform: { type: 'node', version: '1' },
        runtime: { type: 'bun', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }) as never,
    reportMarkers: {
      store: { put: () => {}, list: () => [], remove: () => {} },
      generation: 1,
    },
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    onError: (error: unknown) => errors.push(String((error as Error)?.message ?? error)),
  });
  client.launch();
  return { client, sent, errors };
}

function attachmentsOf(body: Uint8Array): Record<string, number[]> {
  const files = unzipSync(body) as Record<string, Uint8Array>;
  const manifest = JSON.parse(strFromU8(files['manifest.json'] as Uint8Array)) as {
    files: Array<{ filename: string; type: string; name?: string }>;
  };
  const out: Record<string, number[]> = {};
  for (const file of manifest.files.filter((f) => f.type === 'attachment')) {
    out[file.name ?? file.filename] = [...(files[file.filename] as Uint8Array)];
  }
  return out;
}

type Hook = 'before' | 'before (promise)' | 'after';
for (const hook of ['before', 'before (promise)', 'after'] as Hook[])
  for (const shape of SHAPES)
    test(`${shape.name}, set by ${hook}: dropped and told once (or its real bytes sent), the report sent`, async () => {
      const reads: Reads = { n: 0 };
      const { client, sent, errors } = setup();
      const edit = (request: ReportingRequest): ReportingRequest => {
        request.report.userAttachments = [
          { name: 'bad', data: shape.make(reads, 'user') as Uint8Array },
          { name: 'good', data: new Uint8Array([1, 2, 3]) },
        ];
        (request.report as { attachments?: unknown }).attachments = [
          { name: 'bad.dmp', data: shape.make(reads, 'sdk') },
          { name: 'good.dmp', data: Buffer.from([7, 8]) },
        ];
        return request;
      };
      client.setReportHandler(
        hook === 'after'
          ? { after: (request) => void edit(request) }
          : hook === 'before'
            ? { before: edit }
            : {
                before: ((request: ReportingRequest) => Promise.resolve(edit(request))) as never,
              },
      );
      expect(await client.logException(new Error('boom'))).toMatchObject({ ok: true });
      expect(sent).toHaveLength(1);
      const attachments = attachmentsOf((sent[0] as { body: Uint8Array }).body);
      expect(attachments.good).toEqual([1, 2, 3]);
      expect(attachments['good.dmp']).toEqual([7, 8]);
      const told = errors.filter((text) => /attachment/i.test(text)).sort();
      if (shape.told === undefined) {
        expect(attachments.bad).toEqual([1, 2, 3, 4, 5]);
        expect(attachments['bad.dmp']).toEqual([1, 2, 3, 4, 5]);
        expect(told).toEqual([]);
      } else {
        expect(attachments.bad).toBeUndefined();
        expect(attachments['bad.dmp']).toBeUndefined();
        expect(told).toEqual([shape.told.user, shape.told.sdk].sort());
      }
      expect(reads.n).toBe(0);
      await Promise.resolve();
      expect(unhandled).toEqual([]);
    });

test('every kind of bytes (a pooled Bun Buffer, an ArrayBuffer, a DataView, a Uint16Array) crosses the JSON hop as the same bytes', () => {
  const pooled = Buffer.from('hello world').subarray(6); // an offset view on Bun's pool
  const request = {
    source: { type: 'manual' },
    report: {
      type: 'bug',
      attachments: [
        { name: 'pooled', data: pooled },
        { name: 'ab', data: new Uint8Array([1, 2]).buffer },
        { name: 'dv', data: new DataView(new Uint8Array([0, 3, 4]).buffer, 1) },
        { name: 'u16', data: new Uint16Array([0x0605]) },
      ],
    },
  } as unknown as ReportingRequest;
  const errors: unknown[] = [];
  const back = decodeRequestFromMarker(
    JSON.parse(JSON.stringify(encodeRequestForMarker(request))),
    (e) => errors.push(e),
  );
  expect(
    (back.report as unknown as { attachments: Array<{ data: Uint8Array }> }).attachments.map(
      (a) => [...a.data],
    ),
  ).toEqual([[...new TextEncoder().encode('world')], [1, 2], [3, 4], [5, 6]]);
  expect(errors).toEqual([]);
});
