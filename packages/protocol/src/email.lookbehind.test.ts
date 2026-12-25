import { describe, expect, it } from 'vitest';
import { EMAIL_ADDRESS, ROUTE_EMAIL_ADDRESS, redactEmails, replaceRouteEmails } from './email';
import { defaultClock } from './linear-time.test-helper';

// The address rules used to look behind (`(?<![^…])`), which WebKit before 16.4 cannot parse. They consume the boundary character now
// and give it back. The ORIGINAL regexes stay here as the reference and both run on generated input, so "the same redactions" is
// checked, not assumed. (This file may use lookbehind: it runs on Node, never on the floor engines.)
const REF_EMAIL =
  /(?<![^\s/@:?#,;<>()[\]"'])[^\s/@:?#,;<>()[\]"']+(?:@|%40|%2540)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?![\p{L}\p{N}-])/gu;
const REF_ROUTE =
  /(?<![^\s/@:?#])[^\s/@:?#]+(?:@|%40|%2540)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?![\p{L}\p{N}-])/gu;
const MARKER = /%3Credacted%3E@[\p{L}\p{N}.-]+/u;
const REF_PROTECTED = new RegExp(`(${MARKER.source})|${REF_EMAIL.source}`, 'gu');
const refRedact = (text: string, replacement: string): string =>
  text.replace(REF_PROTECTED, (match, kept?: string) => (kept === undefined ? replacement : match));

const PIECES = [
  'a',
  'b',
  'x1',
  '\u00e9',
  '\u00f1',
  '\u4e2d',
  '1',
  '-',
  '.',
  'com',
  'org',
  'io',
  '@',
  '%40',
  '%2540',
  '%25',
  '%3C',
  'example',
  ' ',
  '\n',
  '/',
  ':',
  '?',
  '#',
  ',',
  ';',
  '<',
  '>',
  '(',
  ')',
  '[',
  ']',
  '"',
  "'",
  '&',
  '=',
  '\ud83d\ude00',
  '\ud83d',
  '%3Credacted%3E@host.example.com',
  '%3Credacted%3E@',
  'a@b.com',
  'a@example.com,',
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

const generate = (next: () => number, max: number): string => {
  const n = Math.floor(next() * max);
  let out = '';
  for (let i = 0; i < n; i++) out += PIECES[Math.floor(next() * PIECES.length)] as string;
  return out;
};

const CASES = 60_000;

describe('the address rules without a lookbehind', () => {
  it('redactEmails is the same as the lookbehind original on generated input', () => {
    const next = rng(11);
    let changed = 0;
    for (let i = 0; i < CASES; i++) {
      const text = generate(next, 14);
      const want = refRedact(text, '<r>');
      if (want !== text) changed++;
      expect(redactEmails(text, '<r>'), JSON.stringify(text)).toBe(want);
    }
    expect(changed).toBeGreaterThan(3000);
  });

  it('the route rule is the same as the lookbehind original on generated input', () => {
    const next = rng(12);
    let changed = 0;
    for (let i = 0; i < CASES; i++) {
      const text = generate(next, 14);
      const want = text.replace(REF_ROUTE, '<r>');
      if (want !== text) changed++;
      expect(replaceRouteEmails(text, '<r>'), JSON.stringify(text)).toBe(want);
    }
    expect(changed).toBeGreaterThan(3000);
  });

  it('EMAIL_ADDRESS finds the same addresses, at the same places, as the original (group 1 is the boundary, group 2 the address)', () => {
    const next = rng(13);
    for (let i = 0; i < CASES; i++) {
      const text = generate(next, 14);
      const want = [...text.matchAll(REF_EMAIL)].map((m) => `${m.index}|${m[0]}`);
      const got = [...text.matchAll(EMAIL_ADDRESS)].map(
        (m) => `${m.index + (m[1] as string).length}|${m[2]}`,
      );
      expect(got, JSON.stringify(text)).toEqual(want);
    }
  });

  it('ROUTE_EMAIL_ADDRESS finds the same addresses, at the same places, as the original', () => {
    const next = rng(14);
    for (let i = 0; i < CASES; i++) {
      const text = generate(next, 14);
      const want = [...text.matchAll(REF_ROUTE)].map((m) => `${m.index}|${m[0]}`);
      const got = [...text.matchAll(ROUTE_EMAIL_ADDRESS)].map(
        (m) => `${m.index + (m[1] as string).length}|${m[2]}`,
      );
      expect(got, JSON.stringify(text)).toEqual(want);
    }
  });

  it.each([
    ['a marker right after a boundary keeps its host', ' %3Credacted%3E@host.example.com x'],
    ['a marker at the start of the text', '%3Credacted%3E@host.example.com'],
    ['a marker glued to a word is an address (as before)', 'x%3Credacted%3E@host.example.com'],
    ['two addresses split by a comma', 'a@b.com,c@d.org'],
    ['an address after a comma and a quote', `say "a@b.com",'c@d.org'`],
    ['a boundary character that ends an earlier match', 'a@b.com)c@d.org'],
  ])('%s', (_name, text) => {
    expect(redactEmails(text, '<r>')).toBe(refRedact(text, '<r>'));
    expect(replaceRouteEmails(text, '<r>')).toBe(text.replace(REF_ROUTE, '<r>'));
  });

  it('stays linear on a long run of address characters', () => {
    const text = `${'a'.repeat(100_000)} x`;
    const started = defaultClock();
    redactEmails(text);
    replaceRouteEmails(text, '<r>');
    expect(defaultClock() - started).toBeLessThan(2000); // CPU time in ms
  });
});
