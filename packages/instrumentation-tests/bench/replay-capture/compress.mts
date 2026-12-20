// Report-time compression benchmark (#479): what the replay encoder costs on the MAIN THREAD for the big rrweb events of a
// 50k-element page, with the platform CompressionStream versus the fflate fallback, and what the zip pays to deflate the
// already-gzipped `replay.bin` a second time versus storing it.
//
//   pnpm --filter @bugsee/instrumentation-tests bench:compress [--runs 7]
//
// OPT-IN, never fails on a timing. CAVEAT: Node runs CompressionStream on the libuv pool, so "blocked" below is far smaller
// than in a browser; headless Chromium compresses on the calling thread (an 8 MB write starved a 2 ms timer for its whole
// 88 ms wall), so for a browser read "wall" as the main-thread cost. Either way native is faster than fflate.
// "blocked" is the time `write()`/`end()` keep the thread before returning a promise (the thread is free after that), "wall"
// is until the promise settles.
import { performance } from 'node:perf_hooks';
import { CompressionStream } from 'node:stream/web';
import { assembleBundleStream, CaptureDataEntryBase, createReportingRequest } from '@bugsee/core';
import { createReplayStreamEncoder } from '@bugsee/replay/stream-encoder';

const runsArg = process.argv.indexOf('--runs');
const RUNS = runsArg === -1 ? 7 : Number(process.argv[runsArg + 1]);

// A seeded PRNG: the text is NOT arithmetic (that would gzip to nothing and a second deflate would look useful).
let seed = 12345;
const rnd = (): string => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed.toString(36);
};

// DOM-ish JSON: repeated node shapes with ids, attribute maps and row text, ~ the compressibility of a serialized table.
function bigEvent(type: number, bytes: number, timestamp: number): unknown {
  const nodes: unknown[] = [];
  let size = 0;
  let id = 1;
  while (size < bytes) {
    const node = {
      type: 2,
      tagName: 'td',
      attributes: {
        class: `cell c${id % 17}`,
        'data-row': `r${id % 500}`,
        title: `Row ${id} ${rnd()}${rnd()}`,
      },
      childNodes: [{ type: 3, textContent: `Item ${id} ${rnd()}${rnd()}${rnd()}`, id: id + 1 }],
      id,
    };
    size += JSON.stringify(node).length;
    nodes.push(node);
    id += 2;
  }
  return { type, timestamp, data: { node: { childNodes: nodes } } };
}

const median = (xs: number[]): number =>
  [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number;
const entryOf = (e: unknown) =>
  new CaptureDataEntryBase('replay', (e as { timestamp: number }).timestamp, e);

async function encodeAll(events: unknown[], native: boolean) {
  (globalThis as { CompressionStream?: unknown }).CompressionStream = native
    ? CompressionStream
    : undefined;
  const session = createReplayStreamEncoder().begin({ start: undefined, end: 1_000_000 });
  let blocked = 0;
  const t0 = performance.now();
  const chunks: Uint8Array[] = [];
  for (const e of events) {
    const b0 = performance.now();
    const pending = session.write(entryOf(e));
    blocked += performance.now() - b0;
    chunks.push(...(await pending));
  }
  const b0 = performance.now();
  const ending = session.end();
  blocked += performance.now() - b0;
  chunks.push(...(await ending));
  return { blocked, wall: performance.now() - t0, chunks };
}

async function zipTime(chunks: Uint8Array[], compressed: boolean) {
  const encoder = {
    compressed,
    begin: () => {
      let first = true;
      return {
        write: () => {
          const out = first ? chunks : [];
          first = false;
          return out;
        },
        end: () => [],
      };
    },
  };
  const env = {
    platform: { type: 'web', version: '1' },
    runtime: { type: 'web', version: '' },
    sdk: { version: '1', type: 'javascript' },
  };
  const start = performance.now();
  const bundle = await assembleBundleStream(
    createReportingRequest({ source: { type: 'error' }, id: 'r' }),
    (async function* () {
      yield new CaptureDataEntryBase('replay', 1, 'x');
    })(),
    {
      appToken: 't',
      environment: env,
      attributes: {},
      clock: { wallNow: () => 2, monotonicNow: () => 0 },
      streamEncoders: { replay: encoder },
    } as never,
  );
  const bytes = await bundle.body.bytes();
  return { ms: performance.now() - start, size: bytes.length };
}

const events = [
  { type: 4, timestamp: 1, data: { href: 'x' } },
  bigEvent(2, 5_700_000, 1),
  bigEvent(3, 8_500_000, 2),
  ...Array.from({ length: 50 }, (_, i) => ({
    type: 3,
    timestamp: 3 + i,
    data: { source: 1, positions: [{ x: i, y: i }] },
  })),
];
const small = [
  { type: 4, timestamp: 1, data: { href: 'x' } },
  { type: 2, timestamp: 1, data: { x: 'y'.repeat(20_000) } },
  ...Array.from({ length: 50_000 }, (_, i) => ({
    type: 3,
    timestamp: 2 + i,
    data: {
      source: 1,
      positions: [{ x: i % 900, y: i % 700, id: i % 300, timeOffset: -(i % 50) }],
    },
  })),
];
console.log(`events: 5.7 MB snapshot + 8.5 MB batch + 50 small; runs: ${RUNS} (median)`);
await encodeAll(events, true); // warm up both codecs
await encodeAll(events, false);
for (const native of [false, true]) {
  const r = { blocked: [] as number[], wall: [] as number[] };
  let chunks: Uint8Array[] = [];
  for (let i = 0; i < RUNS; i++) {
    const out = await encodeAll(events, native);
    r.blocked.push(out.blocked);
    r.wall.push(out.wall);
    chunks = out.chunks;
  }
  const size = chunks.reduce((n, c) => n + c.length, 0);
  console.log(
    `${native ? 'native CompressionStream' : 'fflate Gzip          '}  blocked ${median(r.blocked).toFixed(0)} ms  wall ${median(r.wall).toFixed(0)} ms  gzip ${(size / 1e6).toFixed(2)} MB`,
  );
  if (native) {
    for (const compressed of [false, true]) {
      const t: number[] = [];
      let size2 = 0;
      for (let i = 0; i < RUNS; i++) {
        const z = await zipTime(chunks, compressed);
        t.push(z.ms);
        size2 = z.size;
      }
      console.log(
        `  zip member ${compressed ? 'STORED  ' : 'deflated'}  assembly ${median(t).toFixed(0)} ms  bundle ${(size2 / 1e6).toFixed(2)} MB`,
      );
    }
  }
}

// Many small records: the per-record cost of an awaited native write against a synchronous fflate push.
console.log('--- 50,000 small mouse events (one long session)');
for (const native of [false, true]) {
  const wall: number[] = [];
  for (let i = 0; i < Math.max(3, RUNS >> 1); i++) {
    wall.push((await encodeAll(small, native)).wall);
  }
  console.log(
    `${native ? 'native CompressionStream' : 'fflate Gzip          '}  wall ${median(wall).toFixed(0)} ms`,
  );
}
