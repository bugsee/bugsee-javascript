import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFetchInterceptor, type FetchTarget } from './fetch-interceptor';

// Round 20 (audit of caller-supplied bytes): the response-body observer reads the chunks of the response's CLONE, which are whatever
// the application's Response stream enqueued (a hand-made `new Response(stream)`, a mock). It summed each chunk's OWN `byteLength`
// and joined them OUTSIDE its guard, in a floated promise: a string chunk, or a Uint8Array subclass whose byteLength lies, threw a
// RangeError there, an UNHANDLED REJECTION in the application. Chunks are now located through the intrinsic getters; one that is not
// bytes makes the body `cant_read_data`; nothing escapes.

type FetchFn = (input: unknown, init?: unknown) => Promise<unknown>;

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};
type Listen = (event: string, listener: (reason: unknown) => void) => void;
const proc = (globalThis as unknown as { process: { on: Listen; off: Listen } }).process;
beforeEach(() => {
  unhandled.length = 0;
  proc.on('unhandledRejection', onUnhandled);
});
afterEach(() => {
  proc.off('unhandledRejection', onUnhandled);
});

/** A response whose clone's body stream yields `chunks` as they are. */
const responseYielding = (chunks: unknown[], onCancel: () => void = () => {}): unknown => ({
  status: 200,
  statusText: 'OK',
  redirected: false,
  headers: { forEach: () => {} },
  clone: () => ({
    body: {
      getReader: () => {
        let i = 0;
        return {
          read: async () =>
            i < chunks.length
              ? { done: false, value: chunks[i++] }
              : { done: true, value: undefined },
          cancel: async () => {
            onCancel();
          },
          releaseLock: () => {},
        };
      },
    },
  }),
});

async function amendmentFor(chunks: unknown[], maxBodyBytes?: number, onCancel?: () => void) {
  let current: FetchFn = async () => responseYielding(chunks, onCancel);
  const target: FetchTarget = {
    get: () => current,
    set: (fn) => {
      current = fn;
    },
  };
  const ic = createFetchInterceptor({
    target,
    ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
  });
  const events: Array<{ stage: NetworkStage; event: NetworkEvent }> = [];
  ic.onAny((stage, event) => events.push({ stage, event }));
  await current('https://api.test/x');
  const later = (globalThis as unknown as { setTimeout: (cb: () => void, ms: number) => void })
    .setTimeout;
  for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => later(() => resolve(), 0));
  ic.stop();
  return events.find((e) => e.event.override === true)?.event.custom;
}

describe('the response-body observer and chunks that are not honest bytes (round 20)', () => {
  it('a string chunk: cant_read_data, no unhandled rejection', async () => {
    expect(await amendmentFor(['text'])).toMatchObject({ no_body_reason: 'cant_read_data' });
    expect(unhandled).toEqual([]);
  });

  // Round 21: the clone's reader is RELEASED (cancelled) when a chunk is not bytes, as on every other early exit: left locked, the
  // tee'd branch buffers the rest of the response for as long as the page lives.
  it('a chunk that is not bytes cancels the clone’s reader (released, not left locked)', async () => {
    let cancels = 0;
    expect(
      await amendmentFor(['text', new Uint8Array([1]), new Uint8Array([2])], undefined, () => {
        cancels += 1;
      }),
    ).toMatchObject({ no_body_reason: 'cant_read_data' });
    expect(cancels).toBe(1);
  });

  it('an honest body read to its end is not cancelled', async () => {
    let cancels = 0;
    expect(
      (
        await amendmentFor([new Uint8Array([104, 105])], undefined, () => {
          cancels += 1;
        })
      )?.body,
    ).toBe('hi');
    expect(cancels).toBe(0);
  });

  it('a Uint8Array subclass whose byteLength lies (small): its REAL bytes, counted and decoded, the getter never read', async () => {
    let reads = 0;
    class Lying extends Uint8Array {
      override get byteLength(): number {
        reads += 1;
        return 1;
      }
    }
    const custom = await amendmentFor([Lying.from([104, 105, 33])]);
    expect(custom?.body).toBe('hi!');
    expect(reads).toBe(0);
    expect(unhandled).toEqual([]);
  });

  it('a lying byteLength never slips past the cap: the REAL size is counted', async () => {
    class Lying extends Uint8Array {
      override get byteLength(): number {
        return 0;
      }
    }
    expect(await amendmentFor([Lying.from([1, 2, 3, 4, 5, 6])], 5)).toMatchObject({
      no_body_reason: 'size_too_large',
    });
  });

  it('an object with the Uint8Array prototype: cant_read_data, never read', async () => {
    let reads = 0;
    const spoof = Object.setPrototypeOf(
      {
        get byteLength() {
          reads += 1;
          return 2;
        },
      },
      Uint8Array.prototype,
    );
    expect(await amendmentFor([spoof])).toMatchObject({ no_body_reason: 'cant_read_data' });
    expect(reads).toBe(0);
    expect(unhandled).toEqual([]);
  });

  it('an ArrayBuffer or a DataView chunk is its bytes', async () => {
    const bytes = new Uint8Array([0, 111, 107]);
    expect(
      (await amendmentFor([bytes.buffer.slice(1), new DataView(bytes.buffer, 1, 1)]))?.body,
    ).toBe('oko');
  });
});
