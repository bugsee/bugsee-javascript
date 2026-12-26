// The per-document FRAME ID of a sub-frame's capture rows (`f` on the `frame` message, #828).
//
// 64 random bits, minted once per frame document. It exists ONLY so native can keep the rows of two frames of one page
// apart (the per-interceptor counters restart at 1 in every document); it is self-declared and carries no trust, which is
// why the no-CSPRNG fallback below is acceptable here and would be wrong for `control-token.ts`.

import { MathFloor } from '@bugsee/util';

/** The shape of a frame id: 16 lowercase hex characters. */
export const FRAME_ID_PATTERN = /^[0-9a-f]{16}$/;

const ID_BYTES = 8;

interface CryptoLike {
  getRandomValues?: (array: Uint8Array) => Uint8Array;
}

const toHex = (bytes: ArrayLike<number>): string => {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] as number).toString(16).padStart(2, '0');
  }
  return hex;
};

let fallbackCounter = 0;

/** A read of a page-patchable builtin (`Date.now`, `Math.random`): a throw is one input fewer, never a throw out of the launch. */
const guardedNumber = (read: () => number): number => {
  try {
    return read();
  } catch {
    return 0;
  }
};

/** No usable CSPRNG: mix the clock (`Date.now`), the time origin, a process-local counter and `Math.random`, so two frames are very unlikely to share one (sibling frames can match on clock and origin; the randomness and counter separate them). */
function fallbackBytes(globalObject: unknown): Uint8Array {
  let origin = 0;
  try {
    const timeOrigin = (globalObject as { performance?: { timeOrigin?: unknown } } | undefined)
      ?.performance?.timeOrigin;
    origin = typeof timeOrigin === 'number' ? timeOrigin : 0;
  } catch {
    origin = 0; // a hostile `performance` is just one input fewer
  }
  fallbackCounter = (fallbackCounter + 1) >>> 0;
  const mix = [MathFloor(guardedNumber(() => Date.now())), MathFloor(origin), fallbackCounter];
  const bytes = new Uint8Array(ID_BYTES);
  for (let i = 0; i < ID_BYTES; i++) {
    const salt = MathFloor(guardedNumber(() => Math.random()) * 256);
    const input = (mix[i % mix.length] as number) >>> ((i >> 1) * 8);
    bytes[i] = (input ^ salt) & 0xff;
  }
  // the counter alone must make consecutive mints differ even if the random draws collide
  bytes[ID_BYTES - 1] = ((bytes[ID_BYTES - 1] as number) ^ fallbackCounter) & 0xff;
  bytes[ID_BYTES - 2] = ((bytes[ID_BYTES - 2] as number) ^ (fallbackCounter >>> 8)) & 0xff;
  return bytes;
}

/**
 * Mint a frame id. CSPRNG first (`crypto.getRandomValues` has no secure-context gate); an all-zero draw (a page that stubbed it)
 * or a throw falls back to the mixed source.
 *
 * @param globalObject the global to read `crypto` and `performance` from (injected for tests; default `globalThis`).
 */
export function mintFrameId(globalObject: unknown = globalThis): string {
  // Every read of the page-reachable `crypto` is inside the guard: a throwing getter degrades to the fallback like a throwing call.
  try {
    const crypto = (globalObject as { crypto?: CryptoLike } | undefined)?.crypto;
    if (typeof crypto?.getRandomValues === 'function') {
      const bytes = new Uint8Array(ID_BYTES);
      crypto.getRandomValues(bytes);
      if (bytes.some((b) => b !== 0)) {
        return toHex(bytes);
      }
    }
  } catch {
    // a hostile `crypto` degrades to the fallback, never to a thrown launch
  }
  return toHex(fallbackBytes(globalObject));
}
