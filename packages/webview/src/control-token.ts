import { PinnedGlobalThis, ReflectApply } from '@bugsee/util';

// The per-session CONTROL TOKEN.
//
// Deliberately NOT `randomId()` from @bugsee/util, even though it produces the same 32-hex-char shape.
// That helper's own header states "Context/correlation ids are NOT security tokens, so the fallback is
// safe" — true of a correlation id, false of this. Its fallback is `Math.random()`, and it is reached far
// more often here than the helper's Node-only framing suggests: `crypto.randomUUID` is exposed ONLY in
// secure contexts, while Android WebViews routinely host `http://`, `content://` and
// `loadDataWithBaseURL(null, …)` content. The attacker is a script in the SAME REALM, so it can sample
// `Math.random()` and recover V8's generator state.
//
// `crypto.getRandomValues` carries no secure-context gate, which is why it is the primitive used here.
//
// Returning `undefined` when no CSPRNG exists is the load-bearing decision: a FORGEABLE token is worse
// than none, because a forged-but-correct one passes the check, ARMS the one-way latch, and thereafter
// gets native's own control rejected — the defence inverted into a lockout. No CSPRNG must therefore mean
// "no authentication" (the documented pre-upgrade state), never "authentication the page can predict".

/** The token length in bytes — 128 bits, as the design specifies. */
const TOKEN_BYTES = 16;

interface CryptoLike {
  getRandomValues?: (array: Uint8Array) => Uint8Array;
}

// The token is a secret of the session, and the page owns the built-ins it is made with (#859): a patched `crypto.getRandomValues` receives the very buffer
// the token is read from (or makes it predictable), a patched `%TypedArray%.prototype.every`/iterator, `Number.prototype.toString` or `String.prototype.padStart`
// rebuilds it byte by byte. So the CSPRNG method is pinned at module load, and the rest is plain loops and a table: no method of a global prototype is
// called with a byte of the token.
// The `Uint8Array` constructor, the `crypto` object and the global itself are pinned too: each is a writable global binding, and a page that replaced one after load
// would otherwise keep the buffer the token is read from (or hand back its own `crypto`).
const PinnedUint8Array = Uint8Array;
const pinnedCrypto: CryptoLike | undefined = (PinnedGlobalThis as { crypto?: CryptoLike }).crypto;
const pinnedGetRandomValues: ((array: Uint8Array) => Uint8Array) | undefined = (() => {
  try {
    const method = pinnedCrypto?.getRandomValues;
    return typeof method === 'function' ? method : undefined;
    /* v8 ignore start -- a throwing `crypto` getter at module load: defensive only (the realm is not hostile before page script runs) */
  } catch {
    return undefined;
  }
  /* v8 ignore stop */
})();
const HEX_DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c', 'd', 'e', 'f'];

/**
 * Mint a 128-bit control token as lowercase hex, or `undefined` when no CSPRNG is available.
 *
 * @param globalObject the global to read `crypto` from (injected for tests; default `globalThis`).
 */
export function mintControlToken(globalObject: unknown = PinnedGlobalThis): string | undefined {
  // The realm's own global is read through what was pinned at load; an injected one (tests) is read as given.
  const own = globalObject === PinnedGlobalThis;
  const crypto = own ? pinnedCrypto : (globalObject as { crypto?: CryptoLike } | undefined)?.crypto;
  if (typeof crypto?.getRandomValues !== 'function') {
    return undefined;
  }
  const bytes = new PinnedUint8Array(TOKEN_BYTES);
  try {
    // The realm's own CSPRNG (the default global) is called through the method pinned at load; an injected one (tests) is its own.
    if (own && pinnedGetRandomValues !== undefined) {
      ReflectApply(pinnedGetRandomValues, crypto, [bytes]);
    } else {
      crypto.getRandomValues(bytes);
    }
  } catch {
    return undefined; // a hostile or exotic `crypto` degrades to "no token", never to a thrown launch()
  }
  // A page can supply its own `crypto.getRandomValues`. One that returns the buffer untouched would yield
  // the constant '00…0' — correctly formatted and completely guessable — so an all-zero draw is refused.
  // (A real CSPRNG produces all-zero 128 bits with probability 2^-128.)
  let any = 0;
  let hex = '';
  for (let i = 0; i < TOKEN_BYTES; i += 1) {
    const byte = bytes[i] as number;
    any |= byte;
    hex += (HEX_DIGITS[byte >> 4] as string) + (HEX_DIGITS[byte & 15] as string);
  }
  return any === 0 ? undefined : hex;
}
