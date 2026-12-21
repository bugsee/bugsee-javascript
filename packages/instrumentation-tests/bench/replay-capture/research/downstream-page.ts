// Research probe for issue #477: the main-thread cost of what the SDK does with ONE big rrweb event after
// `addEntry` (not measured by the #472 benchmark, whose provider mode stubs the aggregator), and of the
// off-main-thread options. Works on a real event the probe dumped (`probe.mts --dump`), handed in as JSON text.
// Every step mirrors the SDK code it names; the steps are timed separately, each median of `reps`.
import { utf8ByteLength } from '@bugsee/util';
import { Gzip, gzipSync, strToU8 } from 'fflate';

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] as number;
};

async function time(reps: number, fn: () => unknown | Promise<unknown>): Promise<number> {
  const out: number[] = [];
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    await fn();
    out.push(performance.now() - t0);
    await new Promise((r) => setTimeout(r, 20));
  }
  return median(out);
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('probe477', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('d');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const WORKER_SRC = `onmessage = (e) => { postMessage(typeof e.data === 'string' ? e.data.length : e.data.byteLength); };`;

async function run(eventJson: string, reps: number): Promise<Record<string, number>> {
  const event = JSON.parse(eventJson) as unknown;
  const r: Record<string, number> = {};
  let serialized = '';
  // capture-data-entry.ts: JSON.stringify({timestamp, data})
  r.stringifyEvent = await time(reps, () => {
    serialized = JSON.stringify({ timestamp: 1, data: event });
  });
  r.utf8ByteLength = await time(reps, () => utf8ByteLength(serialized));
  let envelope = '';
  // idb-chunk-backend.ts enc(): JSON.stringify of a wrapper that holds the already-serialized string
  r.stringifyEnvelope = await time(reps, () => {
    envelope = JSON.stringify({ t: 1, s: serialized, ty: 'replay' });
  });
  let bytes = new Uint8Array();
  r.textEncode = await time(reps, () => {
    bytes = new TextEncoder().encode(envelope);
  });
  r.envelopeGrowth = envelope.length / serialized.length;
  const db = await openDb();
  // objectStore.put: the structured clone of the bytes happens synchronously inside put()
  r.idbPutCall = await time(reps, () => {
    const tx = db.transaction('d', 'readwrite');
    tx.objectStore('d').put(bytes, 'k');
  });
  r.idbPutCommit = await time(
    reps,
    () =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction('d', 'readwrite');
        tx.objectStore('d').put(bytes, 'k');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      }),
  );
  // report time (stream-encoder.ts): JSON.parse of the stored record, JSON.stringify again, fflate gzip
  r.reifyParse = await time(reps, () => JSON.parse(serialized));
  r.fflateGzipSync = await time(reps, () => gzipSync(strToU8(serialized)));
  r.fflateGzipStream = await time(reps, () => {
    const g = new Gzip();
    g.ondata = () => {};
    g.push(strToU8(serialized), true);
  });
  // native CompressionStream: the compression runs off the JS thread; time = until the output is read back
  r.compressionStreamWall = await time(reps, async () => {
    const cs = new Blob([serialized]).stream().pipeThrough(new CompressionStream('gzip'));
    await new Response(cs).arrayBuffer();
  });
  r.gzipBytes = gzipSync(strToU8(serialized)).length;
  // worker hand-off: posting the string (structured clone of a string) vs transferring encoded bytes
  const url = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
  const worker = new Worker(url);
  const roundTrip = (msg: unknown, transfer: Transferable[] = []) =>
    new Promise<void>((resolve) => {
      worker.onmessage = () => resolve();
      worker.postMessage(msg, transfer);
    });
  await roundTrip('warm');
  const postString: number[] = [];
  r.workerPostStringWall = await time(reps, async () => {
    const t0 = performance.now();
    const p = roundTrip(serialized);
    postString.push(performance.now() - t0);
    await p;
  });
  r.workerPostStringSync = median(postString); // the synchronous part, median of the same reps
  const encodeAndTransfer: number[] = [];
  r.workerTransferBytesWall = await time(reps, async () => {
    const t0 = performance.now();
    const b = new TextEncoder().encode(serialized);
    const p = roundTrip(b.buffer, [b.buffer]);
    encodeAndTransfer.push(performance.now() - t0);
    await p;
  });
  r.workerEncodeAndTransferSync = median(encodeAndTransfer); // the synchronous part, median of the same reps
  // posting the OBJECT (structured clone of the event tree)
  const postObject: number[] = [];
  r.workerPostObjectWall = await time(reps, async () => {
    const t0 = performance.now();
    const p = roundTrip(event);
    postObject.push(performance.now() - t0);
    await p;
  });
  r.workerPostObjectSync = median(postObject); // the synchronous part, median of the same reps
  worker.terminate();
  r.serializedChars = serialized.length;
  return r;
}

(window as unknown as { __down: { run: typeof run } }).__down = { run };
