// Page script of the gzip-worker benchmark (#482), run in a headless browser by `run.mts`. One big replay event (a seeded, DOM-ish JSON of
// about 8.5 MB, the size measured in #477) goes through the REAL replay stream encoder, on the main thread (`main`) and with the optional gzip
// worker (`worker`), and a second table measures the capture-path costs the worker was NOT built for (see below).
//
// "sync" is the time the encoder's `write` / `end` calls keep the main thread before they return (their promises are awaited after); "blocked" is the main thread's stall
// from the start until the work is done, seen by a 1 ms heartbeat (it also counts work inside later tasks, such as Chromium's
// CompressionStream, which compresses on the calling thread); "wall" is the time until the gzip is complete. The heartbeat only counts
// gaps over 8 ms, so a stall shorter than that shows in `sync` alone.
import { createReplayStreamEncoder } from '@bugsee/replay/stream-encoder';
import { createGzipWorker } from '../../../replay/src/gzip-worker';

export interface Sample {
  blocked: number;
  wall: number;
  sync: number;
}

let seed = 12345;
const rnd = (): string => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed.toString(36);
};

/** A seeded DOM-ish rrweb full snapshot as an event OBJECT of about `targetBytes` of JSON. */
export function bigEvent(targetBytes: number): { type: number; timestamp: number; data: unknown } {
  const nodes: unknown[] = [];
  let size = 0;
  let id = 1;
  while (size < targetBytes) {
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
  return { type: 2, timestamp: 1000, data: { node: { childNodes: nodes } } };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Runs `work` while a 1 ms heartbeat watches the main thread; `work` resolves with its own synchronous time. */
async function measure(work: () => Promise<number>): Promise<Sample> {
  let last = performance.now();
  let blocked = 0;
  const beat = setInterval(() => {
    const now = performance.now();
    if (now - last > 8) blocked += now - last - 1;
    last = now;
  }, 1);
  await sleep(20);
  blocked = 0;
  last = performance.now();
  const t0 = performance.now();
  const sync = await work();
  const wall = performance.now() - t0;
  const now = performance.now();
  if (now - last > 8) blocked += now - last - 1;
  clearInterval(beat);
  return { blocked, wall, sync };
}

const META = { type: 4, timestamp: 900, data: {} };
const wrap = (data: unknown) => ({ data }) as never;

async function reportSample(
  event: unknown,
  encoder: ReturnType<typeof createReplayStreamEncoder>,
): Promise<Sample> {
  return measure(async () => {
    const session = encoder.begin({ start: undefined, end: 1_000_000 });
    // "sync" is the time each call keeps the main thread BEFORE it returns (its promise, if any, is awaited after the clock is read).
    let sync = 0;
    const call = async <T>(f: () => T | Promise<T>): Promise<void> => {
      const t0 = performance.now();
      const pending = f();
      sync += performance.now() - t0;
      await pending;
    };
    await call(() => session.write(wrap(META)));
    await call(() => session.write(wrap(event)));
    await call(() => session.end());
    return sync;
  });
}

async function report(mode: 'main' | 'worker', runs: number, mb: number): Promise<Sample[]> {
  const event = bigEvent(mb * 1024 * 1024);
  const errors: unknown[] = [];
  const worker =
    mode === 'worker' ? createGzipWorker({ onError: (e) => errors.push(e) }) : undefined;
  worker?.start();
  await sleep(300); // the worker's start-up is not a report's cost: it runs from launch
  if (worker !== undefined && worker.begin() === undefined) {
    throw new Error(
      `the gzip worker did not start, the numbers would be the main thread's: ${errors.map(String)}`,
    );
  }
  let jobs = 0;
  const counting =
    worker === undefined
      ? undefined
      : {
          begin: () => {
            const job = worker.begin();
            if (job !== undefined) jobs += 1;
            return job;
          },
        };
  const encoder = createReplayStreamEncoder(counting);
  const out: Sample[] = [];
  for (let i = 0; i < runs + 1; i++) {
    const sample = await reportSample(event, encoder);
    if (i > 0) out.push(sample); // the first run warms the JIT
    await sleep(100);
  }
  worker?.stop();
  // Every sample (the warm-up included) must have been gzipped BY the worker, or the `worker` row would be the main thread's numbers.
  if (worker !== undefined && (jobs !== runs + 1 || errors.length > 0)) {
    throw new Error(
      `the gzip worker served ${jobs} of ${runs + 1} samples (errors: ${errors.map(String)}); the numbers are not the worker's`,
    );
  }
  return out;
}

/** The capture-path costs of one 8.5 MB record on the main thread (why the capture path has no worker: see #482). */
function parts(mb: number): Record<string, number> {
  const event = bigEvent(mb * 1024 * 1024);
  const json = JSON.stringify(event);
  const out: Record<string, number> = {};
  const time = (name: string, f: () => void): void => {
    f();
    const t = performance.now();
    f();
    out[name] = performance.now() - t;
  };
  time('stringify', () => JSON.stringify(event));
  time('asciiScan', () => /[\u0080-\uffff]/.test(json));
  time('utf8Encode', () => new TextEncoder().encode(json).length);
  const w = new Worker(URL.createObjectURL(new Blob(['onmessage=()=>{}'])));
  time('postString', () => w.postMessage(json));
  w.terminate();
  return out;
}

(globalThis as unknown as { __bench: unknown }).__bench = { report, parts };
