import { strFromU8, unzipSync } from '@bugsee/util';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeRequestFromMarker, encodeRequestForMarker } from './attachments';
import { buildReportMembers } from './bundle-assembler';
import { createClient } from './client';
import type { ReportingRequest } from './reporting';

// Round 20: an attachment's DATA that only claims to be bytes. `Object.setPrototypeOf({ byteLength: 5, length: 1e7 }, Uint8Array.prototype)`
// lost the report and leaked unhandled rejections; a Uint8Array subclass whose `length` is 2^32-1 blocked for 30-125 s; a Proxy around a
// Uint8Array hung; a lying `byteLength` let 70 MiB past the 64 MiB bound. Each shape, in the application's `userAttachments` AND the
// SDK's own `attachments`, through every hook: the entry dropped and told once (accurately), the rest of the report SENT byte-identical,
// and the shape's own getters and traps NEVER run (read counters are the tripwires: an unbounded walk trips them, no wall clock).

const MiB = 1024 * 1024;

interface Reads {
  n: number;
}

/** One read of a hostile value's own getter or trap: counted, and past a ceiling a throw, so an unbounded walk ends (a tripwire). */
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

/** A hostile shape: its name, how to make it (counting every read of its own), and how it must be told (user list, SDK list). */
interface Shape {
  name: string;
  make: (reads: Reads, list: 'user' | 'sdk') => unknown;
  told: { user: string; sdk: string };
}

const NOT_BYTES = {
  user: 'Report attachment "bad" dropped: its data is not a string, an ArrayBuffer, a typed array or a DataView',
  sdk: 'Report attachment "bad.dmp" skipped: its data is not a string, an ArrayBuffer, a typed array or a DataView',
};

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
      get buffer() {
        read(reads);
        return new ArrayBuffer(5);
      },
    },
    Uint8Array.prototype,
  );

const SHAPES: Shape[] = [
  {
    name: 'an object claiming the Uint8Array prototype, length 1e7',
    make: spoof(1e7),
    told: NOT_BYTES,
  },
  {
    name: 'an object claiming the Uint8Array prototype, length 2^32-1',
    make: spoof(2 ** 32 - 1),
    told: NOT_BYTES,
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
        // Its prototype may be asked (whether it is a plain value to JSON-copy: one bounded trap per check, never a walk), so only
        // its property reads count.
      }),
    told: NOT_BYTES,
  },
  {
    // Its REAL bytes are what is sent: the lying getter is never asked.
    name: 'a Uint8Array subclass whose length is 2^32-1 (real: 5 bytes)',
    make: (reads) => {
      LyingLength.reads = reads;
      return LyingLength.from([1, 2, 3, 4, 5]);
    },
    told: { user: '', sdk: '' },
  },
  {
    name: 'a Uint8Array subclass whose byteLength says 5 (real: over the bound)',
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

type Hook = 'before' | 'before (async)' | 'after';
const HOOKS: Hook[] = ['before', 'before (async)', 'after'];

function setup() {
  const sent: Array<{ body: Uint8Array }> = [];
  const errors: string[] = [];
  const markers: unknown[] = [];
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
        platform: { type: 'web', version: '1' },
        runtime: { type: 'web', version: '' },
        sdk: { version: '0', type: 'javascript' },
      }) as never,
    reportMarkers: {
      store: {
        put: (marker: unknown) => {
          markers.push(marker);
        },
        list: () => [],
        remove: () => {},
      },
      generation: 1,
    },
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    onError: (error: unknown) => errors.push(String((error as Error)?.message ?? error)),
  });
  client.launch();
  const files = (index = 0): Record<string, Uint8Array> =>
    unzipSync((sent[index] as { body: Uint8Array }).body) as Record<string, Uint8Array>;
  return { client, sent, errors, markers, files };
}

const GOOD_USER = new Uint8Array([1, 2, 3]);
const GOOD_SDK = new Uint8Array([7, 8]);

/** The attachment members of a bundle: a user one by its manifest label, an SDK one by its file name. */
function attachmentsOf(files: Record<string, Uint8Array>): Record<string, number[]> {
  const manifest = JSON.parse(strFromU8(files['manifest.json'] as Uint8Array)) as {
    files: Array<{ filename: string; type: string; name?: string }>;
  };
  const out: Record<string, number[]> = {};
  for (const file of manifest.files.filter((f) => f.type === 'attachment')) {
    out[file.name ?? file.filename] = [...(files[file.filename] as Uint8Array)];
  }
  return out;
}

describe('attachment data that only claims to be bytes (round 20)', () => {
  afterEach(() => {
    LyingLength.reads = { n: 0 };
    LyingByteLength.reads = { n: 0 };
  });

  for (const hook of HOOKS)
    for (const shape of SHAPES)
      it(`${shape.name}, set by ${hook}: that entry dropped (told once, accurately), the report sent, its getters never read`, async () => {
        const reads: Reads = { n: 0 };
        const { client, sent, errors, files, markers } = setup();
        const edit = (request: ReportingRequest): ReportingRequest => {
          request.report.userAttachments = [
            { name: 'bad', data: shape.make(reads, 'user') as Uint8Array },
            { name: 'good', data: GOOD_USER },
          ];
          (request.report as { attachments?: unknown }).attachments = [
            { name: 'bad.dmp', data: shape.make(reads, 'sdk') },
            { name: 'good.dmp', data: GOOD_SDK },
          ];
          return request;
        };
        client.setReportHandler(
          hook === 'after'
            ? { after: (request) => void edit(request) }
            : hook === 'before'
              ? { before: edit }
              : {
                  // Edited before it returns its promise: the SDK sends a DETACHED copy of the request as it stood then.
                  before: ((request: ReportingRequest) =>
                    Promise.resolve(edit(request))) as unknown as (
                    request: ReportingRequest,
                  ) => ReportingRequest,
                },
        );
        await expect(client.logException(new Error('boom'))).resolves.toMatchObject({ ok: true });
        expect(sent).toHaveLength(1);
        const sentAttachments = attachmentsOf(files());
        expect(sentAttachments.good).toEqual([1, 2, 3]);
        expect(sentAttachments['good.dmp']).toEqual([7, 8]);
        const told = errors.filter((text) => /attachment/i.test(text));
        const other = errors.filter((text) => !/attachment|returned a promise/i.test(text));
        expect(other).toEqual([]);
        if (shape.told.user === '') {
          // The honest bytes of a dishonest subclass: sent, untold.
          expect(sentAttachments.bad).toEqual([1, 2, 3, 4, 5]);
          expect(sentAttachments['bad.dmp']).toEqual([1, 2, 3, 4, 5]);
          expect(told).toEqual([]);
        } else {
          expect(sentAttachments.bad).toBeUndefined();
          expect(sentAttachments['bad.dmp']).toBeUndefined();
          expect(told.sort()).toEqual([shape.told.user, shape.told.sdk].sort());
        }
        expect(errors.join('\n')).not.toMatch(/stream handler|out of bounds/);
        expect(reads.n).toBe(0);
        // The recovery marker the report wrote is JSON (no hang encoding it) and holds no part of the hostile data.
        expect(markers.length).toBeGreaterThan(0);
        expect(() => JSON.stringify(markers)).not.toThrow();
        // This 120 s hang guard covers every generated case of this loop (most take milliseconds). The `LyingByteLength` shape really holds 4 MiB + 64 MiB, and with an `after` handler set the client hashes the attachments it ends with (the report
        // change signature, `contentHash`; twice when the large one already existed before `after` ran, as in a real app): about 0.9 s alone, 16 s then more than 30 s on a Node 24 CI runner that ran the packages in parallel (#795, CI run
        // 51826973895). The bound is only a hang guard; hashing a size-bounded attachment by length is a product change, not made here.
      }, 120_000);
});

describe('every kind of bytes crosses a JSON hop as the same bytes (round 20)', () => {
  const kinds: Array<[string, () => unknown, number[]]> = [
    ['a Uint8Array', () => new Uint8Array([1, 2, 3]), [1, 2, 3]],
    ['an ArrayBuffer', () => new Uint8Array([4, 5]).buffer, [4, 5]],
    ['a DataView (offset)', () => new DataView(new Uint8Array([0, 6, 7, 0]).buffer, 1, 2), [6, 7]],
    [
      'a Uint16Array',
      () => new Uint16Array([0x0201]),
      [...new Uint8Array(new Uint16Array([0x0201]).buffer)],
    ],
    [
      'an offset Uint8Array (a pooled Buffer slice)',
      () => new Uint8Array([9, 8, 7, 6]).subarray(1, 3),
      [8, 7],
    ],
    [
      'a node Buffer (a pooled Uint8Array subclass)',
      () =>
        (globalThis as unknown as { Buffer: { from: (b: number[]) => Uint8Array } }).Buffer.from([
          3, 1,
        ]),
      [3, 1],
    ],
  ];
  it.each(
    kinds,
  )('%s: live, through the marker, and through a forwarded JSON report, the same bytes', (_kind, make, expected) => {
    const errors: string[] = [];
    const context = {
      onError: (e: unknown) => errors.push((e as Error).message),
      environment: {},
    } as never;
    const request = (): ReportingRequest =>
      ({
        source: { type: 'manual' },
        report: {
          type: 'bug',
          attachments: [{ name: 'sdk.bin', data: make() }],
          userAttachments: [{ name: 'user', data: make() }],
        },
      }) as unknown as ReportingRequest;
    const bytesOf = (report: ReportingRequest['report']) => {
      const { files, typedFiles } = buildReportMembers(report, context, []);
      const user = files.find((f) => f.name === 'user')?.filename;
      const data = (name: string | undefined) => [
        ...((typedFiles.find((f) => f.name === name)?.data ?? new Uint8Array()) as Uint8Array),
      ];
      return { sdk: data('sdk.bin'), user: data(user) };
    };
    const live = bytesOf(request().report);
    const hopped = decodeRequestFromMarker(
      JSON.parse(JSON.stringify(encodeRequestForMarker(request()))),
      (e) => errors.push((e as Error).message),
    );
    expect(live).toEqual({ sdk: expected, user: expected });
    expect(bytesOf(hopped.report)).toEqual({ sdk: expected, user: expected });
    expect(errors).toEqual([]);
  });
});
