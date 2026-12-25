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
  {
    weight: 2,
    arbitrary: fc.constantFrom(' ', '\n', '\\n', '\\t', '\\', '"', "'", '(', ')', ']', '}', ','),
  },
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

const SECRETS = ['pw7', 'p)w7', 'p]w7', 'p}w7', 'p(w7', 's3cr3t', 'c0de', 'b0dy'];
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

describe('scrubTokens (#756): a closing bracket inside a userinfo, in a generated mix', () => {
  // A `data:` body right after a url (`x://u:pw@h&u=data:text/plain,b0dy`, with or without a bracket) is read as part of the url and kept: a gap that exists
  // without any bracket (#759), so this mix holds no `data:` piece and checks the password and the query secrets absolutely.
  const part = fc.constantFrom(
    'x',
    'C',
    'https',
    'file',
    '://',
    ':\\/\\/',
    'u:p)w7@',
    'u:p]w7}@',
    'u:(w7)@',
    'h.ex',
    '/a',
    ',',
    ';',
    '?token=s3cr3t',
    '&r=x://u:p)w7@k/cb?code=c0de',
    ')',
    ']',
    ' ',
    '(',
    ':1:2',
    '#',
  );
  it('leaks no userinfo password after a scheme and `://`', () => {
    fc.assert(
      fc.property(
        fc.array(part, { maxLength: 14 }).map((p) => p.join('')),
        fc.constantFrom('x', 'C', 'https'),
        fc.constantFrom('://', ':\\/\\/'),
        fc.constantFrom('u:p)w7@', 'u:p]w7}@', 'u:(w7)@'),
        (junk, scheme, sep, userinfo) => {
          // (the junk may hold its own secrets as plain text, and may close the url early: only what follows the scheme directly is the url)
          const text = `${scheme}${sep}${userinfo}h/a?token=s3cr3t${junk.replace(/w7|c0de|s3cr3t/g, '')}`;
          expect(scrubTokens(text), JSON.stringify(text)).not.toMatch(/w7|s3cr3t/);
        },
      ),
      { numRuns: 3000 },
    );
  });
});

describe('scrubTokens (#756): a closing bracket inside a userinfo does not end the url', () => {
  // (`p(w7)` and `p,w7` are the same userinfo class: what is read is up to the `@`)
  const USERINFO = ['u:p)w7', 'u:p(w7)', 'u:p]w7', 'u:p}w7', 'u:)w7', 'u:p)w7)', 'u:p)}]w7', ')w7'];
  const querySecrets = (s: string): number =>
    ['s3cr3t', 'c0de'].filter((x) => s.includes(x)).length;
  const TAILS = [
    '/a?r=/cb?code=c0de',
    '/a?token=s3cr3t',
    '/a,b?token=s3cr3t&u=https://k/cb?code=c0de',
    // a url with such a userinfo as the VALUE of a query or a fragment
    '/a?next=x://u:p)w7@k/cb?code=c0de',
    '/a#next=https://u:p]w7@k/cb?code=c0de',
    '/a?n=x:\\/\\/u:p}w7@k/&token=s3cr3t',
  ];

  it('after every ASCII character, for a one-letter, a drive, a multi-letter and a long scheme', () => {
    for (const c of ['', ...ASCII, ' /']) {
      for (const scheme of ['x', 'C', 'https', 'abc', 'v1.0-zz']) {
        for (const userinfo of USERINFO) {
          for (const tail of TAILS) {
            for (const sep of ['://', ':\\/\\/']) {
              const text = `${c}${scheme}${sep}${userinfo}@h${tail}`;
              expect(leaked(scrubTokens(text)), JSON.stringify(text)).toBe(0);
            }
          }
        }
      }
    }
  });

  // A `file:` / `webpack:` url keeps its userinfo in the frame rules whatever it holds (`file://u:pw7@h/a` is left as `u:pw7@h/a`: not a bracket matter, tracked
  // apart); what the bracket changed is that the url ended there and its QUERY was read as a path.
  it('for the url forms the path pass reads (file, webpack): the query secrets', () => {
    // (after a `/` or a path a `file:` url is read as a path token that ends at a `,` / `)`: #755, the same is true without any bracket)
    for (const c of ['', ...ASCII.filter((x) => x !== '/')]) {
      for (const scheme of ['file', 'webpack']) {
        for (const userinfo of USERINFO) {
          for (const tail of TAILS) {
            const text = `${c}${scheme}://${userinfo}@h${tail}`;
            expect(querySecrets(scrubTokens(text)), JSON.stringify(text)).toBe(0);
          }
        }
      }
    }
  });

  it('for any prefix and any generated mix of userinfo, host, path and query', () => {
    const part = fc.constantFrom(...USERINFO);
    fc.assert(
      fc.property(
        fc.constantFrom(...ASCII),
        fc.constantFrom('x', 'C', 'https'),
        fc.constantFrom('://', ':\\/\\/'),
        part,
        fc.constantFrom('', ':80'),
        fc.constantFrom(...TAILS),
        fc.constantFrom('', ')', ' end', ':1:2)', ',', ';'),
        (c, scheme, sep, userinfo, port, tail, after) => {
          const text = `${c}${scheme}${sep}${userinfo}@h${port}${tail}${after}`;
          expect(leaked(scrubTokens(text)), JSON.stringify(text)).toBe(0);
        },
      ),
      { numRuns: 3000 },
    );
  });
});

/** What must not survive any text of the #759 shapes below: a password, a query secret, a `data:` body, the user name of a home path. */
const absent = (s: string): boolean => leaked(s) === 0 && !s.includes('bob');

describe('scrubTokens (#759): nothing leaks from a rewritten url, a url after a comma, or an odd url form', () => {
  const PREFIXES = ['', ...ASCII, ' /'];
  const SCHEMES = ['x', 'C', 'https', 'abc'];
  const SEPS = ['://', ':\\/\\/'];

  it('a url whose userinfo the rewrite changes, then a data: body or a home path (one-letter and longer schemes)', () => {
    for (const c of PREFIXES) {
      for (const scheme of SCHEMES) {
        for (const sep of SEPS) {
          for (const userinfo of [',a', ';a', ',', 'a,b', 'u:pw7,x', 'u:pw7;x']) {
            for (const tail of [
              '@data:text/javascript,b0dy-',
              '@/Users/bob/app/',
              '@/Users/bob/app/\\/)',
              '@C:\\Users\\bob\\a.js',
              '@h/a,data:text/plain,b0dy',
              '@h?x=1,/Users/bob/app',
              '@h?x=1&u=data:text/plain,b0dy',
            ]) {
              const text = `${c}${scheme}${sep}${userinfo}${tail}`;
              expect(absent(scrubTokens(text)), JSON.stringify(text)).toBe(true);
            }
          }
        }
      }
    }
  });

  it('a url after a comma or a semicolon in the query or the fragment of another', () => {
    for (const c of PREFIXES) {
      for (const scheme of SCHEMES) {
        for (const inner of SCHEMES) {
          for (const open of ['?id=1', '?a=1&b=2', '#frag', '?id=1#frag', '/p?q=']) {
            for (const mid of [',', ';', ', ', ',,']) {
              for (const url of [
                `${inner}://u:pw7@b.com/x`,
                `${inner}://b.com/x?token=s3cr3t`,
                `${inner}://u:pw7@b.com/x?token=s3cr3t#f`,
              ]) {
                const text = `${c}${scheme}://h/p${open}${mid}${url}`;
                expect(absent(scrubTokens(text)), JSON.stringify(text)).toBe(true);
              }
            }
          }
        }
      }
    }
  }, 180_000);

  it('file: and webpack: urls with a password', () => {
    for (const c of ['', ...ASCII.filter((x) => x !== '/'), ' /']) {
      for (const scheme of ['file', 'webpack']) {
        for (const userinfo of ['u:pw7', 'u:p)w7', 'u:p@w7']) {
          const text = `${c}${scheme}://${userinfo}@h/a`;
          expect(absent(scrubTokens(text)), JSON.stringify(text)).toBe(true);
        }
      }
    }
  });

  it('a url right after the `://` of another', () => {
    for (const c of PREFIXES) {
      for (const outer of SCHEMES) {
        for (const inner of SCHEMES) {
          for (const sep of SEPS) {
            const text = `${c}${outer}${sep}${inner}${sep}u:pw7@h/a?token=s3cr3t`;
            expect(absent(scrubTokens(text)), JSON.stringify(text)).toBe(true);
          }
        }
      }
    }
  });

  it('an IPv6 host, with and without userinfo', () => {
    for (const c of PREFIXES) {
      for (const scheme of SCHEMES) {
        for (const host of ['[::1]', '[2001:db8::7]:8080', '[fe80::1%25eth0]']) {
          for (const user of ['', 'u:pw7@']) {
            const text = `${c}${scheme}://${user}${host}/a?code=c0de&token=s3cr3t`;
            expect(absent(scrubTokens(text)), JSON.stringify(text)).toBe(true);
          }
        }
      }
    }
  });

  it('a data: body right after a url, with no blank', () => {
    for (const c of PREFIXES) {
      for (const scheme of SCHEMES) {
        for (const tail of [
          'u:pw7@h&u=data:text/plain,b0dy',
          'h/a?q=1,data:text/plain,b0dy',
          'h/a,data:text/plain,b0dy',
          'h/a;data:text/plain,b0dy',
          'h?q=1&u=data:text/plain,b0dy',
          'h#f=1,data:text/plain,b0dy',
        ]) {
          const text = `${c}${scheme}://${tail}`;
          expect(absent(scrubTokens(text)), JSON.stringify(text)).toBe(true);
        }
      }
    }
  });

  it('a home path or a password inside a nested url, after every ASCII character', () => {
    for (const c of PREFIXES) {
      for (const scheme of SCHEMES) {
        for (const tail of [
          '://h/a?p=1,https://h/a?p=/Users/bob/b',
          '://h/a?r=x://h/b?p=/Users/bob/b',
          '://h/a?r=x:///home/bob/x',
          '://[::1]/a?r=/Users/bob/x',
          '://h/a?p=/x&q=/Users/bob/b',
          '://h/a#p=/Users/bob/b',
          '://h/a?r=x://a@x://u:pw7@h/a',
          '://x://u:pw7@h/a',
        ]) {
          const text = `${c}${scheme}${tail}`;
          expect(absent(scrubTokens(text)), JSON.stringify(text)).toBe(true);
        }
      }
    }
  });

  it('for a generated chain of these url forms', () => {
    const url = fc.constantFrom(
      'x://,a@data:text/javascript,b0dy- ',
      'https://h/p?id=1,https://u:pw7@b.com/x',
      'x://h/p#frag,C://u:pw7@k/',
      'file://u:pw7@h/a',
      'webpack://u:pw7@h/a',
      'ex://x://u:pw7@h/a',
      'x://u:pw7@[::1]/a?code=c0de',
      'x://[::1]:80/a?token=s3cr3t',
      'x://u:pw7@h&u=data:text/plain,b0dy ',
      'x://h/a?q=1,data:text/plain,b0dy ',
      'x://u:p)w7@h/a?r=/cb?code=c0de',
      'x://h/a?q=1,data:text/plain,b0dy]x://u:p)w7@h/a?r=/cb?code=c0de ',
      'https://h/a?r=x://a@x://u:pw7@h/a',
      'file:///a/b,c?token=s3cr3t',
      'webpack://app/a,b.js?token=s3cr3t#f',
      'x://h/a@x://[::1]/a?code=c0de',
      'x://h/a@x:///u:p}w7@h/b?code=c0de',
      'http:///u:pw7@h/a?token=s3cr3t',
      'x://h/a&webpack://u:pw7@h/a',
      'x://h/?r=y://u@[x]C:\\Users\\bob\\a.js ',
      'https://h/p?r=x://[::1]/a?code=c0de',
    );
    const glue = fc.constantFrom(
      ' ',
      ',',
      ';',
      '&',
      '(',
      ')',
      '}',
      '"',
      '\\n',
      '\\t',
      '|',
      '@',
      '[',
      '!',
      '/x/',
      '/',
    );
    fc.assert(
      fc.property(fc.array(fc.tuple(glue, url), { minLength: 1, maxLength: 4 }), (parts) => {
        const text = parts.map(([g, u]) => g + u).join('');
        const out = scrubTokens(text);
        // (no home-path item: in the VALUE of an earlier url's query the sanitizer keeps it percent-encoded, which is no path token; the matrices above hold it; no glue of scheme characters, which joins a secret to the scheme of the next url: `c0de1ex://`; no `=` glue: the sanitizer keeps a url that is a query VALUE re-encoded, a home path in it is encoded text, not a path token)
        expect(absent(out), JSON.stringify(text)).toBe(true);
      }),
      { numRuns: 5000 },
    );
  });
});

describe('scrubTokens (#755): a url after a path, a one-letter scheme read as a drive, the special schemes, a bracketed host', () => {
  const PREFIXES = ['', ...ASCII, ' /'];
  const SCHEMES = ['x', 'C', 'https', 'abc'];
  const each = (texts: (c: string, scheme: string) => string[]): void => {
    for (const c of PREFIXES) {
      for (const scheme of SCHEMES) {
        for (const text of texts(c, scheme)) {
          expect(absent(scrubTokens(text)), JSON.stringify(text)).toBe(true);
        }
      }
    }
  };

  it('the query and the userinfo of a file: / webpack: url after a path, a `,` or a `;`', () => {
    each((c) =>
      ['file', 'webpack'].flatMap((s) => [
        `${c}/x/${s}:///a/b,c?token=s3cr3t`,
        `${c}/x/${s}://h/a;b?token=s3cr3t#f`,
        `${c}/x/${s}://u:pw7@h/a`,
        `${c}/x/${s}://u:p)w7@h/a,/x/${s}://s3cr3t@k`,
        `${c}/x/${s}://h/a?q=1,y=2&code=c0de`,
        `${c}/x ${s}:///a/b,c?token=s3cr3t`,
        `${c}${s}:///a/b,c?token=s3cr3t`,
        `${c}/${s}://h/a?r=1,x://u:pw7@h/b`,
        `${c}${s}://h/a?r=1,${s}://u:pw7@h/b?code=c0de`,
        `${c}/x/${s}:///Users/bob/a.js?v=2`,
        `${c}/x/${s}:///home/bob/a`,
        `${c}/x/${s}://h/a?p=C:\\Users\\bob\\a.js`,
        `${c}/x/ex://x:///Users/bob/a.js`,
      ]),
    );
  });

  it('the name of a userinfo glued into a path token (a token may be the name), after a delimiter that starts the path', () => {
    // (after a word character the `/x/` is no path start: the url is a top-level one, whose file: / webpack: name the frame rules keep, as on main)
    each((c) =>
      /[\w.\\/~%+-]/.test(c)
        ? []
        : ['file', 'webpack', 'https'].flatMap((s) => [
            `${c}/x/${s}://s3cr3t@h/a?v=2`,
            `${c}/x/${s}://s3cr3t@h/a,b`,
          ]),
    );
  });

  it('a url after the `&`, the `@` or the `/` of a one-letter or a drive scheme url', () => {
    each((c, scheme) => [
      `${c}${scheme}://h/a&webpack://u:pw7@h/a`,
      `${c}${scheme}://h/a&file://u:pw7@h/a?code=c0de`,
      `${c}${scheme}://a@x://[::1]/a?code=c0de`,
      `${c}${scheme}://h/a@x://[::1]/a?code=c0de`,
      `${c}${scheme}://h/a@x://u:p)w7@h/a?code=c0de`,
      `${c}${scheme}://h/a@x://u:p]w7@h/a?code=c0de`,
      `${c}/x/ex://x://u:pw7@h/a`,
      `${c}/ex://x://u:pw7@h/a?token=s3cr3t`,
      `${c}/x/file://u:pw7@h`,
    ]);
  });

  it('a data: body after a path segment, a punctuated userinfo name in a path token (#777)', () => {
    each((c) =>
      /[\w.\\/~%+-]/.test(c)
        ? []
        : [
            `${c}/x/data:text/plain,s3cr3t`,
            `${c}/x/y/data:;base64,s3cr3t:1:2`,
            `${c}/x/data:/x,s3cr3t`,
            `${c}C:\\x\\data:text/plain,s3cr3t`,
            `${c}/x/file://s3cr3t,s3cr3t@h/a`,
            `${c}/x/webpack://s3cr3t;s3cr3t@h/a?v=2`,
            `${c}/x/file://s3cr3t(s3cr3t)s3cr3t@h/a`,
          ],
    );
  });

  it('a bracketed host alone after a `//` inside a url', () => {
    each((c, scheme) => [
      `${c}https://h/p?r=x://[::1]/a?code=c0de`,
      `${c}${scheme}://h/p?r=${scheme}://[::1]/a?code=c0de`,
      `${c}${scheme}://h/p?r=${scheme}://[fe80::1%25eth0]:80/a?token=s3cr3t`,
      `${c}${scheme}://h/p/x://[::1]/a?code=c0de`,
    ]);
  });

  it('extra slashes after a special scheme (the WHATWG parser skips them)', () => {
    each((c) =>
      ['http', 'https', 'ws', 'wss', 'ftp', 'HTTP'].flatMap((s) => [
        `${c}${s}:///u:pw7@h/`,
        `${c}${s}://///u:pw7@h/a?token=s3cr3t`,
        `${c}${s}:////h/a?token=s3cr3t`,
        `${c}${s}:///h/a?r=1,x://u:pw7@h/b`,
        `${c}${s}:\\/\\/\\/u:pw7@h/a`,
      ]),
    );
  });

  it('a home path in a bracketed part of a nested url', () => {
    each((c, scheme) => [
      `${c}${scheme}://h/?r=y://u@[x]C:\\Users\\bob\\a.js`,
      `${c}${scheme}://h/?r=x://u@[aC:\\Users\\bob\\a.js]`,
      `${c}${scheme}://h/?r=y://[x]/Users/bob/a.js`,
      `${c}${scheme}://h/?r=y://u@[x]/home/bob/a.js`,
    ]);
  });
});

describe('scrubTokens: a home directory glued to a scheme, in every position (#755)', () => {
  const HOMES = ['/Users/HOMESEC', '/home/HOMESEC', String.raw`C:\Users\HOMESEC`];
  const GLUES = ['', ':', '#', '?', '/'];
  const SCHEMES = ['https', 'file', 'webpack', 'x'];
  const WRAPS: ((u: string) => string)[] = [
    (u) => u,
    (u) => `,${u}`,
    (u) => `at f (${u}:1:2)`,
    (u) => `file://h/a?r=${u}`,
    (u) => `webpack://ns/a.js?r=${u}`,
    (u) => `https://h/a?r=${u}`,
    (u) => `x://h/a?p=,${u}`,
  ];
  it('leaves no home name, no password and no query secret', () => {
    for (const home of HOMES)
      for (const glue of GLUES)
        for (const scheme of SCHEMES)
          for (const tail of [
            '://u:PWSEC@h/a?token=QSEC',
            ':///x?token=QSEC',
            '://usr:PWSEC@h://&token=QSEC',
            '://h/b/file://NMSEC@h/a',
            '://h/b/webpack://NMSEC@h/a',
          ])
            for (const wrap of WRAPS) {
              const text = wrap(`${home}${glue}${scheme}${tail}`);
              const out = scrubTokens(text);
              for (const secret of ['HOMESEC', 'PWSEC', 'NMSEC'])
                expect(out, text).not.toContain(secret);
              if (!tail.includes('&token')) expect(out, text).not.toContain('QSEC');
            }
  });
});
