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
          expect(scrubTokens(text)).toBe(reference(text));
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
          expect(scrubTokens(text)).toBe(reference(text));
        },
      ),
      { numRuns: 3000 },
    );
  });
});
