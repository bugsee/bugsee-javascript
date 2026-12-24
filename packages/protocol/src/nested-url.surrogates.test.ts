import { describe, expect, it } from 'vitest';
import { replaceLoneSurrogates } from './nested-url';

// The original, with a lookbehind. Reference only: this file runs on Node, never on the floor engines.
const REFERENCE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

const UNITS = [
  '\ud800',
  '\udbff',
  '\udc00',
  '\udfff',
  'a',
  'b',
  '\ud83d\ude00',
  ' ',
  '%',
  '\u00e9',
];

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('replaceLoneSurrogates', () => {
  it.each([
    ['no surrogates', 'abc', 'abc'],
    ['a pair is kept', '\ud83d\ude00', '\ud83d\ude00'],
    ['a lone high', 'a\ud83db', 'a\ufffdb'],
    ['a lone low', 'a\ude00b', 'a\ufffdb'],
    ['high high low: the first is lone', '\ud83d\ud83d\ude00', '\ufffd\ud83d\ude00'],
    ['high low low: the last is lone', '\ud83d\ude00\ude00', '\ud83d\ude00\ufffd'],
    ['low then high (reversed pair): both lone', '\ude00\ud83d', '\ufffd\ufffd'],
    ['a trailing high', 'x\ud83d', 'x\ufffd'],
    ['a leading low', '\ude00x', '\ufffdx'],
    ['empty', '', ''],
  ])('%s', (_name, input, expected) => {
    expect(replaceLoneSurrogates(input)).toBe(expected);
  });

  it('is the same as the lookbehind original on generated input', () => {
    const next = rng(7);
    let changed = 0;
    for (let i = 0; i < 40_000; i++) {
      const n = Math.floor(next() * 10);
      let text = '';
      for (let k = 0; k < n; k++) text += UNITS[Math.floor(next() * UNITS.length)] as string;
      const want = text.replace(REFERENCE, '\ufffd');
      if (want !== text) changed++;
      expect(replaceLoneSurrogates(text), JSON.stringify(text)).toBe(want);
    }
    expect(changed).toBeGreaterThan(2000);
  });
});
