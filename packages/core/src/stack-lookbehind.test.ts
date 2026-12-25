import { sanitizeUrl } from '@bugsee/protocol';
import { describe, expect, it } from 'vitest';
import { cpuNowMs } from './cpu-clock.test-helper';
import { EVAL_LOCAL_ORIGIN_OPEN, EVAL_WRAPPED_URL, openUrlStart, sanitizeFreeUrls } from './stack';

// The stack scrubbers used to carry four regex literals with lookbehind, which WebKit before 16.4 cannot even PARSE (the whole
// injectable bundle is then dead). They are written without one now; these tests keep the ORIGINAL lookbehind regexes as the
// reference and run both against each other on a lot of generated, delimiter-heavy input, so "the same results" is checked,
// not assumed. (This file may use lookbehind: it runs on Node, never on the floor engines.)
const REF_EVAL_WRAPPED_URL =
  /\(((?:(?:blob|filesystem):)?[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*?)((?::\d+:\d+)?)(?<!\))\)(?=\)*(?:,\s|$))/g;
const REF_EVAL_LOCAL_ORIGIN_OPEN =
  /\(((?:file:\/\/|\/|[A-Za-z]:[\\/]|\\\\)[\s\S]{0,4096}?)((?::\d+:\d+)?)(?<!\))\)(?=\)*(?:,\s|$))/g;
const REF_FREE_URL = /(?<![A-Za-z0-9+.-])(?:(?:blob|filesystem):)?[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+/g;
const REF_FREE_URL_START =
  /(?<![A-Za-z0-9+.-])(?:(?:blob|filesystem):)?[A-Za-z][A-Za-z0-9+.-]*:\/\//g;

/** mulberry32: a seeded generator, so a failure names a reproducible input. */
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

const PIECES = [
  '(',
  ')',
  '))',
  ':',
  ':1:2',
  ':12:3',
  '1',
  '/',
  '//',
  'a',
  'b',
  'x.js',
  ',',
  ', ',
  ' ',
  '\n',
  'https://',
  'http://',
  'blob:',
  'filesystem:',
  'a://',
  'file://',
  'C:/',
  'C:\\',
  '\\\\',
  '.',
  '+',
  '-',
  '?q=(1)',
  'eval at f ',
  '<anonymous>',
  '@',
  '%',
];

function generate(next: () => number, maxPieces: number): string {
  const n = Math.floor(next() * maxPieces);
  let out = '';
  for (let i = 0; i < n; i++) out += PIECES[Math.floor(next() * PIECES.length)] as string;
  return out;
}

/** Text shaped like a wrapper (an opening `(`, an origin, a random body, a random closing), so the matching paths are exercised. */
function wrapperShaped(next: () => number, origin: string): string {
  const closers = [
    ')',
    ':1:2)',
    '))',
    ':1:2))',
    '), ',
    ':1:2), <anonymous>',
    ')), ',
    '):1:2)',
    ')) ,',
  ];
  const pick = (list: string[]): string => list[Math.floor(next() * list.length)] as string;
  return `${generate(next, 3)}(${origin}${generate(next, 6)}${pick(closers)}${generate(next, 3)}`;
}

const CASES = 60_000;

const matches = (re: RegExp, text: string): string[] =>
  [...text.matchAll(re)].map((m) => `${m.index}|${m[0]}|${m[1]}|${m[2]}`);

describe('EVAL_WRAPPED_URL without a lookbehind', () => {
  it('finds the same matches (position, text, both groups) as the lookbehind original on generated input', () => {
    const next = rng(1);
    let nonEmpty = 0;
    for (let i = 0; i < CASES; i++) {
      const text = i % 2 === 0 ? generate(next, 16) : wrapperShaped(next, 'https://');
      const got = matches(EVAL_WRAPPED_URL, text);
      const want = matches(REF_EVAL_WRAPPED_URL, text);
      if (want.length > 0) nonEmpty++;
      expect(got, JSON.stringify(text)).toEqual(want);
    }
    expect(nonEmpty).toBeGreaterThan(500); // the generator reaches real wrappers, not only misses
  });

  it.each([
    ['a position closes a URL that ends in `)`', '(https://x.com/a(b):1:2), <anonymous>'],
    ['a `)` run is not a wrapper end by itself', '(https://x.com/a))), <anonymous>'],
    ['the empty URL part (scheme only)', '(https://), <anonymous>'],
    ['a nested eval', '(https://x.com/a.js:1:2))), <anonymous>'],
    ['no closing', '(https://x.com/a.js:1:2'],
  ])('%s', (_name, text) => {
    expect(matches(EVAL_WRAPPED_URL, text)).toEqual(matches(REF_EVAL_WRAPPED_URL, text));
  });

  it('stays linear on a long run of `)`', () => {
    const text = `(https://x.com/${')'.repeat(100_000)} x`;
    const started = cpuNowMs();
    matches(EVAL_WRAPPED_URL, text);
    expect(cpuNowMs() - started).toBeLessThan(2000);
  });
});

describe('EVAL_LOCAL_ORIGIN_OPEN without a lookbehind', () => {
  it('stays linear on a long run of `)` (the closing paren must not follow another one)', () => {
    // Without that rule every `(/` start scans its whole `)` run before failing: 40 starts over 4000 `)` take about 400 ms against about 1 ms.
    for (const text of [`${'(/'.repeat(40)}${')'.repeat(4000)}x`]) {
      const started = cpuNowMs();
      matches(EVAL_LOCAL_ORIGIN_OPEN, text);
      expect(cpuNowMs() - started).toBeLessThan(150);
    }
  });

  it('finds the same matches as the lookbehind original on generated input', () => {
    const next = rng(2);
    let nonEmpty = 0;
    for (let i = 0; i < CASES; i++) {
      const text =
        i % 2 === 0
          ? generate(next, 16)
          : wrapperShaped(
              next,
              ['/', 'file://', 'C:/', '\\\\', '/srv'][Math.floor(next() * 5)] as string,
            );
      const got = matches(EVAL_LOCAL_ORIGIN_OPEN, text);
      const want = matches(REF_EVAL_LOCAL_ORIGIN_OPEN, text);
      if (want.length > 0) nonEmpty++;
      expect(got, JSON.stringify(text)).toEqual(want);
    }
    expect(nonEmpty).toBeGreaterThan(500);
  });

  it('honours the 4096 cap exactly like the original (a `)` at the cap, one past it)', () => {
    for (const n of [4094, 4095, 4096, 4097]) {
      const text = `(/${'a'.repeat(n)}), x`;
      expect(matches(EVAL_LOCAL_ORIGIN_OPEN, text), String(n)).toEqual(
        matches(REF_EVAL_LOCAL_ORIGIN_OPEN, text),
      );
      const closed = `(/${'a'.repeat(n - 1)})):1:2), x`;
      expect(matches(EVAL_LOCAL_ORIGIN_OPEN, closed), `closed ${n}`).toEqual(
        matches(REF_EVAL_LOCAL_ORIGIN_OPEN, closed),
      );
    }
  });
});

describe('free URL scanning without a lookbehind', () => {
  it('picks the same URLs (what is sanitized, and where) as the lookbehind original on generated input', () => {
    const next = rng(3);
    let changed = 0;
    for (let i = 0; i < CASES; i++) {
      const text = generate(next, 16);
      // the reference walk: the same sanitizer, on the matches of the original lookbehind regex
      const reference = text.replace(REF_FREE_URL, (url) => sanitizeUrl(url));
      if (reference !== text) changed++;
      expect(sanitizeFreeUrls(text), JSON.stringify(text)).toBe(reference);
    }
    expect(changed).toBeGreaterThan(200);
  });

  it('openUrlStart finds the same last scheme start as the original, `a://b://` included', () => {
    const refStart = (text: string): number => {
      let start = -1;
      for (const match of text.matchAll(REF_FREE_URL_START)) start = match.index;
      if (start < 0) return -1;
      return /\s/.test(text.slice(start)) ? -1 : start;
    };
    expect(openUrlStart('a://b://')).toBe(refStart('a://b://'));
    expect(openUrlStart('a://b://')).toBe(4);
    const next = rng(4);
    for (let i = 0; i < CASES; i++) {
      const text = generate(next, 16);
      expect(openUrlStart(text), JSON.stringify(text)).toBe(refStart(text));
    }
  });
});
