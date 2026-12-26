import { describe, expect, it } from 'vitest';
import { sha256HexSyncShort } from './sha256-sync';

// Vectors shared with bugsee/specs network.md (`urlKey`): iOS and Android verify their own implementations against them.
const SPEC_VECTORS: ReadonlyArray<readonly [string, string]> = [
  ['https://example.com/a.js', 'b9ae8e6b06af5a3b'],
  ['https://example.com:443/a.js', '84c67b176f68cd72'],
  ['https://example.com/a.js?v=1&x=%20y', 'c93409be893f8e66'],
  ['https://example.com/caf\u00e9/\u65e5\u672c.png?q=\u00fc', '6f9c080c559eb2d4'],
  ['http://127.0.0.1:8080/i.png', '32d9bbf2a1625b7a'],
];

// Digests below were produced with node:crypto (first 16 hex chars of SHA-256 over the UTF-8 bytes).
const PADDING_VECTORS: ReadonlyArray<readonly [number, string]> = [
  [1, '2d711642b726b044'],
  [54, '45f316e10b2c99ab'],
  [55, 'd5e285683cd4efc0'],
  [56, '04c26261370ee754'],
  [57, 'ae14a2563ccf969d'],
  [63, '75220b47218278e6'],
  [64, '7ce100971f64e700'],
  [65, '9537c5fdf120482f'],
  [119, '000b48d4edf0fa7b'],
  [120, '13f05a0b594787f5'],
  [121, '79072a47bfaa54e6'],
  [1000, '44f8354494a5ba03'],
  [5000, 'c59d3c0480cc2d71'],
];
// A lone surrogate encodes as U+FFFD (EF BF BD), exactly like TextEncoder.
const UNICODE_VECTORS: ReadonlyArray<readonly [string, string]> = [
  ['\u00e9', '4a99557e4033c353'],
  ['\u20ac', 'c4cc90ed3d26f12d'],
  ['\u{1F600}', 'f0443a342c5ef547'],
  ['a\uD800b', '05087813392efc16'],
  ['\uDC00', '83d544ccc223c057'],
  ['\uD83D', '83d544ccc223c057'],
];

describe('sha256HexSyncShort', () => {
  it.each(SPEC_VECTORS)('matches the spec vector for %s', (input, expected) => {
    expect(sha256HexSyncShort(input)).toBe(expected);
  });

  it('is the first 16 hex chars of the FIPS SHA-256 of the empty string and of "abc"', () => {
    expect(sha256HexSyncShort('')).toBe('e3b0c44298fc1c14');
    expect(sha256HexSyncShort('abc')).toBe('ba7816bf8f01cfea');
  });

  it.each(
    PADDING_VECTORS,
  )('agrees with node:crypto at the padding boundary of %i bytes', (n, expected) => {
    expect(sha256HexSyncShort('x'.repeat(n))).toBe(expected);
  });

  it.each(UNICODE_VECTORS)('encodes UTF-8 like TextEncoder (%j)', (text, expected) => {
    expect(sha256HexSyncShort(text)).toBe(expected);
  });
});
