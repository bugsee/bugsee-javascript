import { CaptureDataEntryBase } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { createPixelVideoController, encodePixelVideo } from './pixel-video-controller';
import type { VideoCaptureSource } from './video-capture';

// Round 20 (audit of caller-supplied bytes): the pixel video is what the HOST's injected `encode` (or MediaRecorder) returns, and it
// went into the bundle as it was: checked by `instanceof Uint8Array` and its own `length`. An object with the Uint8Array prototype
// and ftyp-looking indices passed and reached the zip writer (the report lost); a real Uint8Array whose own `length` lies was walked
// by what it claimed. The controller now takes the bytes through the intrinsic getters: a plain view of the real bytes, or dropped.

const MP4 = [0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 1];

function controllerOver(data: unknown, onError = vi.fn()) {
  const source: VideoCaptureSource = {
    start() {},
    stop() {},
    clear() {},
    snapshot: async (now: number) => [new CaptureDataEntryBase('video', now, data)],
  };
  return { controller: createPixelVideoController({ source, onError }), onError };
}

describe('the pixel video from a host encoder is read through the intrinsic getters (round 20)', () => {
  it('a Uint8Array subclass whose length lies: its REAL bytes leave, as a plain Uint8Array, the getter never read', async () => {
    let reads = 0;
    class Lying extends Uint8Array {
      override get length(): number {
        reads += 1;
        return 2 ** 32 - 1;
      }
    }
    const { controller, onError } = controllerOver(Lying.from(MP4));
    await controller.start();
    const [entry] = await controller.snapshot(1);
    const data = entry?.data as Uint8Array;
    expect(Object.getPrototypeOf(data)).toBe(Uint8Array.prototype);
    expect([...data]).toEqual(MP4);
    expect(encodePixelVideo([data])).toBe(data);
    expect(onError).not.toHaveBeenCalled();
    expect(reads).toBe(0);
  });

  it('an object with the Uint8Array prototype and ftyp-looking indices is dropped as not bytes, never read', async () => {
    let reads = 0;
    const spoof = Object.setPrototypeOf(
      {
        get length() {
          reads += 1;
          return 13;
        },
        ...Object.fromEntries(MP4.map((byte, i) => [i, byte])),
      },
      Uint8Array.prototype,
    );
    const { controller, onError } = controllerOver(spoof);
    await controller.start();
    expect(await controller.snapshot(1)).toEqual([]);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
      'pixel video dropped: the payload is not bytes; the SDK ships video.mp4 (H.264) only',
    );
    expect(reads).toBe(0);
  });

  it("the entry left is a copy: it keeps the source entry's lane (its display) and class; the source's own entry is untouched", async () => {
    const original = new CaptureDataEntryBase('video', 3, new DataView(new Uint8Array(MP4).buffer));
    original.lane = '2';
    const source: VideoCaptureSource = {
      start() {},
      stop() {},
      clear() {},
      snapshot: async () => [original],
    };
    const controller = createPixelVideoController({ source });
    await controller.start();
    const [entry] = await controller.snapshot(3);
    expect(entry).not.toBe(original);
    expect(entry).toBeInstanceOf(CaptureDataEntryBase);
    expect([entry?.type, entry?.timestamp, (entry as CaptureDataEntryBase).lane]).toEqual([
      'video',
      3,
      '2',
    ]);
    expect([...(entry?.data as Uint8Array)]).toEqual(MP4);
    expect(original.data).toBeInstanceOf(DataView);
  });

  it('an ArrayBuffer or a DataView of MP4 bytes leaves as its bytes; the entry keeps its type and time', async () => {
    for (const data of [
      new Uint8Array(MP4).buffer,
      new DataView(new Uint8Array([9, ...MP4]).buffer, 1),
    ]) {
      const { controller } = controllerOver(data);
      await controller.start();
      const [entry] = await controller.snapshot(7);
      expect([entry?.type, entry?.timestamp]).toEqual(['video', 7]);
      expect([...(entry?.data as Uint8Array)]).toEqual(MP4);
    }
  });
});
