import { describe, expect, it, vi } from 'vitest';
import bridgeSchema from '../bridge-protocol.schema.json' with { type: 'json' };
import { FRAME_ID_PATTERN, mintFrameId } from './frame-id';

const cryptoOf = (fill: (a: Uint8Array) => void) =>
  ({
    crypto: {
      getRandomValues: (a: Uint8Array) => {
        fill(a);
        return a;
      },
    },
  }) as unknown;

describe('mintFrameId', () => {
  it('is 16 lowercase hex characters (64 bits) drawn from the CSPRNG, byte for byte', () => {
    const id = mintFrameId(
      cryptoOf((a) => {
        a.set([0x00, 0x01, 0x0a, 0xff, 0x10, 0x20, 0x30, 0x9f]);
      }),
    );
    expect(id).toBe('00010aff1020309f');
    expect(id).toMatch(FRAME_ID_PATTERN);
  });

  it('by default draws from the real CSPRNG of the realm', () => {
    const spy = vi.spyOn(globalThis.crypto, 'getRandomValues');
    try {
      expect(mintFrameId()).toMatch(FRAME_ID_PATTERN);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('draws fresh bytes each time: two real mints differ', () => {
    expect(mintFrameId()).not.toBe(mintFrameId());
  });

  it('refuses an all-zero draw (a stubbed getRandomValues) and falls back, still well-formed', () => {
    const id = mintFrameId(cryptoOf(() => undefined));
    expect(id).toMatch(FRAME_ID_PATTERN);
    expect(id).not.toBe('0000000000000000');
  });

  it('falls back when there is no crypto at all, and when getRandomValues throws', () => {
    expect(mintFrameId({})).toMatch(FRAME_ID_PATTERN);
    expect(mintFrameId(undefined)).toMatch(FRAME_ID_PATTERN);
    const throwing = {
      crypto: {
        getRandomValues: () => {
          throw new Error('hostile');
        },
      },
    };
    expect(mintFrameId(throwing)).toMatch(FRAME_ID_PATTERN);
  });

  it('the fallback differs between calls (counter + randomness), even in one millisecond', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      seen.add(mintFrameId({}));
    }
    expect(seen.size).toBe(200);
  });
});

describe('mintFrameId fallback determinism', () => {
  it('two mints in the same millisecond with identical randomness still differ (the counter)', () => {
    vi.spyOn(Date, 'now').mockReturnValue(0);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const a = mintFrameId({});
      const b = mintFrameId({});
      expect(a).toMatch(FRAME_ID_PATTERN);
      expect(a).not.toBe(b);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('a throwing `crypto` getter, a throwing `getRandomValues` getter, and a revoked proxy all fall back, never throw', () => {
    const noCryptoGetter = {
      get crypto(): never {
        throw new Error('crypto getter');
      },
    };
    const noMethodGetter = {
      crypto: {
        get getRandomValues(): never {
          throw new Error('method getter');
        },
      },
    };
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    for (const hostile of [noCryptoGetter, noMethodGetter, { crypto: proxy }, proxy]) {
      expect(mintFrameId(hostile)).toMatch(FRAME_ID_PATTERN);
    }
    // and the fallback really ran (distinct from a CSPRNG draw): two mints differ by the counter
    expect(mintFrameId(noCryptoGetter)).not.toBe(mintFrameId(noCryptoGetter));
  });

  it('a throwing `Date.now` or `Math.random` is one input fewer, never a throw', () => {
    vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('hostile clock');
    });
    vi.spyOn(Math, 'random').mockImplementation(() => {
      throw new Error('hostile random');
    });
    try {
      expect(mintFrameId({})).toMatch(FRAME_ID_PATTERN);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('a hostile `performance` (throwing getter) is one input fewer, never a throw', () => {
    const hostile = {
      get performance(): never {
        throw new Error('hostile');
      },
    };
    expect(mintFrameId(hostile)).toMatch(FRAME_ID_PATTERN);
  });
});

describe('mintFrameId fallback, exact bytes', () => {
  it('mixes the clock, the time origin and the counter into fixed positions (fresh module: counter starts at 1)', async () => {
    vi.resetModules();
    const fresh = await import('./frame-id');
    vi.spyOn(Date, 'now').mockReturnValue(0x01020304);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const g = { performance: { timeOrigin: 0x05060708 } };
      expect(fresh.mintFrameId(g)).toBe('0408000306000104'); // counter 1
      expect(fresh.mintFrameId(g)).toBe('0408000306000107'); // counter 2
      for (let i = 3; i <= 255; i++) {
        fresh.mintFrameId(g);
      }
      expect(fresh.mintFrameId(g)).toBe('0408010306000005'); // counter 256: the high counter byte moves
      vi.spyOn(Math, 'random').mockReturnValue(0.5); // salt 128 in every byte
      expect(fresh.mintFrameId(g)).toBe('8488818386808084'); // counter 257, salt 0x80 in every byte
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('FRAME_ID_PATTERN', () => {
  it('is the very pattern the wire schema gives `f` (they cannot drift apart)', () => {
    expect(bridgeSchema.definitions.frame.properties.f.pattern).toBe(FRAME_ID_PATTERN.source);
  });

  it('accepts exactly 16 lowercase hex characters', () => {
    expect(FRAME_ID_PATTERN.test('9f3c1a0b7d2e44a1')).toBe(true);
    expect(FRAME_ID_PATTERN.test('9F3C1A0B7D2E44A1')).toBe(false);
    expect(FRAME_ID_PATTERN.test('9f3c1a0b7d2e44a')).toBe(false);
    expect(FRAME_ID_PATTERN.test('9f3c1a0b7d2e44a11')).toBe(false);
    expect(FRAME_ID_PATTERN.test('9f3c1a0b7d2e44ag')).toBe(false);
  });
});
