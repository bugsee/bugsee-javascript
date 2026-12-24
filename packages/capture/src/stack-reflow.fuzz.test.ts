import { redactHomePath, scrubFramePath } from '@bugsee/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { scrubTokens } from './stack-reflow';

/**
 * #739: `scrubTokens` against a REFERENCE: the pre-#727-linear-fix regex (an unbounded scheme run, quadratic on a long run but trivially right), same callback.
 * The reference is only run on bounded inputs; the real one must give the same text for all of them.
 */
const REFERENCE =
  /([a-z][a-z\d+.-]*:(?:\\?\/){2}[^\s"'`<>)\]}]*)|(^|\\[ntr]|[^\w.\\/~%+-])(data:[^\s"'`)]*|(?:[A-Za-z]:[\\/]+|\\?\/)[^\s"'`,;()<>[\]{}|]*)/gi;

const reference = (text: string): string =>
  text.replace(REFERENCE, (_all, url: string | undefined, before = '', token: string) => {
    const whole = url ?? token;
    const at = /(?::\d+){1,2}$/.exec(whole)?.index ?? whole.length;
    const decoded = whole.slice(0, at).replace(/\\([\\/])/g, '$1');
    const scrubbed = redactHomePath(scrubFramePath(decoded));
    return before + (scrubbed === decoded ? whole : scrubbed + whole.slice(at));
  });

const piece = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom('a', 'Z', '1', '0', '+', '.', '-', 'x', '_', '~', '%') },
  {
    weight: 3,
    arbitrary: fc.constantFrom('file', 'http', 'https', 'webpack', 'data', 'v1.0.0-', 'n', 'C'),
  },
  { weight: 3, arbitrary: fc.constantFrom(':', '://', ':\\/\\/', '//', '\\/', '/', ':/') },
  { weight: 2, arbitrary: fc.constantFrom(' ', '\n', '\\n', '\\t', '\\', '"', "'", '(', ')', ',') },
  {
    weight: 2,
    arbitrary: fc.constantFrom(
      'user:pw7@',
      'h.ex',
      '/a',
      '?token=s3cr3t',
      ':1:2',
      ':12',
      'C:\\',
      '/Users/bob/p',
      '&redirect_uri=https://app.ex/cb?code=c0de',
      '&next=/cb?code=c0de',
      '&returnTo=https://app.ex/cb?code=c0de',
      '&u=data:text/plain,b0dy',
    ),
  },
  { weight: 2, arbitrary: fc.integer({ min: 1, max: 40 }).map((n) => '1'.repeat(n)) },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 40 }).map((n) => 'a'.repeat(n)) },
);

describe('scrubTokens (#739): same text as the unbounded-scheme reference', () => {
  it('for any mix of scheme runs, separators, userinfo, queries and paths', () => {
    fc.assert(
      fc.property(
        fc.array(piece, { maxLength: 40 }).map((p) => p.join('')),
        (text) => {
          expectSameOrSafer(text);
        },
      ),
      { numRuns: 3000 },
    );
  });

  it('for a long scheme run (17-60 chars) of any scheme characters before a secret url', () => {
    const run = fc.string({
      unit: fc.constantFrom(...'abcxyzAZ0159+.-'),
      minLength: 17,
      maxLength: 60,
    });
    fc.assert(
      fc.property(
        run,
        fc.constantFrom('', ' ', '\\n', '(', '/'),
        fc.constantFrom('://', ':\\/\\/'),
        (r, lead, sep) => {
          const text = `${lead}${r}${sep}user:pw7@h.ex/a?token=s3cr3t`;
          expectSameOrSafer(text);
        },
      ),
      { numRuns: 3000 },
    );
  });
});

const SECRETS = ['pw7', 's3cr3t', 'c0de', 'b0dy'];
const leaks = (s: string): boolean => SECRETS.some((x) => s.includes(x));
const leaked = (s: string): number => SECRETS.reduce((n, x) => n + s.split(x).length - 1, 0);

/**
 * The reference reads a url after a delimiter as a drive/path (#747) and may leak. The real one gives the same text, or else leaks no more (a secret, or a
 * user name of a home path: every text the generator builds holds them as plain pieces). (A path that follows a sensitive query value with no space is part of
 * that value for the url rules and redacted with it: more redaction than the reference is safe.)
 */
const expectSameOrSafer = (text: string): void => {
  const out = scrubTokens(text);
  const ref = reference(text);
  if (out === ref) return;
  const count = (s: string): number => leaked(s) + s.split('bob').length - 1;
  expect(count(out), JSON.stringify(text)).toBeLessThanOrEqual(count(ref));
};

/** Every printable ASCII character, a tab and a newline (the start of the text is the empty string). */
const ASCII = [...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)), '\n', '\t'];

describe('scrubTokens (#747): a url is sanitized whatever precedes it', () => {
  it('for every ASCII character (and none) before a url with userinfo and a query secret', () => {
    for (const c of ['', ...ASCII]) {
      for (const url of [
        'x://u:pw7@h/a,b?token=s3cr3t',
        'x://u:pw7@h/a;b?token=s3cr3t',
        'http://u:pw7@h.ex/a,b?token=s3cr3t',
        'x:\\/\\/u:pw7@h/a,b?token=s3cr3t',
      ]) {
        expect(leaks(scrubTokens(`${c}${url}`)), JSON.stringify(c + url)).toBe(false);
      }
    }
  });

  it('for any ASCII prefix, an optional path before the url, and any tail', () => {
    const ascii = fc.constantFrom(...ASCII);
    // (a `:` earlier than the last character could make the prefix itself a url that holds the other one in its path: not a delimiter case)
    const prefix = fc
      .tuple(fc.array(fc.constantFrom(...ASCII.filter((c) => c !== ':')), { maxLength: 5 }), ascii)
      .map(([head, tail]) => head.join('') + tail);
    fc.assert(
      fc.property(
        prefix,
        fc.constantFrom('', '/a/b/', 'C:\\p\\', '1', 'a1', '/'),
        fc.constantFrom('x', 'c', 'http', 'https', 'a1'),
        fc.constantFrom('://', ':\\/\\/'),
        fc.constantFrom(',', ';', '/', '?', ''),
        (pre, path, scheme, sep, mid) => {
          const text = `${pre}${path}${scheme}${sep}u:pw7@h${mid}x?token=s3cr3t`;
          // (the random prefix may spell a secret itself: that is plain text, not what is checked)
          expect(leaked(scrubTokens(text)), JSON.stringify(text)).toBeLessThanOrEqual(leaked(pre));
        },
      ),
      { numRuns: 3000 },
    );
  });

  it('still scrubs a real drive path and a posix path as a path', () => {
    expect(scrubTokens('at } C:\\Users\\bob\\a.js')).not.toContain('bob');
    expect(scrubTokens('} /Users/bob/a.js,')).not.toContain('bob');
    expect(scrubTokens('} C://Users/bob/a.js')).not.toContain('bob');
  });
});

describe('scrubTokens (#747): a url whose query holds a url or a path is sanitized whatever precedes it', () => {
  const NESTED = [
    '&redirect_uri=https://app.ex/cb?code=c0de',
    '&next=/cb?code=c0de',
    '&returnTo=https://app.ex/cb?code=c0de',
    '&u=data:text/plain,b0dy',
  ];
  it('after every ASCII character, for a one-letter, a drive and a multi-letter scheme', () => {
    for (const c of ['', ...ASCII, ' /']) {
      for (const scheme of ['x', 'C', 'https']) {
        for (const nested of NESTED) {
          for (const mid of ['a,b', 'a;b', 'a']) {
            const text = `${c}${scheme}://u:pw7@h/${mid}?token=s3cr3t${nested}`;
            expect(leaked(scrubTokens(text)), JSON.stringify(text)).toBe(0);
          }
        }
      }
    }
  });

  it('with the secrets in the userinfo', () => {
    for (const c of ['', ...ASCII]) {
      const text = `${c}x://u:pw7;a@h/a?r=https://k/cb?code=c0de`;
      expect(leaked(scrubTokens(text)), JSON.stringify(text)).toBe(0);
    }
  });
});
