import { CaptureDataEntryBase } from '@bugsee/core';
import { gunzipSync, gzipSync, strFromU8, strToU8 } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GzipJob, GzipWorker } from './gzip-worker-types';
import { createReplayStreamEncoder } from './stream-encoder';

// The report-time gzip worker's seam in the stream encoder (#482): the text goes to the job, the output is the job's, and ANY failure of
// the worker leaves the report encoded on the main thread, to the same bytes.
const META = 4;
const FULL = 2;
const INC = 3;
const ev = (type: number, timestamp: number) => ({
  type,
  timestamp,
  data: { n: `${type}@${timestamp}` },
});
const entry = (e: { timestamp: number }) => new CaptureDataEntryBase('replay', e.timestamp, e);
const EVENTS = [ev(META, 100), ev(FULL, 100), ev(INC, 116), ev(INC, 132)];
const concat = (chunks: Uint8Array[]): Uint8Array => {
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return bytes;
};
const decoded = (chunks: Uint8Array[]) => JSON.parse(strFromU8(gunzipSync(concat(chunks))));

async function run(worker: GzipWorker | undefined, events: unknown[] = EVENTS) {
  const session = createReplayStreamEncoder(worker).begin({ start: undefined, end: 10_000 });
  const chunks: Uint8Array[] = [];
  for (const e of events) chunks.push(...(await session.write(entry(e as { timestamp: number }))));
  chunks.push(...(await session.end()));
  return chunks;
}

function fakeWorker(behaviour: { finish?: (text: string) => Promise<Uint8Array[]> } = {}) {
  const jobs: Array<{ pushed: string[]; aborted: boolean; finished: boolean }> = [];
  const worker: GzipWorker = {
    begin(): GzipJob {
      const state = { pushed: [] as string[], aborted: false, finished: false };
      jobs.push(state);
      return {
        push: (text) => {
          state.pushed.push(text);
        },
        finish: () => {
          state.finished = true;
          const text = state.pushed.join('');
          return behaviour.finish !== undefined
            ? behaviour.finish(text)
            : // the worker's own output is MARKED, so a report shipped from the worker is told from one the main thread gzipped
              Promise.resolve([
                gzipSync(
                  strToU8(
                    JSON.stringify(
                      JSON.parse(text).map((e: object) => ({ ...e, viaWorker: true })),
                    ),
                  ),
                ),
              ]);
        },
        abort: () => {
          state.aborted = true;
        },
      };
    },
  };
  return { worker, jobs };
}

describe('createReplayStreamEncoder with a gzip worker', () => {
  beforeEach(() => {
    vi.stubGlobal('CompressionStream', undefined); // the main-thread codec is fflate here
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts the serialized text to the job and returns the job's gzip: nothing is compressed on the main thread", async () => {
    const { worker, jobs } = fakeWorker();
    const chunks = await run(worker);
    expect(decoded(chunks)).toEqual(EVENTS.map((e) => ({ ...e, viaWorker: true }))); // the worker's bytes are what ships
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.pushed.join('')).toBe(JSON.stringify(EVENTS));
    expect(jobs[0]?.finished).toBe(true);
  });

  it('carries the same events as the main-thread encoder writes', async () => {
    const viaWorker = decoded(await run(fakeWorker().worker)).map(
      ({ viaWorker: _marker, ...event }: { viaWorker?: boolean }) => event,
    );
    const main = decoded(await run(undefined));
    expect(viaWorker).toEqual(main);
    expect(main.every((e: Record<string, unknown>) => !('viaWorker' in e))).toBe(true);
  });

  it('posts batched text, not one message per small record', async () => {
    const { worker, jobs } = fakeWorker();
    await run(worker, [
      ev(META, 1),
      ev(FULL, 1),
      ...Array.from({ length: 50 }, (_v, i) => ev(INC, 2 + i)),
    ]);
    expect(jobs[0]?.pushed.length).toBeLessThanOrEqual(2);
  });

  it('a big event is posted as it is written, before end()', async () => {
    const { worker, jobs } = fakeWorker();
    const session = createReplayStreamEncoder(worker).begin({ start: undefined, end: 10_000 });
    await session.write(entry(ev(META, 1)));
    await session.write(
      entry({ type: FULL, timestamp: 1, data: { big: 'x'.repeat(100_000) } } as never),
    );
    expect(jobs[0]?.pushed.length).toBe(1);
    await session.end();
  });

  it('a worker that FAILS the report leaves it gzipped on the main thread, from the text it kept: same events, report not lost', async () => {
    const { worker, jobs } = fakeWorker({
      finish: () => Promise.reject(new Error('worker crashed')),
    });
    const chunks = await run(worker);
    expect(decoded(chunks)).toEqual(EVENTS);
    expect(jobs[0]?.finished).toBe(true);
  });

  it('keeps every batch for the fallback, not just the last', async () => {
    const { worker } = fakeWorker({ finish: () => Promise.reject(new Error('late failure')) });
    const many = [
      ev(META, 1),
      { type: FULL, timestamp: 1, data: { big: 'a'.repeat(70_000) } },
      { type: INC, timestamp: 2, data: { big: 'b'.repeat(70_000) } },
      { type: INC, timestamp: 3, data: { big: 'c'.repeat(70_000) } },
    ];
    const out = decoded(await run(worker, many));
    expect(out).toEqual(many);
  });

  it('when the fallback itself fails, end() rejects (as a main-thread failure would) and nothing is left parked', async () => {
    const { worker } = fakeWorker({ finish: () => Promise.reject(new Error('worker crashed')) });
    const aborted = vi.fn(() => Promise.resolve());
    const Native = class {
      writable = {
        getWriter: () => ({
          write: () => Promise.reject(new Error('native broke')),
          close: () => Promise.reject(new Error('native broke')),
          abort: aborted,
        }),
      };
      readable = {
        getReader: () => ({ read: () => new Promise(() => {}), cancel: () => Promise.resolve() }),
      };
    };
    vi.stubGlobal('CompressionStream', Native);
    await expect(run(worker)).rejects.toThrow('native broke');
    expect(aborted).toHaveBeenCalled(); // the native stream is released, not left parked
  });

  it('with no job available (not ready, stopped) the main-thread codec is used from the start', async () => {
    const begin = vi.fn(() => undefined);
    expect(decoded(await run({ begin }))).toEqual(EVENTS);
    expect(begin).toHaveBeenCalledTimes(1);
  });

  it('asks for a job only once a base exists: a stream with no base produces nothing and starts no job', async () => {
    const { worker, jobs } = fakeWorker();
    expect(await run(worker, [ev(INC, 1)])).toEqual([]);
    expect(jobs).toHaveLength(0);
  });

  it('abort() aborts the job and drops the kept text; the session is silent after', async () => {
    const { worker, jobs } = fakeWorker();
    const session = createReplayStreamEncoder(worker).begin({ start: undefined, end: 10_000 });
    await session.write(entry(ev(META, 1)));
    await session.write(entry(ev(FULL, 1)));
    session.abort?.();
    expect(jobs[0]?.aborted).toBe(true);
    expect(await session.end()).toEqual([]);
  });

  it('each lane (session) has its own job', async () => {
    const { worker, jobs } = fakeWorker();
    await Promise.all([run(worker), run(worker)]);
    expect(jobs).toHaveLength(2);
  });
});
