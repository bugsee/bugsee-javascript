import { afterEach, describe, expect, it, vi } from 'vitest';
import { redactEmails, replaceRouteEmails } from './email';

// The rules as they were built at load, with no early exit: the reference the lazy ones must match exactly.
const EMAIL_BOUNDARY = String.raw`\s/@:?#,;<>()[\]"'`;
const ROUTE_BOUNDARY = String.raw`\s/@:?#`;
const ADDRESS_REST = String.raw`(?:@|%40|%2540)[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?![\p{L}\p{N}-])`;
const MARKER = String.raw`%3Credacted%3E@[\p{L}\p{N}.-]+`;
const REF_ROUTE = new RegExp(`(^|[${ROUTE_BOUNDARY}])([^${ROUTE_BOUNDARY}]+${ADDRESS_REST})`, 'gu');
const REF_PROTECTED_OR_ADDRESS = new RegExp(
  `(${MARKER})|(^|[${EMAIL_BOUNDARY}])(?!${MARKER})([^${EMAIL_BOUNDARY}]+${ADDRESS_REST})`,
  'gu',
);
const refRedact = (text: string): string =>
  text.replace(REF_PROTECTED_OR_ADDRESS, (match, kept?: string, before?: string) =>
    kept === undefined ? `${before}<r>` : match,
  );
const refRoute = (text: string): string =>
  text.replace(REF_ROUTE, (_match, before: string) => `${before}<r>`);

/** Real and look-alike separators, encodings, boundaries, domain pieces, lone and paired surrogates. */
const FRAGMENTS = [
  '@',
  '＠',
  '﹫',
  '%40',
  '%2540',
  '%252540',
  '%25%34%30',
  '%EF%BC%A0',
  '％40',
  '%4',
  '%',
  '40',
  '%3Credacted%3E@',
  '%3Credacted%3E',
  'a',
  'bo',
  'x.y',
  'example',
  '.com',
  '.co',
  '.c',
  '.',
  '-',
  '+',
  '_',
  '2',
  'é',
  'пример',
  '.рф',
  '中',
  '𝕒',
  'ǅ',
  'ᵃ',
  ' ',
  '\u00a0',
  '\u2028',
  '\n',
  '\u0000',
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
  '=',
  '&',
  '\ud800',
  '\udc00',
  '\udbff',
  '．',
  '。',
];

function generator(seed: number): () => string {
  let state = seed;
  const next = (bound: number): number => {
    state = (Math.imul(state, 48271) >>> 0) % 0x7fffffff;
    return state % bound;
  };
  const piece = (): string => FRAGMENTS[next(FRAGMENTS.length)] as string;
  return () => {
    // Half the cases are free soup; half are built around a separator so that many of them are addresses.
    const soup = (max: number): string => Array.from({ length: next(max) }, piece).join('');
    if (next(2) === 0) return soup(14);
    const at = ['@', '%40', '%2540', '＠', '﹫', '%252540', '％40'][next(7)] as string;
    return `${soup(4)}ann${at}example${next(2) === 0 ? '.com' : soup(3)}${soup(4)}`;
  };
}

describe('the lazily built address rules give the results of the ones built at load', () => {
  it.each([1, 2, 3])('on a generated corpus, seed %i', (seed) => {
    const make = generator(seed);
    let redacted = 0;
    let routed = 0;
    let skipped = 0;
    for (let i = 0; i < 40_000; i++) {
      const text = make();
      const wantRedacted = refRedact(text);
      const wantRoute = refRoute(text);
      if (wantRedacted !== text) redacted++;
      if (wantRoute !== text) routed++;
      // Nothing without one of the two characters can be an address: the premise of the early exit.
      if (!text.includes('@') && !text.includes('%')) {
        skipped++;
        expect([wantRedacted, wantRoute]).toEqual([text, text]);
      }
      expect(redactEmails(text, '<r>'), JSON.stringify(text)).toBe(wantRedacted);
      expect(replaceRouteEmails(text, '<r>'), JSON.stringify(text)).toBe(wantRoute);
    }
    expect(redacted).toBeGreaterThan(3000);
    expect(routed).toBeGreaterThan(3000);
    expect(skipped).toBeGreaterThan(3000);
  });

  it('no single code point other than "@" makes an address of the text around it', () => {
    const matched: number[] = [];
    for (let code = 0; code <= 0x10ffff; code++) {
      const text = `ann${String.fromCodePoint(code)}example.com`;
      if (refRedact(text) !== text || refRoute(text) !== text) matched.push(code);
    }
    expect(matched).toEqual(['@'.codePointAt(0)]);
  }, 120_000);
});

describe('building the address rules', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  /** A fresh copy of the module, loaded while `RegExp` counts what is built through it. */
  async function load(): Promise<{ email: typeof import('./email'); built: () => number }> {
    let count = 0;
    class CountingRegExp extends RegExp {
      constructor(pattern: string | RegExp, flags?: string) {
        super(pattern, flags);
        // only the address rules: what the module's imports build at load is not theirs
        if (String(pattern).includes('%2540')) count++;
      }
    }
    vi.resetModules();
    vi.stubGlobal('RegExp', CountingRegExp);
    const email = await import('./email');
    return { email, built: () => count };
  }

  it('builds nothing at load, nor for a text with neither "@" nor "%"', async () => {
    const { email, built } = await load();
    expect(built()).toBe(0);
    expect(email.redactEmails('TypeError: x is not a function at a.com')).toBe(
      'TypeError: x is not a function at a.com',
    );
    expect(email.replaceRouteEmails('/users/12/orders', ':email')).toBe('/users/12/orders');
    expect(built()).toBe(0);
  });

  it.each(['@', '%40', '%2540'])('builds each rule once, at its first text with %j', async (at) => {
    const { email, built } = await load();
    expect(email.redactEmails(`ann${at}example.com`)).toBe('<redacted>');
    expect(built()).toBe(1);
    expect(email.redactEmails(`bo${at}example.com`)).toBe('<redacted>');
    expect(built()).toBe(1);
    expect(email.replaceRouteEmails(`/u/ann${at}example.com`, ':email')).toBe('/u/:email');
    expect(email.replaceRouteEmails(`/u/bo${at}example.com`, ':email')).toBe('/u/:email');
    expect(built()).toBe(2);
    expect(email.emailAddress()).toBe(email.emailAddress());
    expect(email.routeEmailAddress()).toBe(email.routeEmailAddress());
    expect(built()).toBe(3);
  });

  it('builds with the `RegExp` of load time, not one the page put there afterwards', async () => {
    const { email, built } = await load();
    vi.stubGlobal(
      'RegExp',
      class {
        constructor() {
          throw new Error('the page took over');
        }
      },
    );
    expect(email.redactEmails('ann@example.com')).toBe('<redacted>');
    expect(built()).toBe(1);
  });

  it('still redacts when `String.prototype.includes` was already broken at load', async () => {
    const real = String.prototype.includes;
    vi.spyOn(String.prototype, 'includes').mockImplementation(function (this: string, part, from) {
      return part === '@' || part === '%' ? false : real.call(this, part, from);
    });
    const { email } = await load();
    const redacted = email.redactEmails('ann@example.com');
    const route = email.replaceRouteEmails('/u/ann%40example.com', ':email');
    vi.restoreAllMocks();
    expect(redacted).toBe('<redacted>');
    expect(route).toBe('/u/:email');
  });

  it('still redacts when `Reflect.construct` was already broken at load', async () => {
    vi.spyOn(Reflect, 'construct').mockImplementation(() => ({}));
    const { email } = await load();
    const redacted = email.redactEmails('ann@example.com');
    const route = email.replaceRouteEmails('/u/ann%40example.com', ':email');
    vi.restoreAllMocks();
    expect(redacted).toBe('<redacted>');
    expect(route).toBe('/u/:email');
  });

  it('still redacts when the page replaces `String.prototype.includes` afterwards', () => {
    vi.spyOn(String.prototype, 'includes').mockReturnValue(false);
    const redacted = redactEmails('ann@example.com');
    const route = replaceRouteEmails('/u/ann%40example.com', ':email');
    vi.restoreAllMocks();
    expect(redacted).toBe('<redacted>');
    expect(route).toBe('/u/:email');
  });
});
