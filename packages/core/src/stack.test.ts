import { MathMax } from '@bugsee/util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cpuNowMs } from './cpu-clock.test-helper';
import {
  callSiteFrames,
  captureCallSiteStack,
  formatStack,
  frameUrlCacheSize,
  isDataFrameFile,
  parseLocation,
  parseV8Stack,
  redactFileUrlPassword,
  SCRUB_INPUT_LIMIT,
  type StackFrame,
  scrubFramePath,
  scrubStackText,
  scrubStackTextBounded,
  setStackAppRoot,
  withoutPartialRedaction,
} from './stack';

describe('parseV8Stack', () => {
  it("keeps Firefox's eval suffix while sanitizing the script URL", () => {
    expect(parseLocation('https://app.test/a.js?token=S line 2 > Function:1:5').file).toBe(
      'https://app.test/a.js?token=%3Credacted%3E line 2 > Function',
    );
    expect(parseLocation('https://app.test/a.js line 2 > eval line 5 > eval:1:1').file).toBe(
      'https://app.test/a.js line 2 > eval line 5 > eval',
    );
  });

  it('redacts `key` / `code` in a script URL (query, fragment, matrix, nested URL)', () => {
    const file = parseLocation(
      'https://app.test/a;key=S1/x.js?code=S2&key=S3&v=1&next=https%3A%2F%2Fb%2F%3Fcode%3DS4#code=S5:1:1',
    ).file;
    expect(file).not.toMatch(/S[1-5]/);
    expect(file).toContain('v=1');
  });

  it('returns the same sanitized URL for repeated frames, and survives more distinct URLs than the cache holds', () => {
    const one = parseLocation('https://app.test/a.js?token=S:1:1').file;
    expect(parseLocation('https://app.test/a.js?token=S:2:2').file).toBe(one);
    for (let i = 0; i < 1500; i += 1) {
      expect(parseLocation(`https://app.test/chunk-${i}.js?token=S:1:1`).file).toBe(
        `https://app.test/chunk-${i}.js?token=%3Credacted%3E`,
      );
    }
    expect(parseLocation('https://app.test/a.js?token=S:3:3').file).toBe(one);
  });

  it("sanitizes the script URL INSIDE Chrome's eval wrapper, keeping the wrapper text and the position", () => {
    const frames = parseV8Stack(
      'Error: x\n    at eval (eval at f (https://x.com/app.js?token=S3:1:2), <anonymous>:1:1)',
    );
    expect(frames[0]?.file).toBe(
      'eval at f (https://x.com/app.js?token=%3Credacted%3E:1:2), <anonymous>',
    );
    expect(JSON.stringify(frames)).not.toContain('S3');
  });

  it('sanitizes every URL of a nested eval chain and leaves non-URL text alone', () => {
    const file = parseLocation(
      'eval at a (eval at b (https://u:pw@x.com/a.js?sig=1&token=S:3:4), <anonymous>), <anonymous>',
    ).file;
    expect(file).not.toMatch(/pw|=S\b/);
    expect(file).toContain('eval at a (eval at b (');
    expect(file).toContain(':3:4)');
  });

  it('an eval wrapper around a plain script URL is unchanged (the position is not doubled)', () => {
    expect(
      parseV8Stack(
        'Error: x\n    at eval (eval at f (https://x.com/app.js:1:2), <anonymous>:1:1)',
      )[0]?.file,
    ).toBe('eval at f (https://x.com/app.js:1:2), <anonymous>');
  });

  it('keeps a port and a route group inside an eval-wrapped URL (only the trailing position is cut)', () => {
    expect(
      parseV8Stack(
        'Error: x\n    at eval (eval at f (https://x.com:8080/app/(dash)/a.js:1:2), <anonymous>:1:1)',
      )[0]?.file,
    ).toBe('eval at f (https://x.com:8080/app/(dash)/a.js:1:2), <anonymous>');
  });

  it('an eval-wrapped URL whose query holds :digits keeps them inside the redacted value', () => {
    expect(
      parseV8Stack(
        'Error: x\n    at eval (eval at f (https://x.com/a.js?token=abc:123:4:5), <anonymous>:1:1)',
      )[0]?.file,
    ).toBe('eval at f (https://x.com/a.js?token=%3Credacted%3E:4:5), <anonymous>');
  });

  it('an eval-wrapped URL with a route group AND a signed query is redacted (parens belong to the URL)', () => {
    expect(
      parseV8Stack(
        'Error: x\n    at eval (eval at f (https://x.com/(dash)/a.js?token=S:1:2), <anonymous>:1:1)',
      )[0]?.file,
    ).toBe('eval at f (https://x.com/(dash)/a.js?token=%3Credacted%3E:1:2), <anonymous>');
  });

  it('an eval wrapper whose origin has a sourceURL has no position, and is still sanitized', () => {
    const real =
      'Error: x\n    at eval (eval at <anonymous> (https://cdn.x.com/a.js?token=S3), <anonymous>:1:1)';
    expect(parseV8Stack(real)[0]?.file).toBe(
      'eval at <anonymous> (https://cdn.x.com/a.js?token=%3Credacted%3E), <anonymous>',
    );
  });

  it('a blob:/filesystem: URL inside the wrapper is sanitized too', () => {
    expect(parseLocation('eval at f (blob:https://u:pw@x.com/uuid:1:2), <anonymous>').file).toBe(
      'eval at f (blob:https://u:%3Credacted%3E@x.com/uuid:1:2), <anonymous>',
    );
    expect(
      parseLocation('eval at f (filesystem:https://u:pw@x.com/temporary/a.js:1:2), <anonymous>')
        .file,
    ).toBe('eval at f (filesystem:https://u:%3Credacted%3E@x.com/temporary/a.js:1:2), <anonymous>');
  });

  it('a route group followed by a signed query never closes the wrapper early (position-less form)', () => {
    expect(parseLocation('eval at f (https://x.com/(dash)/a.js?token=S3), <anonymous>').file).toBe(
      'eval at f (https://x.com/(dash)/a.js?token=%3Credacted%3E), <anonymous>',
    );
  });

  it('a URL OUTSIDE any wrapper is sanitized to the next whitespace', () => {
    const file = parseLocation(
      'eval at a (eval at b (https://x.com/a.js:3:4), <anonymous>), https://y.com/b.js?token=T:5:6',
    ).file;
    expect(file).toBe(
      'eval at a (eval at b (https://x.com/a.js:3:4), <anonymous>), https://y.com/b.js?token=%3Credacted%3E',
    );
  });

  it.each([
    [
      'a route group',
      'https://y.com/(g)/b.js?token=T',
      'https://y.com/(g)/b.js?token=%3Credacted%3E',
    ],
    [
      'a comma in the path',
      'https://y.com/a,b/c.js?token=T',
      'https://y.com/a,b/c.js?token=%3Credacted%3E',
    ],
    [
      'a closing paren in the query',
      'https://y.com/b.js?a=b)&token=T',
      'https://y.com/b.js?a=b)&token=%3Credacted%3E',
    ],
    [
      'a comma in the query',
      'https://y.com/b.js?a=1,2&token=T',
      'https://y.com/b.js?a=1,2&token=%3Credacted%3E',
    ],
  ])('a free URL OUTSIDE a wrapper keeps its parens and commas (%s)', (_name, url, expected) => {
    expect(
      parseLocation(`eval at a (eval at b (https://x.com/a.js:3:4), <anonymous>), ${url}`).file,
    ).toBe(`eval at a (eval at b (https://x.com/a.js:3:4), <anonymous>), ${expected}`);
  });

  it('a bare frame whose file starts with the letters `async` is not an async frame', () => {
    expect(parseV8Stack('Error: x\n    at async.js:1:2')[0]).toEqual({
      file: 'async.js',
      line: 1,
      column: 2,
    });
    expect(parseV8Stack('Error: x\n    at /async/x.js:1:2')[0]).toEqual({
      file: '/async/x.js',
      line: 1,
      column: 2,
    });
    expect(parseV8Stack('Error: x\n    at asyncFn (/a.js:1:2)')[0]?.function).toBe('asyncFn');
  });

  it('a URL BEFORE a wrapper in the same string is sanitized too', () => {
    expect(
      parseLocation(
        'eval at a https://y.com/b.js?token=T (eval at b (https://x.com/a.js:3:4), <anonymous>)',
      ).file,
    ).toBe(
      'eval at a https://y.com/b.js?token=%3Credacted%3E (eval at b (https://x.com/a.js:3:4), <anonymous>)',
    );
  });

  it('a wrapper that ends the string (no trailing comma) is matched', () => {
    expect(parseLocation('eval at f (https://x.com/a.js?token=S:1:2)').file).toBe(
      'eval at f (https://x.com/a.js?token=%3Credacted%3E:1:2)',
    );
  });

  describe('parentheses and commas inside the URL never close the eval wrapper early', () => {
    const R = '%3Credacted%3E';
    it.each([
      [
        'nested calls in the query (real Node 24)',
        'https://x.com/app.js?q=and(eq(a,1),eq(b,2))&token=SECRETB',
        ':5:40',
        `https://x.com/app.js?q=and(eq(a,1),eq(b,2))&token=${R}`,
      ],
      [
        'paren groups separated by a comma',
        'https://x.com/app.js?f=(a),(b)&token=SECRETB',
        ':1:2',
        `https://x.com/app.js?f=(a),(b)&token=${R}`,
      ],
      [
        'doubly nested parens',
        'https://x.com/app.js?q=f(g(x))&token=SECRETB',
        ':1:2',
        `https://x.com/app.js?q=f(g(x))&token=${R}`,
      ],
      [
        'parens and a comma in the fragment',
        'https://x.com/app.js#a=(b),c&access_token=SECRETB',
        ':1:2',
        `https://x.com/app.js#a=(b),c&access_token=${R}`,
      ],
      [
        'the position-less (sourceURL) form with paren groups',
        'https://x.com/app.js?f=(a),(b)&token=SECRETB',
        '',
        `https://x.com/app.js?f=(a),(b)&token=${R}`,
      ],
      [
        'a route group and a paren query',
        'https://x.com/(dash)/a.js?f=(a),(b)&token=SECRETB',
        ':3:4',
        `https://x.com/(dash)/a.js?f=(a),(b)&token=${R}`,
      ],
    ])('%s', (_name, url, position, expected) => {
      const file = parseLocation(`eval at d (${url}${position}), <anonymous>`).file ?? '';
      expect(file).toBe(`eval at d (${expected}${position}), <anonymous>`);
      expect(file).not.toContain('SECRETB');
    });
    it('the same through a real V8 stack line', () => {
      const frames = parseV8Stack(
        'Error: x\n    at eval (eval at d (https://x.com/app.js?q=and(eq(a,1),eq(b,2))&token=SECRETB:5:40), <anonymous>:1:1)',
      );
      expect(JSON.stringify(frames)).not.toContain('SECRETB');
      expect(frames[0]?.line).toBe(1);
    });
    it('a nested eval chain ends the inner wrapper with a run of `)`', () => {
      expect(
        parseLocation(
          'eval at <anonymous> (eval at nested (https://x.com/app.js?token=S:4:31)), <anonymous>',
        ).file,
      ).toBe(
        `eval at <anonymous> (eval at nested (https://x.com/app.js?token=${R}:4:31)), <anonymous>`,
      );
    });
    it('a wrapper followed by whitespace-less text is not closed by a `)` mid-URL', () => {
      // `)` followed by `/` or `&` etc. belongs to the URL; only `)` + any `)` + `, ` or the end closes the wrapper
      expect(parseLocation('eval at f (https://x.com/a(b)/c.js?token=S), <anonymous>').file).toBe(
        `eval at f (https://x.com/a(b)/c.js?token=${R}), <anonymous>`,
      );
    });
  });

  describe('hostile `)` runs are linear (ratio against the same input without the run)', () => {
    // The verdict is a RATIO against the same input without the run, never a wall-clock budget (a fixed
    // 25/50 ms floor read 25-35 ms on shared CI runners and failed healthy code). Three things keep the ratio
    // honest on a noisy runner:
    //  1. BATCHING: the control is a few microseconds per call, which is at timer-granularity and GC-pause
    //     scale, so a single call (or a handful) gives a meaningless quotient. Each timed sample runs a batch
    //     calibrated to take at least MIN_SAMPLE_MS on the control, and both sides run the same batch size.
    //  2. WARM-UP + INTERLEAVING + MINIMUM: both sides are warmed first, then timed alternately and the best
    //     of each is kept. Noise only ever adds time, so the minimum is the least contaminated estimate.
    //  3. ATTEMPTS: a regression is a deterministic 100x-1000x gap, a scheduling stall is a transient one. A
    //     noisy attempt is therefore re-measured (up to ATTEMPTS times) and the LOWEST ratio is the verdict;
    //     a genuinely super-linear parser exceeds the threshold on every attempt, so this cannot hide it.
    const MIN_SAMPLE_MS = 4;
    const REPS = 15;
    const ATTEMPTS = 4;
    const DECISIVE = 3; // a ratio this many times past the limit, in two separate attempts, is a verdict
    const HOSTILE_BUDGET_MS = 150; // per hostile sample: bounds the time a REAL regression spends failing
    const now = (): number =>
      (globalThis as unknown as { performance: { now(): number } }).performance.now();
    const timeBatch = (fn: () => void, batch: number): number => {
      const started = now();
      for (let i = 0; i < batch; i += 1) fn();
      return now() - started;
    };
    // Per-call cost ratio. The control batch is calibrated on the control; the hostile batch is sized from a
    // single hostile probe so that one uninterruptible hostile sample stays near HOSTILE_BUDGET_MS even when the
    // parser is quadratic (a hostile call can cost 1000x the control). Per-call costs are compared, so the
    // different batch sizes divide out.
    const measureRatio = (hostile: () => void, control: () => void): number => {
      for (let i = 0; i < 5; i += 1) control();
      const probe = timeBatch(hostile, 1); // also the hostile warm-up
      let controlBatch = 1;
      while (timeBatch(control, controlBatch) < MIN_SAMPLE_MS && controlBatch < 1_000_000) {
        controlBatch *= 2;
      }
      const hostileBatch = Math.max(
        1,
        Math.min(controlBatch, Math.floor(HOSTILE_BUDGET_MS / Math.max(probe, 0.001))),
      );
      let bestHostile = Number.POSITIVE_INFINITY;
      let bestControl = Number.POSITIVE_INFINITY;
      let spent = 0;
      for (let rep = 0; rep < REPS && spent < 4 * HOSTILE_BUDGET_MS; rep += 1) {
        const h = timeBatch(hostile, hostileBatch);
        spent += h;
        bestHostile = Math.min(bestHostile, h / hostileBatch);
        bestControl = Math.min(bestControl, timeBatch(control, controlBatch) / controlBatch);
      }
      return bestHostile / bestControl;
    };
    const costRatio = (hostile: () => void, control: () => void, limit: number): number => {
      let best = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < ATTEMPTS && best >= limit; attempt += 1) {
        best = Math.min(best, measureRatio(hostile, control));
        if (attempt >= 1 && best > limit * DECISIVE) break; // two attempts agree: fail fast
      }
      return best;
    };

    it('a run of `)` costs linear time (no quadratic rescan of the lazy URL)', () => {
      const frames = (fill: string): string[] =>
        Array.from(
          { length: 50 },
          () => `eval at f (https://x.com/a.js?token=S${fill.repeat(4000)}x`,
        );
      const hostile = frames(')');
      const benign = frames('a');
      // measured with this harness: healthy code ~2x the control; without the lookbehind the rescan reads ~80-150x
      // (it varies with the batch). 40 is deliberately a noise-tolerant bound, not the geometric middle (~15): the
      // per-attempt minimum and the retries make a spurious 40 implausible, and a real regression clears it on every attempt.
      const ratio = costRatio(
        () => {
          for (const input of hostile) parseLocation(input);
        },
        () => {
          for (const input of benign) parseLocation(input);
        },
        40,
      );
      expect(ratio).toBeLessThan(40);
      expect(parseLocation(hostile[0] as string).file).not.toContain('token=S)');
    });

    it('many URL starts followed by a long run of `)` cost about the same as the same input without the run (the reviewer repro)', () => {
      const build = (fill: string): string =>
        `eval at ${'(https://'.repeat(152)}${fill.repeat(2700)} x`;
      const hostile = build(')');
      const benign = build('a');
      // measured with this harness: healthy code ~5x the control; without the `(?<!\))` lookbehind ~900-2400x.
      // 100 is within a factor of ~7 of the geometric middle (~70) of the two.
      const ratio = costRatio(
        () => parseLocation(hostile),
        () => parseLocation(benign),
        100,
      );
      expect(ratio).toBeLessThan(100);
    });
  });

  it('an unusual-but-valid wrapper whose URL ends in `)` is still sanitized', () => {
    expect(parseLocation('eval at f (https://x.com/(g)), <anonymous>').file).toBe(
      'eval at f (https://x.com/(g)), <anonymous>',
    );
    expect(parseLocation('eval at f (https://x.com/(g)?token=S), <anonymous>').file).toBe(
      'eval at f (https://x.com/(g)?token=%3Credacted%3E), <anonymous>',
    );
  });

  describe('real V8 async frames: `at async <location>` (no function name, no parentheses)', () => {
    it('sanitizes a signed URL and drops the password', () => {
      const frames = parseV8Stack(
        'Error: x\n    at async https://u:pw@cdn.x.com/_next/static/a.js?token=SECRET&v=2:4:22',
      );
      expect(frames[0]).toEqual({
        file: 'https://u:%3Credacted%3E@cdn.x.com/_next/static/a.js?token=%3Credacted%3E&v=2',
        line: 4,
        column: 22,
      });
    });
    it('strips file:// and relativizes against the app root like a synchronous frame', () => {
      setStackAppRoot('/Users/alice/app');
      try {
        expect(
          parseV8Stack('Error: x\n    at async file:///Users/alice/app/src/main.mjs:3:1')[0],
        ).toEqual({
          file: './src/main.mjs',
          line: 3,
          column: 1,
        });
      } finally {
        setStackAppRoot(undefined);
      }
    });
    it('a NAMED async frame keeps its function name', () => {
      expect(parseV8Stack('Error: x\n    at async Promise.all (index 0)')[0]?.function).toBe(
        'async Promise.all',
      );
    });
  });

  describe('the 4096-character clip fails closed', () => {
    const wrapper = (total: number): string => {
      const base = 'eval at  (https://x.com/a.js?token=SECRET:1:2), <anonymous>';
      return `eval at ${'x'.repeat(total - base.length)} (https://x.com/a.js?token=SECRET:1:2), <anonymous>`;
    };
    it.each([
      [4095, false],
      [4096, false],
      [4097, true],
    ])('a wrapper of exactly %i characters (clipped: %s)', (total, clipped) => {
      const input = wrapper(total);
      expect(input.length).toBe(total);
      const out = parseLocation(input).file ?? '';
      expect(out.endsWith('…')).toBe(clipped);
      expect(out).not.toContain('SECRET');
    });
    it('a clip that lands inside the userinfo of the LAST url, with a real 4070-character prefix', () => {
      const pad = 'p'.repeat(4096 - 'eval at  (https://user:SECRETPAS'.length);
      const input = `eval at ${pad} (https://user:SECRETPASSWORD@x.com/a.js:1:2), <anonymous>`;
      const out = parseLocation(input).file ?? '';
      expect(out).not.toMatch(/SECRETPAS/);
      expect(out.endsWith('…')).toBe(true);
      expect(out.startsWith('eval at ppp')).toBe(true);
    });

    it('only the LAST open URL is dropped when an earlier URL precedes it', () => {
      const tail = '(https://user:SECRETPASSWORD@x.com/b.js:1:2)';
      const head = 'eval at  (https://x.com/a.js:1:2), <anonymous> ';
      const pad = 'p'.repeat(4096 - head.length - 'x'.length - '(https://user:SECRETPAS'.length);
      const out =
        parseLocation(`eval at ${pad} (https://x.com/a.js:1:2), <anonymous> ${tail}`).file ?? '';
      expect(out).not.toMatch(/SECRETPAS/);
      expect(out).toContain('(https://x.com/a.js:1:2), <anonymous> ');
    });

    it('the open URL is dropped exactly from its start (exact output)', () => {
      const pad = 'p'.repeat(4096 - 'eval at  (https://user:SECRETPAS'.length);
      const out = parseLocation(
        `eval at ${pad} (https://user:SECRETPASSWORD@x.com/a.js:1:2), <anonymous>`,
      ).file;
      expect(out).toBe(`eval at ${pad} (…`);
    });

    it('a URL followed by a TAB (not a space) before the cut is not open and is kept', () => {
      const input = `eval at (https://x.com/a.js:1:2),\t${'q'.repeat(5000)}`;
      expect(parseLocation(input).file).toBe(`${input.slice(0, 4096)}…`);
    });

    it('a clipped line with a bare `://` but no scheme before it has no open URL to drop', () => {
      const input = `eval at :// ${'q'.repeat(5000)}`;
      expect(parseLocation(input).file).toBe(`${input.slice(0, 4096)}…`);
    });

    it('a clip AFTER the last URL ended (whitespace follows it) keeps everything before the cut', () => {
      const input = `eval at (https://x.com/a.js:1:2), <anonymous> ${'q'.repeat(5000)}`;
      const out = parseLocation(input).file ?? '';
      expect(out.startsWith('eval at (https://x.com/a.js:1:2), <anonymous> qqq')).toBe(true);
      expect(out.endsWith('…')).toBe(true);
    });

    it('a URL whose end is past the clip is sanitized, never shipped raw', () => {
      const out =
        parseLocation(
          `eval at f (https://cdn.x.com/app.js?token=eyJSECRET${'A'.repeat(4200)}:1:2), <anonymous>`,
        ).file ?? '';
      expect(out).not.toContain('eyJSECRET');
      expect(out.endsWith('…')).toBe(true);
      expect(out.length).toBeLessThanOrEqual(4097);
    });
  });

  it('script URL frames with any whitespace after the URL keep it (a tab, not just a space)', () => {
    expect(parseLocation('https://x.com/a.js?token=S\tline 2 > Function').file).toBe(
      'https://x.com/a.js?token=%3Credacted%3E\tline 2 > Function',
    );
  });

  it('the sanitized-URL cache stays bounded however many distinct URLs pass through', () => {
    for (let i = 0; i < 3000; i += 1) parseLocation(`https://x.com/c${i}.js?token=S:1:1`);
    expect(frameUrlCacheSize()).toBeLessThanOrEqual(512);
    expect(frameUrlCacheSize()).toBeGreaterThan(0);
  });

  it('redacts the password of a filesystem: frame URL', () => {
    expect(parseLocation('filesystem:https://u:pw@x.com/temporary/a.js:1:1').file).toBe(
      'filesystem:https://u:%3Credacted%3E@x.com/temporary/a.js',
    );
  });

  it('a wrapper longer than 4096 characters is clipped, never scanned whole', () => {
    const out =
      parseLocation(
        `eval at ${'x'.repeat(10_000)} (https://x.com/a.js?token=S:1:2), <anonymous>:1:1`,
      ).file ?? '';
    expect(out.endsWith('…')).toBe(true);
    expect(out.length).toBeLessThanOrEqual(4097);
  });

  describe('a signed script URL is sanitized WHOLE (up to the first whitespace), whatever it contains', () => {
    const cloudfront =
      'https://d1.cloudfront.net/_next/static/chunks/app/(dashboard)/settings/page-4f2a.js?Expires=1&Signature=AbC123SECRET~xyz&Key-Pair-Id=K2ABC';
    it('a CloudFront chunk in a route group (the real stack shape)', () => {
      const frames = parseV8Stack(`Error: x\n    at Settings (${cloudfront}:1:2345)`);
      expect(frames[0]?.file).toBe(
        'https://d1.cloudfront.net/_next/static/chunks/app/(dashboard)/settings/page-4f2a.js?Expires=1&Signature=%3Credacted%3E&Key-Pair-Id=K2ABC',
      );
      expect(JSON.stringify(frames)).not.toContain('SECRET');
    });
    it.each([
      [
        'a comma in the value',
        'https://x.com/a.js?token=abc,def',
        'https://x.com/a.js?token=%3Credacted%3E',
      ],
      [
        'a closing paren in the value',
        'https://x.com/a.js?token=a)b',
        'https://x.com/a.js?token=%3Credacted%3E',
      ],
      [
        'parens around part of the value',
        'https://x.com/a.js?token=abc(def)',
        'https://x.com/a.js?token=%3Credacted%3E',
      ],
      [
        'digits after a colon in the value',
        'https://x.com/a.js?token=abc:123',
        'https://x.com/a.js?token=%3Credacted%3E',
      ],
    ])('%s', (_name, url, expected) => {
      expect(parseLocation(`${url}:1:1`).file).toBe(expected);
      expect(parseLocation(url).file).toBe(expected);
    });
  });

  it('redacts the password of a blob: frame URL', () => {
    expect(parseLocation('blob:https://u:pw@x.com/uuid-1:2:3').file).toBe(
      'blob:https://u:%3Credacted%3E@x.com/uuid-1',
    );
  });

  it('a long run of letters with no URL in it costs linear time and is returned as is', () => {
    const long = `${'a'.repeat(200_000)}://`; // `://` present, but no token can start inside the run
    const started = cpuNowMs();
    parseLocation(`${long}:1:1`);
    expect(cpuNowMs() - started).toBeLessThan(2000);
  });

  it('redacts credentials and signed query values in a script URL frame, keeps an ordinary one', () => {
    expect(parseLocation('https://u:pw@app.test/a.js?token=SECRET&v=2:3:4').file).toBe(
      'https://u:%3Credacted%3E@app.test/a.js?token=%3Credacted%3E&v=2',
    );
    expect(parseLocation('https://app.test/a.js?v=2:3:4').file).toBe('https://app.test/a.js?v=2');
    expect(parseV8Stack('Error: x\n    at fn (https://app.test/a.js?token=S:1:2)')[0]?.file).toBe(
      'https://app.test/a.js?token=%3Credacted%3E',
    );
  });

  it('parses a typical Node stack into structured frames', () => {
    const stack = [
      'Error: boom',
      '    at doWork (/app/src/work.js:10:15)',
      '    at /app/src/index.js:5:1',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
    ].join('\n');
    expect(parseV8Stack(stack)).toEqual([
      { function: 'doWork', file: '/app/src/work.js', line: 10, column: 15 },
      { file: '/app/src/index.js', line: 5, column: 1 },
      {
        function: 'process.processTicksAndRejections',
        file: 'node:internal/process/task_queues',
        line: 95,
        column: 5,
      },
    ]);
  });

  it('skips the header line and any non-frame lines', () => {
    expect(parseV8Stack('Error: nope\nsome noise\n    at f (/a.js:1:2)')).toEqual([
      { function: 'f', file: '/a.js', line: 1, column: 2 },
    ]);
  });

  it('strips a file:// URL from a frame path', () => {
    expect(parseV8Stack('    at Object.<anonymous> (file:///app/main.js:1:1)')).toEqual([
      { function: 'Object.<anonymous>', file: '/app/main.js', line: 1, column: 1 },
    ]);
  });

  it('normalizes a webpack:// frame path to a friendly path', () => {
    expect(parseV8Stack('    at mod (webpack:///./src/app.ts:3:7)')).toEqual([
      { function: 'mod', file: './src/app.ts', line: 3, column: 7 },
    ]);
  });

  it('handles an anonymous frame with no function name', () => {
    expect(parseV8Stack('    at /lib/x.js:42:9')).toEqual([
      { file: '/lib/x.js', line: 42, column: 9 },
    ]);
  });

  it('splits at the first " (" so a parenthesized path stays in the location', () => {
    expect(parseV8Stack('    at handler (/app (prod)/server.js:8:3)')).toEqual([
      { function: 'handler', file: '/app (prod)/server.js', line: 8, column: 3 },
    ]);
  });

  it('handles a location without line/column (e.g. <anonymous>)', () => {
    expect(parseV8Stack('    at Generator.next (<anonymous>)')).toEqual([
      { function: 'Generator.next', file: '<anonymous>' },
    ]);
  });

  it('omits the function key entirely for a bare-location frame (no function: undefined)', () => {
    const frame = parseV8Stack('    at /lib/x.js:42:9')[0];
    expect(frame).not.toHaveProperty('function');
  });

  it('does not split "fn (loc" without a closing paren (the path keeps the " (")', () => {
    // endsWith(")") guards the split; a truncated line is treated as a bare location.
    expect(parseV8Stack('    at fn (/a.js:1:2')).toEqual([
      { file: 'fn (/a.js', line: 1, column: 2 },
    ]);
  });

  it('does not treat a noise line merely starting with "at" as a frame (the space matters)', () => {
    expect(parseV8Stack('Error\natypical noise here')).toEqual([]);
  });

  it('does not treat a trailing ")" without a " (" as a function split', () => {
    // Pins the `open !== -1` conjunct: "weird)" has no " (", so it stays a bare location.
    expect(parseV8Stack('    at weird)')).toEqual([{ file: 'weird)' }]);
  });

  it('returns an empty array for a stack with no frames', () => {
    expect(parseV8Stack('Error: just a message')).toEqual([]);
  });

  it('returns an empty array for an empty string', () => {
    expect(parseV8Stack('')).toEqual([]);
  });
});

describe('parseLocation — a secret in the query of a stripped-scheme frame file (#650)', () => {
  const REDACTED = '%3Credacted%3E';

  it.each([
    ['file:///app/main.mjs?token=abc', `/app/main.mjs?token=${REDACTED}`],
    ['file:///C:/app/main.mjs?token=abc', `/C:/app/main.mjs?token=${REDACTED}`],
    ['file:///my dir/main.mjs?token=abc', `/my dir/main.mjs?token=${REDACTED}`],
    ['file:///app/main.mjs#access_token=abc', `/app/main.mjs#access_token=${REDACTED}`],
    ['webpack://app/./src/x.js?token=abc', `app/./src/x.js?token=${REDACTED}`],
    ['webpack:///./src/x.js?token=abc', `./src/x.js?token=${REDACTED}`],
    ['webpack:///./src/x.js?token=abc line 3 > eval', `./src/x.js?token=${REDACTED} line 3 > eval`],
    ['webpack:///./my dir/x.js?token=abc', `./my dir/x.js?token=${REDACTED}`],
    ['webpack://@bugsee/app/x.js?token=abc', `@bugsee/app/x.js?token=${REDACTED}`],
    [
      'file:///app/x.js?token=abc line 3 > eval line 1 > Function',
      `/app/x.js?token=${REDACTED} line 3 > eval line 1 > Function`,
    ],
    ['file:///app/x.js?token=abc line 3 > eval', `/app/x.js?token=${REDACTED} line 3 > eval`],
    [
      'file:///my dir/x.js?token=abc line 3 > Function',
      `/my dir/x.js?token=${REDACTED} line 3 > Function`,
    ],
    [
      'webpack-internal:///./src/x.js?token=abc',
      `webpack-internal:///./src/x.js?token=${REDACTED}`,
    ],
    ['app:///x.js?token=abc', `app:///x.js?token=${REDACTED}`],
    ['ng:///AppComponent.js?token=abc', `ng:///AppComponent.js?token=${REDACTED}`],
    ['blob:https://a.test/uuid?token=abc', `blob:https://a.test/uuid?token=${REDACTED}`],
  ])('redacts the secret in %s', (location, file) => {
    const frame = parseLocation(`${location}:3:7`);
    expect(frame).toEqual({ file, line: 3, column: 7 });
    expect(frame.file).not.toContain('abc');
  });

  it('keeps the position and the secret-free identity of a frame through a V8 stack line', () => {
    expect(parseV8Stack('    at mod (webpack://app/./src/x.js?token=abc:3:7)')).toEqual([
      { function: 'mod', file: `app/./src/x.js?token=${REDACTED}`, line: 3, column: 7 },
    ]);
    expect(parseV8Stack('    at async file:///app/x.mjs?token=abc:3:7')).toEqual([
      { file: `/app/x.mjs?token=${REDACTED}`, line: 3, column: 7 },
    ]);
  });

  it('leaves frames WITHOUT a secret exactly as they were (the debug-id join key does not move)', () => {
    for (const [location, file] of [
      ['file:///app/main.mjs', '/app/main.mjs'],
      ['file:///app/main.mjs?v=2', '/app/main.mjs?v=2'],
      ['file:///C:/app/x.js', '/C:/app/x.js'],
      ['file:///a;k=v/x.js', '/a;k=v/x.js'],
      ['file:///proj/(group)/x.js', '/proj/(group)/x.js'],
      ['file:///home/u/auth=v2/x.mjs', '/home/u/auth=v2/x.mjs'],
      ['file:///build;token=abc/x.mjs', '/build;token=abc/x.mjs'],
      ['file:///Users/me/My.App#2/index.js', '/Users/me/My.App#2/index.js'],
      ['file:///app/x.js line 3 > eval', '/app/x.js line 3 > eval'],
      ['file:///app/x.js?v=2 line 3 > eval', '/app/x.js?v=2 line 3 > eval'],
      ['webpack://app/./src/x.js', 'app/./src/x.js'],
      ['webpack://@bugsee/app/./src/x.js', '@bugsee/app/./src/x.js'],
      ['webpack:///./src/auth=v2/x.js', './src/auth=v2/x.js'],
      ['webpack:///./my dir/x.js', './my dir/x.js'],
      ['webpack:///./(group)/x.js', './(group)/x.js'],
      ['webpack:///webpack/bootstrap', 'webpack/bootstrap'],
      ['webpack:///./src/x.js?v=2', './src/x.js?v=2'],
      ['webpack:///./src/x.js line 3 > eval', './src/x.js line 3 > eval'],
    ] as const) {
      expect(parseLocation(`${location}:3:7`).file, location).toBe(file);
    }
  });

  it('a secret in a Node/Chrome eval origin of these schemes is redacted too', () => {
    const file = parseLocation(
      'eval at f (webpack://app/x.js?token=abc:1:2), <anonymous>:3:4',
    ).file;
    expect(file).toBe(`eval at f (webpack://app/x.js?token=${REDACTED}:1:2), <anonymous>`);
  });
});

describe('a data: frame spread over several lines (Bun keeps a raw newline in the url, #654)', () => {
  const R = 'data:%3Credacted%3E';
  const stack = [
    'Error: boom',
    '    at boom (data:text/javascript,const token = "SECRET";',
    '    at SECRET2',
    "export function boom(){ throw new Error('boom') }:2:35)",
    '    at main (/app/index.js:10:5)',
  ].join('\n');

  it('parseV8Stack: one redacted frame for the data: module, none made of its body, the next frame intact', () => {
    expect(parseV8Stack(stack)).toEqual([
      { function: 'boom', file: R },
      { function: 'main', file: '/app/index.js', line: 10, column: 5 },
    ]);
  });

  it('scrubStackText: the body lines are dropped, the redacted frame and the next one kept', () => {
    expect(scrubStackText(stack)).toBe(
      ['Error: boom', `    at boom (${R})`, '    at main (/app/index.js:10:5)'].join('\n'),
    );
  });

  it('an anonymous top-level frame, and an open frame that never closes (all that follows is cut)', () => {
    const anon = [
      'Error: x',
      '    at data:text/javascript,const t="SECRET";',
      'export {}:2:35',
      '    at a (/b.js:1:2)',
    ].join('\n');
    expect(parseV8Stack(anon)).toEqual([
      { file: R },
      { function: 'a', file: '/b.js', line: 1, column: 2 },
    ]);
    expect(scrubStackText(anon)).toBe(
      ['Error: x', `    at ${R}`, '    at a (/b.js:1:2)'].join('\n'),
    );
    const open = [
      'Error: x',
      '    at f (data:text/javascript,SECRET',
      'more SECRET',
      '    at a (/b.js:1:2)',
    ].join('\n');
    expect(scrubStackText(open)).toBe(['Error: x', `    at f (${R})`].join('\n'));
  });

  it('a redacted frame scrubbed again, and a message line that only starts with `data:`, open no body', () => {
    const once = scrubStackText(stack);
    expect(scrubStackText(once)).toBe(once);
    const anon =
      'Error: outer\n    at data:%3Credacted%3E\nCaused by: Error: inner\n    at failInner (/app/h.ts:1:48)';
    // fail closed (#681): a message line after a redacted frame cannot be told from a body, so the chain after it is cut
    expect(scrubStackText(anon)).toBe('Error: outer\n    at data:%3Credacted%3E');
    expect(scrubStackText('    at async data:%3Credacted%3E\n    at g (/b.js:3:4)')).toBe(
      '    at async data:%3Credacted%3E\n    at g (/b.js:3:4)',
    );
    const message =
      'Error: schema check failed:\n    at data: field "id" is required\n    at handler (/app/msg.ts:3:51)';
    expect(parseV8Stack(message).map((frame) => frame.function ?? frame.file)).toEqual([
      R,
      'handler',
    ]);
    expect(scrubStackText(message)).toContain('at handler (/app/msg.ts:3:51)');
    const paren = 'Error: x\n    at f (data: field is required\n    at handler (/app/msg.ts:3:51)';
    expect(scrubStackText(paren)).toContain('at handler (/app/msg.ts:3:51)');
    expect(parseV8Stack(paren).map((frame) => frame.function)).toEqual([undefined, 'handler']);
  });

  it('a positioned one-line data: frame does not open a multi-line body', () => {
    const lines =
      '    at f (data:text/javascript,SECRET:1:2)\n    at data:text/javascript,SECRET:1:2\n    at g (/b.js:3:4)';
    expect(scrubStackText(lines)).toBe(
      `    at f (${R}:1:2)\n    at ${R}:1:2\n    at g (/b.js:3:4)`.replace(
        `(${R}:1:2)`,
        `(${R}:1:2)`,
      ),
    );
    expect(parseV8Stack(lines).map((frame) => frame.function ?? frame.file)).toEqual(['f', R, 'g']);
  });

  it('a Bun frame whose first body line ends in `)` (`foo()`, an IIFE) is still open: the rest of the body is dropped', () => {
    const iife = [
      'Error: y',
      '    at run (data:text/javascript,export const p = (async () => { await 0; return run(); })()',
      'async function run(){ await 1; throw new Error("y") }',
      '    at fake (SECRET_K.js)',
      '// SECRET_I:2:42)',
      '    at main (/app/index.js:10:5)',
    ].join('\n');
    expect(scrubStackText(iife)).toBe(
      ['Error: y', `    at run (${R})`, '    at main (/app/index.js:10:5)'].join('\n'),
    );
    expect(parseV8Stack(iife)).toEqual([
      { function: 'run', file: R },
      { function: 'main', file: '/app/index.js', line: 10, column: 5 },
    ]);
    const anon = [
      '    at data:text/javascript,init(1)',
      'const SECRET_A = x:2:20',
      '    at g (/b.js:1:2)',
    ].join('\n');
    expect(scrubStackText(anon)).toBe(`    at ${R}\n    at g (/b.js:1:2)`);
  });

  it('a CRLF body, and a line separator in a one-line body, are redacted too', () => {
    const crlf = [
      'Error: S8',
      "    at run (data:text/javascript,export function run(){ const SECRET='k';\r",
      " throw new Error('S8')\r",
      '}:2:12)',
      '    at main (/app/index.js:10:5)',
    ].join('\n');
    expect(scrubStackText(crlf)).toBe(
      ['Error: S8', `    at run (${R})`, '    at main (/app/index.js:10:5)'].join('\n'),
    );
    expect(parseV8Stack(crlf)).toEqual([
      { function: 'run', file: R },
      { function: 'main', file: '/app/index.js', line: 10, column: 5 },
    ]);
    const separator =
      "    at run (data:text/javascript,const SECRET='k';\u2028 throw new Error('ls') }:2:12)";
    expect(scrubStackText(separator)).toBe(`    at run (${R}:2:12)`);
    expect(parseV8Stack(separator)).toEqual([{ function: 'run', file: R, line: 2, column: 12 }]);
  });

  it('opens on a data url with media-type parameters, a nested `(data:` in the body, extra space, and the file:// and / spellings of an anonymous frame', () => {
    const body = (first: string): string => `${first}\nSECRET:2:3)\n    at g (/b.js:1:2)`;
    const gMain = '    at g (/b.js:1:2)';
    expect(scrubStackText(body('    at run (data:text/javascript;charset=utf-8,const a=1'))).toBe(
      `    at run (${R})\n${gMain}`,
    );
    expect(parseV8Stack(body('    at foo (data:text/javascript,bar (data:a,b'))[0]).toEqual({
      function: 'foo',
      file: R,
    });
    expect(scrubStackText(body('    at foo (data:text/javascript,bar (data:a,b'))).toBe(
      `    at foo (${R})\n${gMain}`,
    );
    expect(scrubStackText(body('    at f (  data:text/javascript,a'))).toBe(
      `    at f (${R})\n${gMain}`,
    );
    expect(scrubStackText(body('    at f (file:///data:text/javascript,abc'))).toBe(
      `    at f (${R})\n${gMain}`,
    );
    expect(scrubStackText(body('    at f (DATA:TEXT/JAVASCRIPT,abc'))).toBe(
      `    at f (${R})\n${gMain}`,
    );
    expect(
      parseV8Stack(body('    at f (DATA:TEXT/JAVASCRIPT,abc')).map((frame) => frame.function),
    ).toEqual(['f', 'g']);
    const anon = (first: string): string => `${first}\nSECRET:2:3\n    at g (/b.js:1:2)`;
    expect(scrubStackText(anon('    at file:///data:text/javascript,go()'))).toBe(
      `    at ${R}\n${gMain}`,
    );
    expect(scrubStackText(anon('    at /data:text/javascript,go()'))).toBe(`    at ${R}\n${gMain}`);
  });

  it('a message line `at data: …, x` opens no body; a body line ending in `:5)` does not close one, `)\r` does', () => {
    const message = 'Error: x\n    at data: field is required, x\n    at handler (/app/a.js:1:2)';
    expect(scrubStackText(message)).toContain('at handler (/app/a.js:1:2)');
    expect(parseV8Stack(message).map((frame) => frame.function)).toEqual([undefined, 'handler']);
    const paren = 'Error: x\n    at f (data: field is required, x\n    at handler (/app/a.js:1:2)';
    expect(scrubStackText(paren)).toContain('at handler (/app/a.js:1:2)');
    expect(parseV8Stack(paren)).toHaveLength(2);
    const lines = [
      '    at f (data:text/javascript,a',
      'x:5)',
      'SECRET',
      'Z:2:3)\r',
      '    at g (/b.js:1:2)',
    ].join('\n');
    expect(scrubStackText(lines)).toBe(`    at f (${R})\n    at g (/b.js:1:2)`);
  });

  it('a function name holding ` (` does not hide a one-line data: location from either reader', () => {
    const SECRET = 'SECRET_BODY';
    for (const [line, fn] of [
      [
        `    at handler (v2) (data:text/javascript,const x='${SECRET}';throw 1:1:58)`,
        'handler (v2)',
      ],
      [`    at async m (x) (data:text/javascript,${SECRET}:1:2)`, 'async m (x)'],
      [`    at handler (v2) (DATA:text/javascript,${SECRET}:1:2)`, 'handler (v2)'],
      [`    at m (x) (file:///data:text/javascript,${SECRET}:1:2)`, 'm (x)'],
      [
        `    at m (x) (eval at <anonymous> (data:text/javascript,${SECRET}), <anonymous>:1:2)`,
        'm (x)',
      ],
    ] as const) {
      expect(scrubStackText(line)).not.toContain(SECRET);
      const [frame] = parseV8Stack(line);
      expect(JSON.stringify(frame)).not.toContain(SECRET);
      expect(isDataFrameFile(frame?.file ?? '') || (frame?.file ?? '').includes(R)).toBe(true);
      expect(frame?.function).toBe(fn);
    }
    const plain = '    at handler (v2) (/app/a.js:1:2)';
    expect(parseV8Stack(plain)[0]).toEqual({
      function: 'handler',
      file: 'v2) (/app/a.js',
      line: 1,
      column: 2,
    });
  });

  it('a named data: frame clipped mid-body right after `:N:N` (a description cut at its length cap) is still redacted', () => {
    const clipped = 'Error: x\n    at fn (data:text/javascript,SECRET a?1:2:3';
    expect(scrubStackText(clipped)).toBe(`Error: x\n    at fn (${R})`);
    expect(parseV8Stack(clipped)).toEqual([{ function: 'fn', file: R }]);
  });

  it('an anonymous one-line data: frame whose source holds ` (data:x,` stays one closed frame', () => {
    const lines = [
      '    at data:text/javascript,const s = "x (data:text/plain,1)"; throw new Error("q"):1:42',
      '    at async data:text/javascript,const s = "x (data:text/plain;a)"; y:1:9',
      '    at ModuleJob.run (node:internal/modules/esm/module_job:569:25)',
    ].join('\n');
    expect(scrubStackText(lines)).toBe(
      `    at ${R}:1:42\n    at async ${R}:1:9\n    at ModuleJob.run (node:internal/modules/esm/module_job:569:25)`,
    );
    expect(parseV8Stack(lines)).toEqual([
      { file: R, line: 1, column: 42 },
      { file: R, line: 1, column: 9 },
      {
        function: 'ModuleJob.run',
        file: 'node:internal/modules/esm/module_job',
        line: 569,
        column: 25,
      },
    ]);
  });

  it('a body line ending in a clock or ISO time does not close an open frame (only the frame position does)', () => {
    const named = [
      'Error: boom',
      '    at boom (data:text/javascript,',
      '// built 12:30:45',
      "const apiKey = 'SECRET_KEY_XYZ';",
      '// 2026-12-23T16:13:13',
      'const t = a?b:1:2',
      '12:30:45',
      '// spaced 12:30:45 \r',
      '    at fake (SECRET_FAKE.js)',
      'export function boom(){ throw new Error("boom") }:2:35)',
      '    at main (/app/index.js:10:5)',
    ].join('\n');
    expect(scrubStackText(named)).toBe(
      ['Error: boom', `    at boom (${R})`, '    at main (/app/index.js:10:5)'].join('\n'),
    );
    expect(parseV8Stack(named)).toEqual([
      { function: 'boom', file: R },
      { function: 'main', file: '/app/index.js', line: 10, column: 5 },
    ]);
    // an anonymous frame: its opener and its body lines are judged by the same rule (a clock-shaped tail is a time, not a position)
    const anon = [
      '    at data:text/javascript,// built 12:30:45',
      "const apiKey = 'SECRET_KEY_XYZ';",
      '// updated 09:15:00',
      '12:30:45',
      '// spaced 12:30:45 \r',
      'export default x:2:20',
      '    at main (/app/index.js:10:5)',
    ].join('\n');
    expect(scrubStackText(anon)).toBe(`    at ${R}\n    at main (/app/index.js:10:5)`);
    expect(parseV8Stack(anon)).toEqual([
      { file: R },
      { function: 'main', file: '/app/index.js', line: 10, column: 5 },
    ]);
    // a one-line anonymous frame whose source ends in a digit and whose position reads like a clock (`1:12:45`) is read as open and, with no closing line, cut to the end of the stack (#681: fail closed, frames may be lost, body text never ships)
    const digit = [
      '    at data:text/javascript,throw 1:12:45',
      '    at run (node:x:5:6)',
      '    at main (/app/index.js:10:5)',
    ].join('\n');
    expect(scrubStackText(digit)).toBe(`    at ${R}`);
    expect(parseV8Stack(digit)).toEqual([{ file: R }]);
    // a one-digit column or line is no clock: both frames stay
    const narrow = ['    at data:text/javascript,throw 1:12:5', '    at g (/b.js:1:2)'].join('\n');
    expect(parseV8Stack(narrow).map((frame) => frame.column)).toEqual([5, 2]);
    expect(parseV8Stack('    at data:text/javascript,throw x:12:45')[0]).toEqual({
      file: R,
      line: 12,
      column: 45,
    });
    // a clock in the MIDDLE of a closing line does not make it a time; an anonymous body line `a ?1:2` does not close
    const mid = [
      "    at data:text/javascript,const S='sec';",
      'const cond = a ?1:2',
      '// built 12:30:45; y:3:5',
      '    at main (/app/index.js:10:5)',
    ].join('\n');
    expect(scrubStackText(mid)).toBe(`    at ${R}\n    at main (/app/index.js:10:5)`);
    expect(parseV8Stack(mid).map((frame) => frame.function)).toEqual([undefined, 'main']);
    // a one-line anonymous frame whose source ends in a letter or a bracket keeps its position
    expect(parseV8Stack('    at data:text/javascript,throw x:1:8')[0]).toEqual({
      file: R,
      line: 1,
      column: 8,
    });
  });

  it('a one-line anonymous frame whose source ends in an encoded space or a base64 digit keeps its position and the frames after it', () => {
    const lines = [
      '    at data:text/javascript,export%20function%20f()%2F%2Fx%20:1:44',
      '    at Array.map (<anonymous>)',
      '    at f (data:text/javascript,export%2F%2Fx%20:1:26)',
      '    at data:text/javascript;base64,WzFdLm1hcCgp9:1:5',
      '    at ModuleJob.run (node:internal/modules/esm/module_job:569:25)',
    ].join('\n');
    expect(scrubStackText(lines)).toBe(
      [
        `    at ${R}:1:44`,
        '    at Array.map (<anonymous>)',
        `    at f (${R}:1:26)`,
        `    at ${R}:1:5`,
        '    at ModuleJob.run (node:internal/modules/esm/module_job:569:25)',
      ].join('\n'),
    );
    expect(parseV8Stack(lines).map((frame) => [frame.function, frame.file, frame.column])).toEqual([
      [undefined, R, 44],
      ['Array.map', '<anonymous>', undefined],
      ['f', R, 26],
      [undefined, R, 5],
      ['ModuleJob.run', 'node:internal/modules/esm/module_job', 25],
    ]);
  });

  it('an anonymous multi-line frame closes on a bare `:L:C` line (a source ending in a newline) or one with trailing whitespace', () => {
    const bare = [
      "    at data:text/javascript,const S='sec';",
      'null.x;',
      ':2:1',
      '    at main (/app/index.js:10:5)',
    ].join('\n');
    expect(scrubStackText(bare)).toBe(`    at ${R}\n    at main (/app/index.js:10:5)`);
    expect(parseV8Stack(bare).map((frame) => frame.function)).toEqual([undefined, 'main']);
    const spaced = [
      "    at data:text/javascript,const S='sec';",
      'x:2:1 \r',
      '    at main (/app/index.js:10:5)',
    ].join('\n');
    expect(scrubStackText(spaced)).toBe(`    at ${R}\n    at main (/app/index.js:10:5)`);
  });

  it('an embedded frame line (`    at fn (file:L:C)`) inside a named data: body does not close it', () => {
    const lines = [
      'Error: y',
      '    at run (data:text/javascript,export const p = (async () => { await 0; return run(); })()',
      'async function run(){ await 1; throw new Error("y") }',
      '    at fake (SECRET_K.js:1:2)',
      "const MORE_SECRET = 'x';",
      'export default 1}:2:42)',
      '    at main (/app/index.js:10:5)',
    ].join('\n');
    expect(scrubStackText(lines)).toBe(
      ['Error: y', `    at run (${R})`, '    at main (/app/index.js:10:5)'].join('\n'),
    );
    expect(parseV8Stack(lines).map((frame) => frame.function)).toEqual(['run', 'main']);
  });

  it('an embedded frame line with a tab or two-space indent is body too, and a real closing line holding " at " mid-line still closes', () => {
    for (const indent of ['\t', '  ']) {
      const lines = [
        '    at run (data:text/javascript,a',
        `${indent}at fake (SECRET_K.js:1:2)`,
        'SECRET_M',
        'z}:2:4)',
        '    at main (/app/i.js:1:5)',
      ].join('\n');
      expect(scrubStackText(lines)).toBe(`    at run (${R})\n    at main (/app/i.js:1:5)`);
    }
    const closing = [
      '    at run (data:text/javascript,a',
      'b}  // retry at most once:3:4)',
      '    at main (/app/i.js:1:5)',
    ].join('\n');
    expect(scrubStackText(closing)).toBe(`    at run (${R})\n    at main (/app/i.js:1:5)`);
    expect(parseV8Stack(closing).map((frame) => frame.function)).toEqual(['run', 'main']);
  });

  it('a CRLF frame line keeps its function and position when scrubbed, and its line ending', () => {
    expect(
      scrubStackText(
        '    at f (/home/u/app/node_modules/x/a.js:1:2)\r\n    at g (http://h/a.js?v=1&token=abc:3:4) debugId=ab\r',
      ),
    ).toBe(
      '    at f (node_modules/x/a.js:1:2)\r\n    at g (http://h/a.js?v=1&token=%3Credacted%3E:3:4) debugId=ab\r',
    );
  });

  it('a body with a clock time mid-line or a line ending in `N:N` without a leading colon does not close the frame', () => {
    const lines = [
      '    at f (data:text/javascript,const when = "12:30:45 utc";',
      'const cond = a ?1:2',
      "const SECRET = 'hunter2'; x",
      'tail:3:4)',
      '    at g (/b.js:1:2)',
    ].join('\n');
    expect(scrubStackText(lines)).toBe(`    at f (${R})\n    at g (/b.js:1:2)`);
    expect(parseV8Stack(lines).map((frame) => frame.function)).toEqual(['f', 'g']);
  });

  it('an anonymous async data: frame opens a multi-line body in both readers', () => {
    const lines = [
      '    at async data:text/javascript,go()',
      '    at fake (SECRET_F.js)',
      'x:1:2',
      '    at g (/b.js:3:4)',
    ].join('\n');
    expect(parseV8Stack(lines)).toEqual([
      { file: R },
      { function: 'g', file: '/b.js', line: 3, column: 4 },
    ]);
    expect(scrubStackText(lines)).toBe(`    at async ${R}\n    at g (/b.js:3:4)`);
  });

  describe('the span end cannot be spoofed by body text (#681, fail closed)', () => {
    const real = [
      'Error: boom',
      '    at f (data:text/javascript,function f(){',
      'let a = 1;',
      'throw new Error("boom")',
      '}',
      'export {f}:3:11)',
      '    at /app/t.mjs:10:40',
      '    at main (/app/index.js:10:5)',
    ];
    const expectedFrames = [
      { function: 'f', file: R },
      { file: '/app/t.mjs', line: 10, column: 40 },
      { function: 'main', file: '/app/index.js', line: 10, column: 5 },
    ];

    it('real Bun output (captured from bun 1.5.0) parses to the same frames', () => {
      expect(parseV8Stack(real.join('\n'))).toEqual(expectedFrames);
      expect(scrubStackText(real.join('\n'))).toBe(
        [
          'Error: boom',
          `    at f (${R})`,
          '    at /app/t.mjs:10:40',
          '    at main (/app/index.js:10:5)',
        ].join('\n'),
      );
    });

    const withBody = (...body: string[]): string =>
      [real[0], real[1], ...body, 'export {f}:5:11)', real[6], real[7]].join('\n');
    const hostile: Record<string, string[]> = {
      'a line ending in a complete position': ['// SECRET1 foo:1:2)', '// SECRET2 pw=hunter2'],
      'several lines ending in positions': ['// SECRET1 a:1:2)', '// SECRET2 b:3:4)', 'SECRET3'],
      'an embedded frame line': ['// SECRET1    at x (y:1:2)', '// SECRET2'],
      'an embedded frame line after a position line': [
        '// SECRET1 x:1:2)',
        '    at SECRET2 (z:3:4)',
        '// SECRET3',
      ],
      'a run of embedded frame lines at the end of the body': [
        '// SECRET1 x:1:2)',
        '    at SECRET2 (z:3:4)',
        '    at SECRET3 (w:5:6)',
      ],
      'a nested data: frame': [
        '    at g (data:text/javascript,SECRET1',
        'SECRET2:1:2)',
        '    at h (data:text/javascript,SECRET3',
      ],
      'an embedded anonymous frame and a bare position': ['    at SECRET1:1:2', ':1:2)', 'SECRET2'],
    };
    for (const [name, body] of Object.entries(hostile)) {
      it(`no body text survives: ${name}`, () => {
        const stack = withBody(...body);
        const text = scrubStackText(stack);
        const frames = JSON.stringify(parseV8Stack(stack));
        expect(text).not.toContain('SECRET');
        expect(text).not.toContain('hunter2');
        expect(frames).not.toContain('SECRET');
        expect(frames).not.toContain('hunter2');
        // the real frames after the closing line survive
        expect(text).toContain('    at /app/t.mjs:10:40');
        expect(text).toContain('    at main (/app/index.js:10:5)');
        expect(parseV8Stack(stack).slice(-2)).toEqual(expectedFrames.slice(-2));
      });
    }

    it('a body that ENDS in frame-shaped lines (the closing line is one of them) is cut to the end of the stack, nothing leaks', () => {
      const unbalanced = [
        'Error: boom',
        '    at f (data:text/javascript,export function run(){ throw new Error("x"); }',
        '/*',
        '   at a (b):1:2)',
        '   at SECRET_TOKEN ( */:1:34)',
        '    at /app/call.mjs:2:64',
      ].join('\n');
      expect(scrubStackText(unbalanced)).toBe(`Error: boom\n    at f (${R})`);
      expect(parseV8Stack(unbalanced)).toEqual([{ function: 'f', file: R }]);
      const nested = [
        'Error: boom',
        '    at f (data:text/javascript,// SECRET1',
        '    at SECRET2 (y:1:2)',
        '    at SECRET3 (z:3:4):5:11)',
        '    at main (/app/index.js:10:5)',
      ].join('\n');
      expect(scrubStackText(nested)).toBe(`Error: boom\n    at f (${R})`);
      expect(parseV8Stack(nested)).toEqual([{ function: 'f', file: R }]);
    });

    it('a trailing newline (or CRLF) after the last frame keeps the frames after the data: span', () => {
      for (const eol of ['\n', '\r\n']) {
        const stack = `${[
          'Error: boom',
          '    at f (data:text/javascript,function f(){',
          'throw 1',
          '}:2:1)',
          '    at g (/app/a.js:1:2)',
          '    at main (/app/index.js:10:5)',
        ].join(eol)}${eol}${eol}`;
        expect(parseV8Stack(stack).map((frame) => frame.function)).toEqual(['f', 'g', 'main']);
        const text = scrubStackText(stack);
        expect(text).toContain('    at g (/app/a.js:1:2)');
        expect(text).toContain('    at main (/app/index.js:10:5)');
        expect(text).not.toContain('function f');
      }
    });

    it('a real top-level Bun throw (the function frame, then the anonymous module frame) is cut to the function frame (the module frame is the last line in real Bun output)', () => {
      const stack = [
        'Error: boom',
        '    at f (data:text/javascript,function f(){ throw new Error("boom"); }',
        'const SECRET = 1;',
        'f();',
        '// end:1:23)',
        '    at data:text/javascript,function f(){ throw new Error("boom"); }',
        'const SECRET = 1;',
        'f();',
        '// end:3:1',
        '    at /app/t.mjs:10:40',
      ].join('\n');
      expect(parseV8Stack(stack)).toEqual([{ function: 'f', file: R }]);
      expect(scrubStackText(stack)).not.toContain('SECRET');
      // the real shape: the module frame is the last line
      expect(parseV8Stack(stack.split('\n').slice(0, -1).join('\n'))).toEqual([
        { function: 'f', file: R },
      ]);
    });

    it('a data: frame followed by a cause chain cuts the chain (fail closed), and a complete one-line data: frame followed by a message line is read as open', () => {
      const stack = [
        'Error: boom',
        '    at f (data:text/javascript,x:1:2)',
        'Caused by: Error: root',
        '    at h (/app/c.js:3:4)',
      ].join('\n');
      expect(scrubStackText(stack)).toBe(`Error: boom\n    at f (${R})`);
      expect(parseV8Stack(stack)).toEqual([{ function: 'f', file: R }]);
    });

    it('a first body line that ends in a complete position does not close the frame when more lines follow', () => {
      const stack = [
        'Error: boom',
        '    at f (data:text/javascript,// SECRET1 foo:1:2)',
        '// SECRET2 pw=hunter2',
        'export {f}:5:11)',
        '    at main (/app/index.js:10:5)',
      ].join('\n');
      const text = scrubStackText(stack);
      expect(text).toBe(
        ['Error: boom', `    at f (${R})`, '    at main (/app/index.js:10:5)'].join('\n'),
      );
      expect(parseV8Stack(stack)).toEqual([
        { function: 'f', file: R },
        { function: 'main', file: '/app/index.js', line: 10, column: 5 },
      ]);
      const anon = [
        '    at data:text/javascript,// SECRET1 foo:1:2',
        '',
        'SECRET2',
        'x:5:11',
        '    at main (/app/index.js:10:5)',
      ].join('\n');
      expect(scrubStackText(anon)).toBe(`    at ${R}\n    at main (/app/index.js:10:5)`);
      expect(parseV8Stack(anon)).toEqual([
        { file: R },
        { function: 'main', file: '/app/index.js', line: 10, column: 5 },
      ]);
    });

    it('a positioned one-line data: frame at the end of a stack (even one ending in a newline) keeps its position', () => {
      expect(scrubStackText(`    at f (data:text/javascript,x:1:2)\n`)).toBe(
        `    at f (${R}:1:2)\n`,
      );
      expect(parseV8Stack('    at f (data:text/javascript,x:1:2)\n')).toEqual([
        { function: 'f', file: R, line: 1, column: 2 },
      ]);
    });

    it('an unclosed frame in a stack made only of frame lines, after a message line that reads like a closer, cuts to the end', () => {
      const stack = [
        'failed at step:1:2)',
        '    at f (data:text/javascript,SECRET',
        '    at main (/app/index.js:10:5)',
      ].join('\n');
      expect(scrubStackText(stack)).toBe(`failed at step:1:2)\n    at f (${R})`);
      expect(parseV8Stack(stack)).toEqual([{ function: 'f', file: R }]);
    });

    it('an open frame whose own line ends in a position-like `:N:N` (a clipped description) never closes on itself', () => {
      const stack = [
        '    at f (data:text/javascript,SECRET1:5:6',
        '    at main (/app/index.js:10:5)',
      ].join('\n');
      expect(scrubStackText(stack)).toBe(`    at f (${R})`);
      expect(parseV8Stack(stack)).toEqual([{ function: 'f', file: R }]);
    });

    it('a named frame closes only on a line ending `:L:C)`; a clock-shaped last line is no closer either', () => {
      const body = [
        'Error: boom',
        '    at f (data:text/javascript,export function f(){ const a = `x`;',
        'throw new Error("boom") }',
        'const b = `SECRET x:1:2',
        '   at SECRET:3:4`;:2:11)',
        '    at /app/t.mjs:18:106',
      ].join('\n');
      expect(scrubStackText(body)).toBe(`Error: boom\n    at f (${R})`);
      expect(parseV8Stack(body)).toEqual([{ function: 'f', file: R }]);
      const clock = [
        'Error: boom',
        '    at f (data:text/javascript,a',
        'built 12:30:45',
        '    at main (/x.js:1:2)',
      ].join('\n');
      expect(scrubStackText(clock)).toBe(`Error: boom\n    at f (${R})`);
      const anonClock = [
        '    at data:text/javascript,a',
        'built 12:30:45',
        '    at main (/x.js:1:2)',
      ].join('\n');
      expect(scrubStackText(anonClock)).toBe(`    at ${R}`);
    });

    it('a data url with whitespace around its mime type (Bun accepts it) opens a span like any other', () => {
      for (const head of [
        'data:text/javascript ,',
        'data: text/javascript,',
        'data:text/javascript\t,',
      ]) {
        const stack = [
          'Error: x',
          `    at f (${head}export function f(){`,
          '// SECRET1 pw=hunter2',
          'throw new Error("x")',
          '}:3:11)',
          '    at /app/odd.mjs:4:42',
        ].join('\n');
        expect(scrubStackText(stack)).toBe(`Error: x\n    at f (${R})\n    at /app/odd.mjs:4:42`);
        expect(parseV8Stack(stack)).toEqual([
          { function: 'f', file: R },
          { file: '/app/odd.mjs', line: 4, column: 42 },
        ]);
      }
    });

    it('with a body line right after, any data: location is open: a mime holding a newline or inner whitespace (Bun accepts them) cannot hide the body', () => {
      for (const head of [
        'data:text/javascript\n,',
        'data:\ntext/javascript,',
        'data:text/ javascript,',
        'data:a b c d,',
        'data:text/javascript;charset = utf-8,',
      ]) {
        const named = `Error: n\n    at f (${head}export function f(){\n// SECRET_D\nthrow new Error("n")}:3:11)\n    at /app/o.mjs:4:42`;
        expect(scrubStackText(named)).toBe(`Error: n\n    at f (${R})\n    at /app/o.mjs:4:42`);
        expect(parseV8Stack(named)).toEqual([
          { function: 'f', file: R },
          { file: '/app/o.mjs', line: 4, column: 42 },
        ]);
      }
      // the anonymous frame, with a mime that only the whitespace allowance reads as a data url
      const anon =
        '    at data:text/javascript ,const SECRET_T = 1;\nthrow new Error("top")\n:2:11';
      expect(scrubStackText(anon)).toBe(`    at ${R}`);
      expect(
        scrubStackText('    at data: text/javascript,SECRET\nx:1:2\n    at m (/a.js:1:2)'),
      ).toBe(`    at ${R}\n    at m (/a.js:1:2)`);
      expect(scrubStackText('    at data:a b,SECRET\nx:1:2\n    at m (/a.js:1:2)')).toBe(
        `    at ${R}\n    at m (/a.js:1:2)`,
      );
    });

    it('an anonymous data url with leading whitespace before its mime, no body line after, is open too', () => {
      expect(scrubStackText('    at data: text/javascript,SECRET\n    at m (/a.js:1:2)')).toBe(
        `    at ${R}`,
      );
    });

    it('a long run of whitespace after `data:` costs time linear in its length (no polynomial backtracking)', () => {
      const run = ' '.repeat(200000);
      for (const stack of [
        `    at f (data:${run}x\n    at g (/a.js:1:2)`,
        `    at data:${run}x\n    at g (/a.js:1:2)`,
        `    at f (data: (data: (data:${run}x\n    at g (/a.js:1:2)`,
      ]) {
        const started = cpuNowMs();
        parseV8Stack(stack);
        scrubStackText(stack);
        expect(cpuNowMs() - started).toBeLessThan(5000);
      }
    });

    it('a mime of any length opens a span; the redacted marker as a mime prefix still does; a path in front of ` (data:` is no function name', () => {
      const long = 'a'.repeat(300);
      for (const head of [
        `data:${long},`,
        'data:%3Credacted%3E,',
        'data:%3Credacted%3E ,',
        'data:%3Credacted%3E SECRET1 ,',
        'data:%3Credacted%3E:1 ,',
      ]) {
        // (a mime of several whitespace-separated tokens is only read when a body line follows: the second variant below)
        const strict = !head.includes('SECRET1') && !head.includes(':1 ,');
        if (strict) {
          const named = [
            'Error: boom',
            `    at f (${head}export function f(){ throw new Error("boom"); } /*`,
            '    at SECRET_BODY (x:1:2)',
            'rest',
            '*/:1:32)',
            '    at /app/t.mjs:10:40',
          ].join('\n');
          expect(scrubStackText(named)).toBe(
            `Error: boom\n    at f (${R})\n    at /app/t.mjs:10:40`,
          );
          expect(parseV8Stack(named)).toEqual([
            { function: 'f', file: R },
            { file: '/app/t.mjs', line: 10, column: 40 },
          ]);
          const anon = `    at ${head}throw 1 /*\n    at SECRET_BODY (x:1:2)\nrest\n*/:1:12\n    at /app/t.mjs:10:40`;
          expect(scrubStackText(anon)).toBe(`    at ${R}\n    at /app/t.mjs:10:40`);
        }
        // a body line (not a frame line) right after the opener: the any-mime rule, with the marker exemption narrowed
        const body = `    at f (${head}export function f(){ throw 1 }\n/*\n    at SECRET_BODY (x:1:2)\n*/:1:32)\n    at /app/t.mjs:10:40`;
        expect(scrubStackText(body)).toBe(`    at f (${R})\n    at /app/t.mjs:10:40`);
        const anonBody = `    at ${head}throw 1\n/*\n    at SECRET_BODY (x:1:2)\n*/:1:12\n    at /app/t.mjs:10:40`;
        expect(scrubStackText(anonBody)).toBe(`    at ${R}\n    at /app/t.mjs:10:40`);
      }
      const path = ['    at /home/u/app (data:x/y.js:1:2', 'Caused by: Error: i'].join('\n');
      expect(scrubStackText(path)).toBe(`    at ${R}`);
      expect(parseV8Stack(path)).toEqual([{ file: R }]);
      // a url that merely STARTS with the redacted marker is a real data url (Bun accepts `)`, `:` and whitespace in the mime): its body is cut, whatever follows the marker
      for (const tail of [
        '), function f(){ throw 1 } // SECRET_A',
        '))',
        ')',
        ':1:2)',
        ':1:2',
        ' ',
        '',
      ]) {
        const spoof = `    at f (data:%3Credacted%3E${tail}\n,SECRET_B\nSECRET_C\n:1:26)\n    at g (/a.js:1:2)`;
        expect(scrubStackText(spoof)).not.toContain('SECRET');
        expect(JSON.stringify(parseV8Stack(spoof))).not.toContain('SECRET');
        const anonSpoof = `    at data:%3Credacted%3E${tail}\n,SECRET_B\nSECRET_C\n:1:26\n    at g (/a.js:1:2)`;
        expect(scrubStackText(anonSpoof)).not.toContain('SECRET');
        expect(JSON.stringify(parseV8Stack(anonSpoof))).not.toContain('SECRET');
      }
    });

    it('a redacted frame followed by a message line is read as open (fail closed): the chain after it is cut, a redacted frame followed by frames is stable', () => {
      const once = `Error: o\n    at f (${R})\nCaused by: Error: i\n    at g (/a.js:1:2)`;
      expect(scrubStackText(once)).toBe(`Error: o\n    at f (${R})`);
      const stable = `Error: o\n    at f (${R})\n    at data:%3Credacted%3E\n    at g (/a.js:1:2)`;
      expect(scrubStackText(stable)).toBe(stable);
      expect(scrubStackText(scrubStackText(stable))).toBe(stable);
    });

    it('an unindented `at ` line is message text: it is no frame, ends no trailing run and is no body-follows exception', () => {
      expect(scrubStackText('    at f (data:text/javascript,SECRET\nfoo:1:2)\nat SECRET2')).toBe(
        `    at f (${R})`,
      );
      expect(
        scrubStackText('    at f (data:text/javascript,x:1:2)\nat SECRET\n    at main (/a.js:1:2)'),
      ).toBe(`    at f (${R})`);
    });

    it('a debugId suffix that makes the whole line look closed does not close an open frame', () => {
      const stack = '    at f (data:text/javascript,SECRET1 debugId=a:1:2)\n    at SECRET2 (y:1:2)';
      expect(scrubStackText(stack)).toBe(`    at f (${R})`);
    });

    it('a stack whose last line before the frames is no closer is cut to its end', () => {
      const stack = [
        'Error: boom',
        '    at f (data:text/javascript,SECRET1',
        'SECRET2 not a closer',
        '    at main (/app/index.js:10:5)',
      ].join('\n');
      expect(scrubStackText(stack)).toBe(`Error: boom\n    at f (${R})`);
      expect(parseV8Stack(stack)).toEqual([{ function: 'f', file: R }]);
    });

    it('two data: frames in one stack: the span of the first reaches the last closing line (frames between are lost, nothing leaks)', () => {
      const stack = [
        'Error: boom',
        '    at a (data:text/javascript,SECRET1',
        'SECRET2:1:2)',
        '    at b (/app/b.js:1:2)',
        '    at c (data:text/javascript,SECRET3',
        'SECRET4:3:4)',
        '    at main (/app/index.js:10:5)',
      ].join('\n');
      const text = scrubStackText(stack);
      expect(text).not.toContain('SECRET');
      expect(text).toContain('    at main (/app/index.js:10:5)');
      expect(parseV8Stack(stack).map((frame) => frame.function)).toEqual(['a', 'main']);
    });

    it('stays linear on a long run of open-looking frame lines', () => {
      const lines = ['Error: x'];
      for (let i = 0; i < 20000; i++) lines.push('    at f (data:text/javascript,x');
      lines.push('last:1:2)');
      const stack = lines.join('\n');
      const started = cpuNowMs();
      expect(scrubStackText(stack)).toBe(`Error: x\n    at f (${R})`);
      expect(parseV8Stack(stack)).toEqual([{ function: 'f', file: R }]);
      expect(cpuNowMs() - started).toBeLessThan(5000);
    });
  });

  it('a one-line data: frame and ordinary frames are untouched by the multi-line handling', () => {
    expect(
      scrubStackText('Error: x\n    at f (data:text/javascript,a:1:2)\n    at g (/b.js:3:4)'),
    ).toBe(`Error: x\n    at f (${R})\n    at g (/b.js:3:4)`.replace(`(${R})`, `(${R}:1:2)`));
  });
});

describe('scrubStackText — a data: frame in the fn@location dialect (#654)', () => {
  const R = 'data:%3Credacted%3E';

  it.each([
    ['@data:text/javascript,var k="a";mail@example.com:1:2', `@${R}:1:2`],
    ['@data:text/javascript,const u="git@github.com:org/repo";throw 1:1:1', `@${R}:1:1`],
    ['eval@data:text/javascript,x@y.z:1:2', `eval@${R}:1:2`],
    ['global code@data:text/javascript,SECRET@a:b:3:4', `global code@${R}:3:4`],
    ['@DATA:text/javascript,a@b:c:1:2', `@${R}:1:2`],
    ['mail@x@data:text/javascript,class C{"mail@x"(){}};var SECRET=1:1:41', `mail@x@${R}:1:41`],
    ['a@b@file:///data:text/javascript,SECRET@y.z:3:4', `a@b@${R}:3:4`],
    ['f@file:///data:text/javascript,a@b:c:1:2', `f@${R}:1:2`],
    ['@file:///data:text/javascript,a@b:c:1:2', `@${R}:1:2`],
    ['@data:text/javascript,SECRET:1:2', `@${R}:1:2`],
    ['f@ data:text/javascript,SECRET:1:2', `f@${R}:1:2`],
  ])('redacts %s whole', (line, expected) => {
    const out = scrubStackText(line);
    expect(out).toBe(expected);
    expect(out).not.toContain('SECRET');
    expect(out).not.toContain('github');
  });

  it('keeps the first @ as the separator when a URL precedes a later @data (credentials, a query)', () => {
    expect(scrubStackText('f@https://alice:SECRETPW@data:8443/app.js:1:2')).not.toContain(
      'SECRETPW',
    );
    expect(
      scrubStackText('f@https://cdn.test/x.js?token=SECRETTOK&from=me@data:1:2'),
    ).not.toContain('SECRETTOK');
    expect(parseLocation('https://alice:SECRETPW@data:8443/app.js:1:2').file).toBe(
      'https://alice:%3Credacted%3E@data:8443/app.js',
    );
  });

  it('a `://` inside the function name does not stop the data: separator', () => {
    expect(scrubStackText('o["https://u@h"]@data:text/javascript,SECRET:1:2')).toBe(
      `o["https://u@h"]@${R}:1:2`,
    );
  });

  it('leaves other @ frames as they were', () => {
    expect(scrubStackText('f@https://cdn.example.com/app.js:1:2')).toBe(
      'f@https://cdn.example.com/app.js:1:2',
    );
    expect(scrubStackText('@/app/x.js:1:2')).toBe('@/app/x.js:1:2');
    expect(scrubStackText('hello@databank:1')).toBe('hello@databank:1');
  });
});

describe('parseLocation — a data: script is a payload, not a location (#654)', () => {
  const R = 'data:%3Credacted%3E';

  it.each([
    ['data:text/javascript,secret()', R],
    ['data:text/javascript;base64,U0VDUkVU', R],
    ['DATA:text/javascript,secret()', R],
    ['data:text/javascript,fetch("https://a.test/?token=SECRET")', R],
    ['data:text/javascript,x:1:2', R],
  ])('redacts the top-level file %s', (file, expected) => {
    expect(parseLocation(`${file}:3:7`)).toEqual({ file: expected, line: 3, column: 7 });
    expect(parseLocation(file).file).toBe(expected);
  });

  it.each([
    ['eval at f (data:text/javascript,a(b),c:1:2), <anonymous>', `eval at f (${R}), <anonymous>`],
    ['eval at f (data:text/javascript,SECRET), <anonymous>', `eval at f (${R}), <anonymous>`],
    [
      'eval at f (data:text/javascript,x://SECRET:1:2), <anonymous>',
      `eval at f (${R}), <anonymous>`,
    ],
    ['eval at f (data:text/javascript,SECRET:1:2)', `eval at f (${R})`],
    ['eval at f (  data:text/javascript,SECRET:1:2), <anonymous>', `eval at f (${R}), <anonymous>`],
  ])('redacts the origin of %s', (file, expected) => {
    const frame = parseLocation(`${file}:3:4`);
    expect(frame.file).toBe(expected);
    expect(frame.file).not.toContain('SECRET');
    expect(frame.line).toBe(3);
  });

  it('keeps the whole tail out when a body holds a wrapper end (`), `)', () => {
    const file = parseLocation(
      'eval at f (data:text/javascript,a), SECRET(b:1:2), <anonymous>:3:4',
    ).file;
    expect(file).not.toContain('SECRET');
    expect(file).toContain(R);
  });

  it('a clipped line cuts the data: origin even when its body holds a wrapper end (`), `)', () => {
    const file = parseLocation(
      `eval at f (data:text/javascript,a), bSECRET${'x'.repeat(5000)}:1:2), <anonymous>:3:4`,
    ).file;
    expect(file).toBe(`eval at f (${R}…`);
  });

  it("redacts Bun's spelling of a data: module frame, file:///data:… (the body is URL-encoded in it)", () => {
    const file = 'file:///data:text/javascript,const%20s=%22SECRET%22;%20eval(...)';
    expect(parseLocation(`${file}:1:16`)).toEqual({ file: R, line: 1, column: 16 });
    expect(parseV8Stack(`Error\n    at <anonymous> (${file}:1:16)`)[0]?.file).toBe(R);
    expect(isDataFrameFile('/data:text/javascript,SECRET')).toBe(true);
    expect(parseLocation('file:///app/database.js:1:2').file).toBe('/app/database.js');
  });

  it('a line ending in `),` or holding `),` + a tab: only `, ` + whitespace is a wrapper end', () => {
    expect(parseLocation('eval at f (data:text/javascript,a),').file).toBe(`eval at f (${R}`);
    expect(parseLocation('eval at f (data:text/javascript,a:1:2),\t<anonymous>').file).toBe(
      `eval at f (${R}),\t<anonymous>`,
    );
  });

  it('an eval origin spelled file:///data:… is redacted whole, even with a `)` in the body', () => {
    expect(
      parseLocation(
        'eval at <anonymous> (file:///data:text/javascript,x=%22),%20SECRET%22;eval(1):1:3), <anonymous>:1:3',
      ).file,
    ).toBe(`eval at <anonymous> (${R}), <anonymous>`);
  });

  it('an unclosed data: origin after a closed wrapper is cut at ITS parenthesis, the earlier text kept', () => {
    expect(
      parseLocation(
        'eval at g (eval at h (/a.js:1:2), <anonymous>:1:1) (data:text/javascript,SECRET',
      ).file,
    ).toBe(`eval at g (eval at h (/a.js:1:2), <anonymous>:1:1) (${R}`);
  });

  it('`)x` is not a wrapper end, `//data:` is a data: file, and `\r` / `\n` after the comma end a wrapper', () => {
    expect(parseLocation('eval at f (data:text/javascript,a)x SECRET').file).toBe(
      `eval at f (${R}`,
    );
    expect(isDataFrameFile('//data:text/javascript,SECRET')).toBe(true);
    expect(parseLocation('eval at f (data:text/javascript,a:1:2),\r<anonymous>').file).toBe(
      `eval at f (${R}),\r<anonymous>`,
    );
    expect(parseLocation('eval at f (data:text/javascript,a:1:2),\n<anonymous>').file).toBe(
      `eval at f (${R}),\n<anonymous>`,
    );
  });

  it('an unclosed origin whose body holds `),x` (no wrapper end) is cut at its parenthesis', () => {
    expect(parseLocation('eval at f (data:text/javascript,a),SECRET').file).toBe(`eval at f (${R}`);
  });

  it('is case-insensitive in an eval origin and tolerates leading whitespace on a top-level file', () => {
    expect(parseLocation('eval at f (DATA:text/javascript,SECRET:1:2), <anonymous>:3:4').file).toBe(
      `eval at f (${R}), <anonymous>`,
    );
    expect(parseLocation('  data:text/javascript,SECRET:3:4').file).toBe(R);
  });

  it('a nested eval keeps the outer closers, as V8 prints it (`))` run), and leaks nothing', () => {
    expect(
      parseLocation(
        'eval at <anonymous> (eval at f (data:text/javascript,const S="SECRET";:1:22)), <anonymous>:1:7',
      ).file,
    ).toBe(`eval at <anonymous> (eval at f (${R})), <anonymous>`);
    expect(
      parseLocation(
        'eval at g (eval at f (data:text/javascript,SECRET:1:2), <anonymous>:3:4), <anonymous>:5:6',
      ).file,
    ).toBe(`eval at g (eval at f (${R}), <anonymous>`); // flattened to the last wrapper end: the outer position is lost, nothing leaks
  });

  it('an unclosed origin followed by text that is not a wrapper end is cut at its parenthesis', () => {
    expect(parseLocation('eval at f (data:text/javascript,a) SECRET').file).toBe(`eval at f (${R}`);
  });

  it('a hostile line of many data: starts and closers costs milliseconds, not a second', () => {
    const line = `eval at f ${'(data:'.repeat(300)}${')'.repeat(2000)}x`;
    const started = cpuNowMs();
    parseLocation(`${line}:1:2`);
    expect(cpuNowMs() - started).toBeLessThan(500);
  });

  it('isDataFrameFile is true for a data: file and an eval origin inside one, and for nothing else', () => {
    expect(isDataFrameFile(R)).toBe(true);
    expect(isDataFrameFile(`eval at f (${R}), <anonymous>`)).toBe(true);
    expect(isDataFrameFile('/app/data.js')).toBe(false);
    expect(isDataFrameFile('eval at f (/app/x.js:1:2), <anonymous>')).toBe(false);
  });

  it('cuts a clipped, unclosed data: origin at its parenthesis', () => {
    const file = parseLocation(`eval at f (data:text/javascript,SECRET${'x'.repeat(5000)}`).file;
    expect(file).toBe(`eval at f (${R}…`);
  });

  it('leaves a non-data eval origin and a bare word starting with "data" alone', () => {
    expect(parseLocation('eval at f (/app/x.js:1:2), <anonymous>:3:4').file).toBe(
      'eval at f (/app/x.js:1:2), <anonymous>',
    );
    expect(parseLocation('/app/data:x.js:1:2').file).toBe('/app/data:x.js');
    expect(parseLocation('database.js:1:2').file).toBe('database.js');
  });

  it('every data: script is ONE grouping identity, whatever its body', () => {
    expect(parseLocation('data:text/javascript,a:1:1').file).toBe(
      parseLocation('data:text/javascript,b:1:1').file,
    );
  });

  it('a V8 stack line with a data: frame ships no body', () => {
    const frames = parseV8Stack('    at f (data:text/javascript,SECRET:3:7)');
    expect(frames).toEqual([{ function: 'f', file: R, line: 3, column: 7 }]);
  });
});

describe('parseLocation', () => {
  it('parses file:line:column and scrubs the path (file:// and webpack://)', () => {
    expect(parseLocation('file:///app/main.js:1:1')).toEqual({
      file: '/app/main.js',
      line: 1,
      column: 1,
    });
    expect(parseLocation('webpack:///./src/app.ts:3:7')).toEqual({
      file: './src/app.ts',
      line: 3,
      column: 7,
    });
  });

  it('returns a bare scrubbed file when there is no line:column', () => {
    expect(parseLocation('<anonymous>')).toEqual({ file: '<anonymous>' });
    expect(parseLocation('file:///lib/x.js')).toEqual({ file: '/lib/x.js' });
  });

  it('only strips the full file:// and webpack:// prefixes, not a single-slash lookalike', () => {
    expect(parseLocation('file:/local/x.js')).toEqual({ file: 'file:/local/x.js' });
    expect(parseLocation('webpack:/local/x.js')).toEqual({ file: 'webpack:/local/x.js' });
  });

  it('does not split a location whose file part would be empty or non-numeric line/col', () => {
    // `(.+)` (not `.*`) requires a non-empty file; `(\\d+)` requires real digits.
    expect(parseLocation(':1:2')).toEqual({ file: ':1:2' });
    expect(parseLocation('a::2')).toEqual({ file: 'a::2' });
  });

  it('requires a fully-numeric column anchored to the end (no empty / trailing-garbage column)', () => {
    // Pins `(\\d+)$`: an empty column or trailing junk must NOT match (stays a bare file).
    expect(parseLocation('a:1:')).toEqual({ file: 'a:1:' });
    expect(parseLocation('a:1:2extra')).toEqual({ file: 'a:1:2extra' });
  });
});

describe('formatStack', () => {
  it('renders frames with function, file, line and column', () => {
    expect(formatStack([{ function: 'doWork', file: '/a.js', line: 10, column: 5 }])).toBe(
      '    at doWork (/a.js:10:5)',
    );
  });

  it('uses <anonymous> for a frame without a function name', () => {
    expect(formatStack([{ file: '/a.js', line: 1, column: 2 }])).toBe(
      '    at <anonymous> (/a.js:1:2)',
    );
  });

  it('omits line/column for a frame that has none', () => {
    expect(formatStack([{ function: 'f', file: '<anonymous>' }])).toBe('    at f (<anonymous>)');
  });

  it('omits the location numbers unless BOTH line and column are present', () => {
    // The `&&` is load-bearing: a half-located frame must not render ":undefined".
    expect(formatStack([{ function: 'f', file: '/a', line: 5 }])).toBe('    at f (/a)');
    expect(formatStack([{ function: 'f', file: '/a', column: 5 }])).toBe('    at f (/a)');
  });

  it('keeps an explicit empty function name (?? only fills undefined, not "")', () => {
    expect(formatStack([{ function: '', file: '/a', line: 1, column: 2 }])).toBe(
      '    at  (/a:1:2)',
    );
  });

  it('joins multiple frames with newlines and round-trips a parsed stack', () => {
    const stack = '    at a (/x.js:1:2)\n    at b (/y.js:3:4)';
    expect(formatStack(parseV8Stack(stack))).toBe(stack);
  });

  it('returns an empty string for no frames', () => {
    expect(formatStack([])).toBe('');
  });

  it('appends an additive ` debugId=<id>` suffix when a frame carries a debug-ID', () => {
    expect(
      formatStack([{ function: 'f', file: '/a.js', line: 1, column: 2, debugId: 'abc-123' }]),
    ).toBe('    at f (/a.js:1:2) debugId=abc-123');
  });

  it('omits the suffix for frames without a debug-ID', () => {
    expect(formatStack([{ function: 'f', file: '/a.js', line: 1, column: 2 }])).not.toContain(
      'debugId',
    );
  });
});

describe('callSiteFrames — a stack for a value that never had one', () => {
  // A thrown non-Error (a string, a plain object, null) carries no stack, so `crash.json` shipped
  // `frames: []`. That costs more than a location: worker/crash/managed/common.py:88 only emits
  // grouping signatures when it has a top frame, so EVERY occurrence became a new issue. Four
  // identical `logException('...')` calls produced SBROWSER-32/35/38/41, one event each.
  //
  // The caller's own frames are the fault site; only the SDK's frames have to go.

  it('drops the boundary and everything the SDK called above it (Error.captureStackTrace)', () => {
    const parse = (stack: string) =>
      stack
        .split('\n')
        .filter((l) => l.trim().startsWith('at '))
        .map((l) => ({ file: 'f', function: l.trim().slice(3).split(' ')[0] }) as StackFrame);

    function boundary(): StackFrame[] {
      return callSiteFrames(new Error(), boundary, parse);
    }
    function applicationCode(): StackFrame[] {
      return boundary();
    }

    const frames = applicationCode();
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0]?.function).toBe('applicationCode'); // the caller, not the SDK
    expect(frames.map((f) => f.function)).not.toContain('boundary');
  });

  it('falls back to dropping exactly the boundary frame where captureStackTrace is absent', () => {
    // Measured 2026-08-26: Chromium, Firefox AND WebKit all expose Error.captureStackTrace, so this
    // path is for older engines only. It stays deterministic by construction rather than by matching
    // function names (which minification renames): the Error is created INSIDE the boundary, so the
    // boundary is always frame 0 and dropping one frame is exact.
    const original = (Error as { captureStackTrace?: unknown }).captureStackTrace;
    (Error as { captureStackTrace?: unknown }).captureStackTrace = undefined;
    try {
      const parse = (): StackFrame[] => [
        { file: 'sdk', function: 'boundary' },
        { file: 'app', function: 'applicationCode' },
      ];
      const frames = callSiteFrames(new Error(), function boundary() {}, parse);
      expect(frames.map((f) => f.function)).toEqual(['applicationCode']);
    } finally {
      (Error as { captureStackTrace?: unknown }).captureStackTrace = original;
    }
  });

  it('fallback drops `sdkFrames` frames when the boundary is not the frame the Error is built in', () => {
    const original = (Error as { captureStackTrace?: unknown }).captureStackTrace;
    (Error as { captureStackTrace?: unknown }).captureStackTrace = undefined;
    try {
      const parse = (): StackFrame[] => [
        { file: 'sdk', function: 'internal' },
        { file: 'sdk', function: 'wrapper' },
        { file: 'app', function: 'applicationCode' },
      ];
      const frames = callSiteFrames(new Error(), function wrapper() {}, parse, 2);
      expect(frames.map((f) => f.function)).toEqual(['applicationCode']);
    } finally {
      (Error as { captureStackTrace?: unknown }).captureStackTrace = original;
    }
  });

  it('returns no frames when the engine produces no stack at all', () => {
    // Very old engines (and some embedded ones) leave `error.stack` undefined. `?? ''` keeps that a
    // frameless report rather than a thrown SDK — the same outcome as before this existed.
    const original = (Error as { captureStackTrace?: unknown }).captureStackTrace;
    (Error as { captureStackTrace?: unknown }).captureStackTrace = undefined;
    try {
      const noStack = new Error();
      Object.defineProperty(noStack, 'stack', { value: undefined });
      expect(callSiteFrames(noStack, function boundary() {}, parseV8Stack)).toEqual([]);
    } finally {
      (Error as { captureStackTrace?: unknown }).captureStackTrace = original;
    }
  });

  it('returns no frames when the engine produces no stack, WITH captureStackTrace present', () => {
    // Symmetric case: the capture runs but the engine leaves nothing readable on the target.
    const original = (Error as { captureStackTrace?: unknown }).captureStackTrace;
    (Error as { captureStackTrace?: unknown }).captureStackTrace = () => undefined;
    try {
      expect(callSiteFrames(new Error(), function boundary() {}, parseV8Stack)).toEqual([]);
    } finally {
      (Error as { captureStackTrace?: unknown }).captureStackTrace = original;
    }
  });

  // Recorded from the macOS `jsc` shell (JavaScriptCore, the engine under Safari and every iOS WebView),
  // 2026-10-12, paths shortened. JSC has no `at`: `function@location`.
  const JSC_BOUNDARY_DROPPED =
    'applicationCode@https://app.example.com/main.js:12:30\nglobal code@https://app.example.com/main.js:20:11';
  const JSC_FULL_STACK =
    'internalLog@https://app.example.com/sdk.js:2:41\nlogException@https://app.example.com/sdk.js:4:49\napplicationCode@https://app.example.com/main.js:12:30\nglobal code@https://app.example.com/main.js:20:11';
  const atParser = (stack: string): StackFrame[] =>
    stack
      .split('\n')
      .map((l) => l.split('@'))
      .map(([fn, file]) => ({ function: fn, file }) as StackFrame);

  it('captures into a plain holder, never re-capturing the Error: JSC ignores a second capture', () => {
    // JavaScriptCore does not re-capture an Error that already has a stack, so frame 0 stayed the SDK
    // frame. A fresh holder object has no stack to keep.
    const original = (Error as { captureStackTrace?: unknown }).captureStackTrace;
    const targets: object[] = [];
    (Error as { captureStackTrace?: unknown }).captureStackTrace = (t: { stack?: string }) => {
      targets.push(t);
      t.stack = JSC_BOUNDARY_DROPPED;
    };
    try {
      const error = new Error();
      const boundary = function boundary() {};
      const frames = callSiteFrames(error, boundary, atParser);
      expect(targets).toHaveLength(1);
      expect(targets[0]).not.toBe(error);
      expect(targets[0]).not.toBeInstanceOf(Error);
      expect(frames[0]?.function).toBe('applicationCode');
      expect(frames.map((f) => f.function)).toEqual(['applicationCode', 'global code']);
    } finally {
      (Error as { captureStackTrace?: unknown }).captureStackTrace = original;
    }
  });

  it('passes the boundary to captureStackTrace', () => {
    const original = (Error as { captureStackTrace?: unknown }).captureStackTrace;
    const seen: unknown[] = [];
    (Error as { captureStackTrace?: unknown }).captureStackTrace = (_t: object, fn: unknown) => {
      seen.push(fn);
    };
    try {
      const boundary = function boundary() {};
      callSiteFrames(new Error(), boundary, atParser);
      expect(seen).toEqual([boundary]);
    } finally {
      (Error as { captureStackTrace?: unknown }).captureStackTrace = original;
    }
  });

  it('fallback on a recorded JSC stack drops the SDK frames and leaves the application first', () => {
    const original = (Error as { captureStackTrace?: unknown }).captureStackTrace;
    (Error as { captureStackTrace?: unknown }).captureStackTrace = undefined;
    try {
      const error = new Error();
      Object.defineProperty(error, 'stack', { value: JSC_FULL_STACK });
      const frames = callSiteFrames(error, function logException() {}, atParser, 2);
      expect(frames[0]?.function).toBe('applicationCode');
    } finally {
      (Error as { captureStackTrace?: unknown }).captureStackTrace = original;
    }
  });

  it('never throws and never leaves the caller without an array', () => {
    const frames = callSiteFrames(
      new Error(),
      function boundary() {},
      () => {
        throw new Error('parser exploded');
      },
    );
    expect(frames).toEqual([]);
  });
});

describe("scrubFramePath — the customer's filesystem must not ship in a crash", () => {
  // A Node crash frame carried the FULL absolute path: the OS username, the home-directory layout and
  // often an internal project codename, in every report. The SDK's rule is that privacy-relevant data is
  // obscured to the maximum extent possible BY DEFAULT, and this was shipped behaviour that broke it.

  it('truncates a dependency path at the FIRST node_modules boundary, not the last', () => {
    // Load-bearing. `file` is the key of the `file → debugId` source-map join, so two distinct files
    // scrubbing to one string would hand a frame the WRONG debug id and symbolicate it against the wrong
    // map — worse than the leak. Measured on a real 24,591-file pnpm tree: truncating at the LAST
    // boundary collapses 2,783 distinct files onto shared keys; at the FIRST, zero.
    expect(
      parseLocation('/Users/jane/app/node_modules/a/node_modules/lodash/index.js:1:1').file,
    ).toBe('node_modules/a/node_modules/lodash/index.js');
    // …so a nested copy stays distinguishable from a hoisted one, which is the whole duplicate-package
    // signal: same package, two versions, one process.
    expect(parseLocation('/Users/jane/app/node_modules/lodash/index.js:1:1').file).toBe(
      'node_modules/lodash/index.js',
    );
  });

  it('keeps the pnpm version directory, which carries the version for free', () => {
    expect(
      parseLocation('/Users/jane/app/node_modules/.pnpm/ipaddr.js@2.4.0/node_modules/ipaddr.js:1:1')
        .file,
    ).toBe('node_modules/.pnpm/ipaddr.js@2.4.0/node_modules/ipaddr.js');
  });

  it('leaves a URL alone — a browser frame is not a filesystem path', () => {
    // The leak is node-family only. Scrubbing a URL would destroy the origin, which IS the useful part.
    expect(parseLocation('https://app.example.com/static/js/main.abc.js:9:1').file).toBe(
      'https://app.example.com/static/js/main.abc.js',
    );
  });

  it('leaves an already-relative path alone', () => {
    expect(parseLocation('./src/app.ts:3:7').file).toBe('./src/app.ts');
  });
});

describe('setStackAppRoot — application paths must not carry the machine', () => {
  afterEach(() => {
    setStackAppRoot(undefined); // module state: every test must leave it as it found it
  });

  it('relativises a frame beneath the app root', () => {
    // The other half of the frame-path leak. Dependency frames have `node_modules` as a landmark;
    // application frames have none, so the platform has to say where the project starts.
    setStackAppRoot('/Users/jane/work/acme-secret');
    expect(parseLocation('/Users/jane/work/acme-secret/src/checkout.js:9:3').file).toBe(
      './src/checkout.js',
    );
  });

  // The platform (`@bugsee/node`) sets it and every copy of core parses stacks (the ESM and CJS builds, a package that inlined core):
  // a module-level value is per copy, so a copy the platform never told would ship absolute paths.
  it('one root for every copy of core: set in one module copy, applied by another (and cleared by it)', async () => {
    vi.resetModules();
    const copy = await import('./stack');
    expect(copy.setStackAppRoot).not.toBe(setStackAppRoot); // really another module instance
    copy.setStackAppRoot('/Users/jane/app');
    expect(parseLocation('/Users/jane/app/src/a.js:1:1').file).toBe('./src/a.js');
    setStackAppRoot(undefined);
    expect(copy.parseV8Stack('Error: x\n    at f (/Users/jane/app/src/b.js:2:3)')[0]?.file).toBe(
      '/Users/jane/app/src/b.js',
    );
  });

  it('accepts a root that already ends in a separator', () => {
    setStackAppRoot('/Users/jane/app/');
    expect(parseLocation('/Users/jane/app/src/a.js:1:1').file).toBe('./src/a.js');
  });

  it('does NOT match a sibling directory that merely shares a prefix', () => {
    // `/app` must not swallow `/apples`. Storing the root with its separator is what prevents it.
    setStackAppRoot('/app');
    expect(parseLocation('/apples/x.js:1:1').file).toBe('/apples/x.js');
  });

  it('leaves a frame OUTSIDE the app root alone', () => {
    setStackAppRoot('/Users/jane/app');
    expect(parseLocation('/usr/local/lib/tool.js:1:1').file).toBe('/usr/local/lib/tool.js');
  });

  it('still truncates dependencies at node_modules, root or no root', () => {
    // Order matters: a dependency inside the project would otherwise relativise to
    // `./node_modules/express/...`, which is longer and says nothing extra.
    setStackAppRoot('/Users/jane/app');
    expect(parseLocation('/Users/jane/app/node_modules/express/index.js:1:1').file).toBe(
      'node_modules/express/index.js',
    );
  });

  it('restores absolute paths when the root is cleared', () => {
    setStackAppRoot('/Users/jane/app');
    setStackAppRoot(undefined);
    expect(parseLocation('/Users/jane/app/src/a.js:1:1').file).toBe('/Users/jane/app/src/a.js');
  });

  it('ignores an empty root rather than relativising everything to nothing', () => {
    setStackAppRoot('');
    expect(parseLocation('/Users/jane/app/src/a.js:1:1').file).toBe('/Users/jane/app/src/a.js');
  });

  it('leaves URLs alone, root or no root', () => {
    setStackAppRoot('/Users/jane/app');
    expect(parseLocation('https://app.test/static/main.js:1:1').file).toBe(
      'https://app.test/static/main.js',
    );
  });

  it('reaches the appended console stack too, not just crash frames', () => {
    // `console.trace` appends `formatStack` into the log MESSAGE, which is why this is scrubbed at parse
    // time rather than in the crash path: a fix that covered only crash frames would leave logs.json
    // carrying the same absolute paths.
    setStackAppRoot('/Users/jane/app');
    const formatted = formatStack(parseV8Stack('Error\n    at run (/Users/jane/app/src/a.js:2:1)'));
    expect(formatted).toContain('./src/a.js');
    expect(formatted).not.toContain('/Users/jane');
  });
});

describe('parseV8Stack — message text is not a frame', () => {
  it('ignores an unindented line that merely starts with "at " (a multi-line message), keeps indented frames', () => {
    const stack = 'NotSupportedError: need\nat least one source is required\n    at f (a.js:1:2)';
    expect(parseV8Stack(stack).map((f) => f.function)).toEqual(['f']);
    expect(parseV8Stack('NotSupportedError: need\nat least one source')).toEqual([]);
  });
});

describe('captureCallSiteStack — the call site, captured NOW, for a report delivered later', () => {
  it('drops the boundary and everything above it', () => {
    function boundary(): string | undefined {
      return captureCallSiteStack(boundary);
    }
    function applicationCode(): string | undefined {
      return boundary();
    }
    const stack = applicationCode() ?? '';
    expect(stack).toContain('applicationCode');
    expect(stack).not.toMatch(/at boundary/);
  });

  it('without captureStackTrace drops the helper frame and `sdkFrames` more, by position', () => {
    const original = (Error as { captureStackTrace?: unknown }).captureStackTrace;
    (Error as { captureStackTrace?: unknown }).captureStackTrace = undefined;
    try {
      function sdkEntry(): string | undefined {
        return captureCallSiteStack(sdkEntry, 1);
      }
      function applicationCode(): string | undefined {
        return sdkEntry();
      }
      const stack = applicationCode() ?? '';
      expect(stack.split('\n')[0]).toContain('applicationCode'); // helper and sdkEntry dropped, header too
      const own = captureCallSiteStack(() => undefined, 0) ?? '';
      expect(own).not.toContain('captureCallSiteStack');
    } finally {
      (Error as { captureStackTrace?: unknown }).captureStackTrace = original;
    }
  });

  it('is undefined when the engine gives no stack string', () => {
    const OriginalError = globalThis.Error;
    const original = (Error as { captureStackTrace?: unknown }).captureStackTrace;
    (Error as { captureStackTrace?: unknown }).captureStackTrace = (holder: {
      stack?: unknown;
    }) => {
      holder.stack = 5;
    };
    try {
      expect(captureCallSiteStack(() => undefined)).toBeUndefined();
    } finally {
      (Error as { captureStackTrace?: unknown }).captureStackTrace = original;
      expect(globalThis.Error).toBe(OriginalError);
    }
  });

  it('without captureStackTrace is undefined when the engine gives the Error no stack string', () => {
    const OriginalError = globalThis.Error;
    class StacklessError extends OriginalError {
      static captureStackTrace = undefined as never;
      constructor() {
        super();
        Object.defineProperty(this, 'stack', { value: undefined });
      }
    }
    globalThis.Error = StacklessError as unknown as ErrorConstructor;
    try {
      expect(captureCallSiteStack(() => undefined)).toBeUndefined();
    } finally {
      globalThis.Error = OriginalError;
    }
  });

  it('never throws', () => {
    const original = (Error as { captureStackTrace?: unknown }).captureStackTrace;
    (Error as { captureStackTrace?: unknown }).captureStackTrace = () => {
      throw new Error('hostile');
    };
    try {
      expect(captureCallSiteStack(() => undefined)).toBeUndefined();
    } finally {
      (Error as { captureStackTrace?: unknown }).captureStackTrace = original;
    }
  });
});

// Round 14: the report DESCRIPTION carried the raw stack, while the crash frames went through the frame scrubber: an access token in a
// script URL's query, the home directory in a Node path. The description goes through the SAME scrubber, line by line.
describe('scrubStackText — the description gets the frame scrubbing the crash frames get', () => {
  afterEach(() => setStackAppRoot(undefined));

  it('V8 (Chromium, Node): a frame URL loses its token, keeps its position; the message line is untouched', () => {
    const stack = [
      'Error: boom at https://api.example.com/?q=1',
      '    at load (https://cdn.example.com/app.js?access_token=SECRET:10:5)',
      '    at https://cdn.example.com/app.js?access_token=SECRET:11:6',
      '    at async https://cdn.example.com/chunk.js?token=SECRET:3:4',
    ].join('\n');
    const out = scrubStackText(stack);
    expect(out).not.toContain('SECRET');
    expect(out.split('\n')).toEqual([
      'Error: boom at https://api.example.com/?q=1',
      `    at load (${parseLocation('https://cdn.example.com/app.js?access_token=SECRET:10:5').file}:10:5)`,
      `    at ${parseLocation('https://cdn.example.com/app.js?access_token=SECRET:11:6').file}:11:6`,
      `    at async ${parseLocation('https://cdn.example.com/chunk.js?token=SECRET:3:4').file}:3:4`,
    ]);
  });

  it('SpiderMonkey and JavaScriptCore (Firefox, Safari): `fn@url` frames are scrubbed the same way', () => {
    const stack = [
      'load@https://cdn.example.com/app.js?access_token=SECRET:10:5',
      '@https://user:pw@cdn.example.com/app.js:1:2',
      'global code@https://cdn.example.com/app.js?token=SECRET:3:4',
    ].join('\n');
    const out = scrubStackText(stack);
    expect(out).not.toContain('SECRET');
    expect(out).not.toContain('user:pw');
    expect(out.split('\n')[0]).toBe(
      `load@${parseLocation('https://cdn.example.com/app.js?access_token=SECRET:10:5').file}:10:5`,
    );
    expect(out.split('\n')[2]?.startsWith('global code@')).toBe(true);
  });

  it('Node: an application path is relative to the app root; a dependency path starts at node_modules', () => {
    setStackAppRoot('/Users/jane/work/acme-secret');
    const stack = [
      'Error: boom',
      '    at handler (/Users/jane/work/acme-secret/src/routes/pay.js:12:7)',
      '    at /Users/jane/work/acme-secret/node_modules/express/lib/router.js:5:1',
      '    at file:///Users/jane/work/acme-secret/src/esm.mjs:2:3',
      '    at node:internal/process/task_queues:95:5',
      '    at async /Users/jane/work/acme-secret/src/jobs/run.js:4:9',
      '    at /Users/jane/work/acme-secret/lib (old)/util.js:7:8',
    ].join('\n');
    expect(scrubStackText(stack).split('\n')).toEqual([
      'Error: boom',
      '    at handler (./src/routes/pay.js:12:7)',
      '    at node_modules/express/lib/router.js:5:1',
      '    at ./src/esm.mjs:2:3',
      '    at node:internal/process/task_queues:95:5',
      '    at async ./src/jobs/run.js:4:9', // the `async ` marker is kept OUT of the location
      '    at ./lib (old)/util.js:7:8', // a ` (` inside a path is not a `fn (location)` frame
    ]);
  });

  it('is idempotent, and leaves text that has no frame alone', () => {
    setStackAppRoot('/app');
    const stack =
      'Error: x\n    at f (/app/a.js:1:2)\n    at g (https://h/x.js?token=S:1:2)\nCaused by: Error: y\n  plain text @ noon';
    const once = scrubStackText(stack);
    expect(scrubStackText(once)).toBe(once);
    expect(scrubStackText('no frames here, just a message')).toBe('no frames here, just a message');
    expect(once.split('\n')[3]).toBe('Caused by: Error: y');
    expect(once.split('\n')[4]).toBe('  plain text @ noon');
  });

  // Round 15 (found by a real vm run): Node DECORATES the stack of an error thrown in code it compiled from a file it names (vm with a
  // `filename`, a module's SyntaxError) with a header, `<file>:<line>`, the source line and a caret, above the message. The header is a
  // location like a frame's, scrubbed the same way; only as the FIRST line, where Node writes it.
  it("Node's decorated header (`<file>:<line>`, the source line, a caret) names the file as a frame would", () => {
    setStackAppRoot('/Users/jane/work/acme-secret');
    const decorated = (header: string): string =>
      [
        header,
        'throw new Error("vm")',
        '^',
        '',
        'Error: vm',
        '    at /Users/jane/work/acme-secret/s.js:1:7',
      ].join('\n');
    expect(
      scrubStackText(decorated('/Users/jane/work/acme-secret/src/s.js:1')).split('\n'),
    ).toEqual(['./src/s.js:1', 'throw new Error("vm")', '^', '', 'Error: vm', '    at ./s.js:1:7']);
    expect(
      scrubStackText(decorated('file:///Users/jane/work/acme-secret/m.mjs:12')).split('\n')[0],
    ).toBe('./m.mjs:12');
    expect(
      scrubStackText(decorated('/Users/jane/work/acme-secret/node_modules/dep/i.js:3')).split(
        '\n',
      )[0],
    ).toBe('node_modules/dep/i.js:3');
    setStackAppRoot('C:\\Users\\jane\\app');
    expect(scrubStackText(decorated('C:\\Users\\jane\\app\\s.js:4')).split('\n')[0]).toBe(
      './s.js:4',
    );
    setStackAppRoot('/Users/jane/work/acme-secret');
    // only the first line: the same text further down is the application's message, left alone
    expect(scrubStackText('Error: x\n/Users/jane/work/acme-secret/src/s.js:1').split('\n')[1]).toBe(
      '/Users/jane/work/acme-secret/src/s.js:1',
    );
    // a first line that is not a local location stays as it is
    expect(scrubStackText('Error: at /Users/jane/work/acme-secret/src/s.js:1')).toBe(
      'Error: at /Users/jane/work/acme-secret/src/s.js:1',
    );
    expect(scrubStackText('/Users/jane/work/acme-secret/src/s.js')).toBe(
      '/Users/jane/work/acme-secret/src/s.js',
    );
  });

  it('a frame with no position keeps its file alone', () => {
    expect(scrubStackText('    at f (https://h/x.js?token=SECRET)')).not.toContain('SECRET');
    expect(scrubStackText('    at <anonymous>')).toBe('    at <anonymous>');
  });

  // Round 15: a `debugId=` suffix (formatStack's) left the line not ending in `)`, so the whole site went through the URL sanitizer, whose
  // redaction of a sensitive LAST query parameter swallowed `:12:34)`. The suffix is set aside, the location scrubbed, both put back.
  describe('a debugId suffix: the location is scrubbed alone, the position and the suffix kept', () => {
    const clean = (url: string): string => parseLocation(`${url}:1:1`).file as string;
    it.each([
      [
        'fn (url)',
        '    at fn (https://x.example/a.js?token=SECRET:12:34) debugId=dbg-1',
        `    at fn (${clean('https://x.example/a.js?token=SECRET')}:12:34) debugId=dbg-1`,
      ],
      [
        'bare url',
        '    at https://x.example/a.js?token=SECRET:12:34 debugId=dbg-1',
        `    at ${clean('https://x.example/a.js?token=SECRET')}:12:34 debugId=dbg-1`,
      ],
      [
        'async fn (url)',
        '    at async fn (https://x.example/a.js?token=SECRET:1:2) debugId=d',
        `    at async fn (${clean('https://x.example/a.js?token=SECRET')}:1:2) debugId=d`,
      ],
      [
        'eval at fn (url), <anonymous>',
        '    at eval (eval at f (https://x.example/a.js?token=SECRET:1:2), <anonymous>:3:4) debugId=d',
        `    at eval (eval at f (${clean('https://x.example/a.js?token=SECRET')}:1:2), <anonymous>:3:4) debugId=d`,
      ],
      [
        'no suffix (unchanged)',
        '    at fn (https://x.example/a.js?token=SECRET:12:34)',
        `    at fn (${clean('https://x.example/a.js?token=SECRET')}:12:34)`,
      ],
      [
        'Firefox fn@url:l:c',
        'fn@https://x.example/a.js?token=SECRET:5:6',
        `fn@${clean('https://x.example/a.js?token=SECRET')}:5:6`,
      ],
      [
        'Safari global code@url:l:c',
        'global code@https://x.example/a.js?token=SECRET:5:6',
        `global code@${clean('https://x.example/a.js?token=SECRET')}:5:6`,
      ],
    ])('%s', (_form, line, scrubbed) => {
      expect(scrubStackText(line)).toBe(scrubbed);
      expect(scrubStackText(line)).not.toContain('SECRET');
      expect(scrubStackText(scrubbed)).toBe(scrubbed);
    });

    it('a message line that only LOOKS like it ends in a suffix is not a frame: left alone', () => {
      expect(scrubStackText('Error: bad debugId=abc')).toBe('Error: bad debugId=abc');
    });
  });

  // Round 15: Node's eval/new Function frames name the EVAL ORIGIN, `eval at fn (<origin>:l:c), <anonymous>:l:c`, and the origin kept the
  // absolute path (crash frame trace, data.source, description), so the signature changed with the install directory.
  describe('an eval origin is a frame location of its own: relative to the app root, a dependency from node_modules', () => {
    it.each([
      [
        'ESM eval',
        '    at evalFn (eval at evaled (file:///Users/jane/app/src/app.mjs:14:30), <anonymous>:1:28)',
        '    at evalFn (eval at evaled (./src/app.mjs:14:30), <anonymous>:1:28)',
      ],
      [
        'CommonJS eval',
        '    at eval (eval at run (/Users/jane/app/src/a.js:3:9), <anonymous>:1:1)',
        '    at eval (eval at run (./src/a.js:3:9), <anonymous>:1:1)',
      ],
      [
        'new Function',
        '    at eval (eval at <anonymous> (/Users/jane/app/src/f.js:2:3), <anonymous>:3:4)',
        '    at eval (eval at <anonymous> (./src/f.js:2:3), <anonymous>:3:4)',
      ],
      [
        'nested eval',
        '    at eval (eval at eval (eval at outer (/Users/jane/app/x.js:1:2), <anonymous>:3:4), <anonymous>:5:6)',
        '    at eval (eval at eval (eval at outer (./x.js:1:2), <anonymous>:3:4), <anonymous>:5:6)',
      ],
      [
        'a dependency',
        '    at eval (eval at f (/Users/jane/app/node_modules/dep/i.js:1:2), <anonymous>:1:1)',
        '    at eval (eval at f (node_modules/dep/i.js:1:2), <anonymous>:1:1)',
      ],
      [
        'a path with a space',
        '    at eval (eval at f (/Users/jane/app/My Lib/i.js:1:2), <anonymous>:1:1)',
        '    at eval (eval at f (./My Lib/i.js:1:2), <anonymous>:1:1)',
      ],
      [
        'a directory with parentheses',
        '    at eval (eval at f (/Users/jane/app/lib (old)/i.js:1:2), <anonymous>:1:1)',
        '    at eval (eval at f (./lib (old)/i.js:1:2), <anonymous>:1:1)',
      ],
      [
        'a dependency below a directory with parentheses (the whole origin is read, not its part before the first `)`)',
        '    at eval (eval at f (/opt/(x)/node_modules/dep/i.js:1:2), <anonymous>:1:1)',
        '    at eval (eval at f (node_modules/dep/i.js:1:2), <anonymous>:1:1)',
      ],
      [
        'a directory with parentheses, nested',
        '    at eval (eval at eval (eval at g (/Users/jane/app/(group)/x.js:1:2), <anonymous>:3:4), <anonymous>:5:6)',
        '    at eval (eval at eval (eval at g (./(group)/x.js:1:2), <anonymous>:3:4), <anonymous>:5:6)',
      ],
      [
        'a directory with an UNBALANCED opening parenthesis (delimited by the wrapper end, not a balanced reading)',
        '    at eval (eval at f (/Users/jane/app/lib (old/i.js:1:2), <anonymous>:1:1)',
        '    at eval (eval at f (./lib (old/i.js:1:2), <anonymous>:1:1)',
      ],
      [
        'a dependency below a directory with an unbalanced opening parenthesis',
        '    at eval (eval at f (/opt/a(b/node_modules/dep/i.js:1:2), <anonymous>:1:1)',
        '    at eval (eval at f (node_modules/dep/i.js:1:2), <anonymous>:1:1)',
      ],
      [
        'an unbalanced opening parenthesis, nested',
        '    at eval (eval at eval (eval at g (/Users/jane/app/(x/y.js:1:2), <anonymous>:3:4), <anonymous>:5:6)',
        '    at eval (eval at eval (eval at g (./(x/y.js:1:2), <anonymous>:3:4), <anonymous>:5:6)',
      ],
      [
        'an unbalanced opening parenthesis and a `)` followed by a space in the path',
        '    at eval (eval at f (/Users/jane/app/a(b) c/i.js:1:2), <anonymous>:1:1)',
        '    at eval (eval at f (./a(b) c/i.js:1:2), <anonymous>:1:1)',
      ],
      [
        'an unbalanced opening parenthesis in a file:// origin',
        '    at evalFn (eval at evaled (file:///Users/jane/app/s(rc/app.mjs:14:30), <anonymous>:1:28)',
        '    at evalFn (eval at evaled (./s(rc/app.mjs:14:30), <anonymous>:1:28)',
      ],
      [
        'Chromium eval of a URL (sanitized, unchanged)',
        '    at eval (eval at f (https://x.example/a.js?token=SECRET:1:2), <anonymous>:3:4)',
        `    at eval (eval at f (${parseLocation('https://x.example/a.js?token=SECRET:1:2').file}:1:2), <anonymous>:3:4)`,
      ],
    ])('%s', (_form, line, scrubbed) => {
      setStackAppRoot('/Users/jane/app');
      expect(scrubStackText(line)).toBe(scrubbed);
      expect(scrubStackText(scrubbed)).toBe(scrubbed);
      expect(scrubStackText(line)).not.toContain('jane/app/');
    });

    it('Windows: an origin under a Windows app root is relative too', () => {
      setStackAppRoot('C:\\Users\\jane\\app');
      const line = '    at eval (eval at f (C:\\Users\\jane\\app\\i.js:1:2), <anonymous>:1:1)';
      expect(scrubStackText(line)).toBe('    at eval (eval at f (./i.js:1:2), <anonymous>:1:1)');
      expect(scrubStackText('    at eval (eval at f (D:/w/app/i.js:1:2), <anonymous>:1:1)')).toBe(
        '    at eval (eval at f (D:/w/app/i.js:1:2), <anonymous>:1:1)', // not under the root: as it is
      );
    });

    it('Windows UNC: an origin under a UNC app root is relative too (round 16)', () => {
      setStackAppRoot('\\\\srv\\share\\jane\\app');
      const line = '    at eval (eval at f (\\\\srv\\share\\jane\\app\\i.js:1:2), <anonymous>:1:1)';
      expect(scrubStackText(line)).toBe('    at eval (eval at f (./i.js:1:2), <anonymous>:1:1)');
      const outside = '    at eval (eval at f (\\\\other\\s\\i.js:1:2), <anonymous>:1:1)';
      expect(scrubStackText(outside)).toBe(outside); // not under the root: as it is
    });

    it('an unbalanced origin outside the app root is kept as it is (Windows and UNC too), and a frame after it is still scrubbed', () => {
      setStackAppRoot('/Users/jane/app');
      for (const origin of [
        'D:\\w\\a(b\\i.js:1:2',
        '\\\\other\\s(x\\i.js:1:2',
        '/opt/a(b/i.js:1:2',
      ]) {
        const line = `    at eval (eval at f (${origin}), <anonymous>:1:1)`;
        expect(scrubStackText(line)).toBe(line);
      }
      expect(
        scrubStackText(
          '    at eval (eval at f (/Users/jane/app/a(b/i.js:1:2), <anonymous>:1:1)\n    at run (/Users/jane/app/src/run.js:2:3)',
        ),
      ).toBe(
        '    at eval (eval at f (./a(b/i.js:1:2), <anonymous>:1:1)\n    at run (./src/run.js:2:3)',
      );
    });

    it('a hostile long eval line is clipped before the scrub passes run: no pass sees more than the clip', () => {
      setStackAppRoot('/Users/jane/app');
      const seen: number[] = [];
      const replace = String.prototype.replace;
      const spy = vi.spyOn(String.prototype, 'replace').mockImplementation(function (
        this: string,
        ...args: Parameters<typeof replace>
      ) {
        seen.push(this.length);
        return replace.apply(this, args);
      } as typeof replace);
      try {
        // A 160 KB line: every `(/` is a candidate origin, and a `), ` near the end of the first 4096 characters closes them all, so the
        // whole clipped head reaches the passes (the assertion below pins the clip size itself, not just a shorter head).
        const body = `eval at f (${'(/a) '.repeat(40_000)}`;
        const location = `${body.slice(0, 4090)}), ${body.slice(4093)}`;
        parseLocation(location);
      } finally {
        spy.mockRestore();
      }
      // Unclipped, the passes rescan up to 4096 characters from every `(` of the line (~300 ms); a count of work, not a clock.
      expect(seen.length).toBeGreaterThan(0);
      expect(MathMax(...seen)).toBe(4096);
    });

    it('a clipped line keeps what the clip leaves intact: no origin, and a last origin that ended before the cut', () => {
      setStackAppRoot('/Users/jane/app');
      const none = `eval at ${'q'.repeat(5000)}`;
      expect(parseLocation(none).file).toBe(`${none.slice(0, 4096)}…`);
      const closed = `eval at f (/Users/jane/app/a.js:1:2), <anonymous> ${'q'.repeat(5000)}`;
      const out = parseLocation(closed).file ?? '';
      expect(out.startsWith('eval at f (./a.js:1:2), <anonymous> qqq')).toBe(true);
      expect(out.endsWith('…')).toBe(true);
    });

    // The clip can cut an origin open INSIDE the path of another cut-open origin (`(/home/jane/app/a (/b…`): the OUTER one is what must go.
    it.each([
      ['/home/jane/app', 'eval at f (/home/jane/app/a (/b'],
      ['/home/jane/app', 'eval at f (/home/jane/app/x(/y'],
      ['/home/jane/app', 'eval at f (/home/jane/app/k (C:/z'],
      ['/home/jane/app', 'eval at f (file:///home/jane/app/a (/b'],
      ['C:\\Users\\jane\\app', 'eval at f (C:\\Users\\jane\\app\\a (D:\\q'],
      ['\\\\srv\\jane\\app', 'eval at f (\\\\srv\\jane\\a (\\\\x'],
    ])('nested open origins under the clip (%s): the outer origin is dropped, never shipped raw (%s)', (root, line) => {
      setStackAppRoot(root);
      const out = parseLocation(`${line}${'x'.repeat(5000)}`).file ?? '';
      expect(out).not.toContain('jane');
      expect(out).not.toContain(root);
      expect(out).toBe('eval at f …');
    });

    it('a closed origin before the open one is still made relative, and only the open one is dropped', () => {
      setStackAppRoot('/home/jane/app');
      const out =
        parseLocation(
          `eval at a (eval at f (/home/jane/app/i.js:1:2), <anonymous>), <anonymous> (/home/jane/app/k (/b${'x'.repeat(5000)}`,
        ).file ?? '';
      expect(out).not.toContain('jane');
      expect(out.startsWith('eval at a (eval at f (./i.js:1:2), <anonymous>), <anonymous> ')).toBe(
        true,
      );
      expect(out.endsWith('…')).toBe(true);
    });

    it('the open-origin walk over a hostile clipped head is linear: its work does not grow with the number of origin starts', () => {
      setStackAppRoot('/Users/jane/app');
      const unit = `(/${')'.repeat(30)}x`; // every start is a candidate; no `), ` closes any of them until the very end
      let hostile = 'eval at f ';
      while (hostile.length < 4090) hostile += unit;
      hostile = `${hostile.slice(0, 4093)}), ${'q'.repeat(500)}`;
      const benign = `eval at f ${'q'.repeat(4093)}), ${'q'.repeat(500)}`; // the same length, no origin start
      // Counted calls, not a clock: a walk that slices the rest of the head and runs a regex test PER START (~130 starts here, so ~260
      // calls over the benign line) is quadratic; the single pass does the same few calls whatever the number of starts.
      const calls = (input: string): number => {
        let count = 0;
        const slice = String.prototype.slice;
        const test = RegExp.prototype.test;
        const sliceSpy = vi.spyOn(String.prototype, 'slice').mockImplementation(function (
          this: string,
          ...args: Parameters<typeof slice>
        ) {
          count += 1;
          return slice.apply(this, args);
        } as typeof slice);
        const testSpy = vi.spyOn(RegExp.prototype, 'test').mockImplementation(function (
          this: RegExp,
          ...args: Parameters<typeof test>
        ) {
          count += 1;
          return test.apply(this, args);
        } as typeof test);
        try {
          parseLocation(input);
        } finally {
          sliceSpy.mockRestore();
          testSpy.mockRestore();
        }
        return count;
      };
      expect(calls(hostile) - calls(benign)).toBeLessThanOrEqual(4);
    });

    it('an origin longer than the clip is cut at it, marked, and never shipped unscrubbed', () => {
      setStackAppRoot('/Users/jane/app');
      const out =
        parseLocation(
          `eval at f (/Users/jane/app/${'a'.repeat(5000)}/SECRET.js:1:2), <anonymous>:1:1`,
        ).file ?? '';
      expect(out).not.toContain('SECRET');
      expect(out).not.toContain('jane');
      expect(out.endsWith('…')).toBe(true);
    });

    // The cut is not a real end of the wrapper: a `)` right before it must not make a cut-open origin look closed (a partial absolute
    // path, user name included, would ship).
    it.each([
      ['a parenthesised directory of the app root', ' (v2)', '/Users/jane/PAD (v2)'],
      ['an unmatched `)` in a directory of the app root', 'a)', '/Users/jane/PADa)'],
    ])('a clip landing right after a `)` in %s drops the cut-open origin', (_form, tail, root) => {
      const head = 'eval at f (/Users/jane/';
      const pad = 'p'.repeat(4096 - head.length - tail.length);
      setStackAppRoot(root.replace('PAD', pad));
      const input = `${head}${pad}${tail}/i.js:1:2), <anonymous> ${'q'.repeat(200)}`;
      expect(input[4095]).toBe(')'); // the cut lands right after the `)`
      const out = parseLocation(input).file ?? '';
      expect(out).not.toContain('jane');
      expect(out).not.toContain('/Users');
      expect(out).toBe('eval at f …');
    });

    it('the parsed frame and the crash trace are the same from two install directories', () => {
      const stackIn = (root: string): string =>
        `Error: x\n    at evalFn (eval at evaled (file://${root}/src/app.mjs:14:30), <anonymous>:1:28)\n    at run (${root}/src/run.js:2:3)`;
      setStackAppRoot('/srv/a/app');
      const a = parseV8Stack(stackIn('/srv/a/app'));
      setStackAppRoot('/home/ci/build-77/app');
      const b = parseV8Stack(stackIn('/home/ci/build-77/app'));
      expect(a).toEqual(b);
      expect(a[0]).toEqual({
        function: 'evalFn',
        file: 'eval at evaled (./src/app.mjs:14:30), <anonymous>',
        line: 1,
        column: 28,
      });
    });
  });
});

describe('scrubFramePath: the password of a file: / webpack: url (#759)', () => {
  it.each([
    ['file://u:pw7@h/a/b.js', 'u:%3Credacted%3E@h/a/b.js'],
    ['file://u:p)w7@h/a?token=s3cr3t', 'u:%3Credacted%3E@h/a?token=%3Credacted%3E'],
    ['file://u:p@w7@h/a', 'u:%3Credacted%3E@h/a'],
    ['file://:pw7@h/a', ':%3Credacted%3E@h/a'],
    ['file://u@x:pw7@h/a', 'u@x:%3Credacted%3E@h/a'],
    ['file://a:b:pw7@h/x', 'a:%3Credacted%3E@h/x'],
    ['webpack://u:pw7@h/./src/x.js', 'u:%3Credacted%3E@h/./src/x.js'],
  ])('redacts the password of %s', (url, expected) => {
    expect(scrubFramePath(url)).toBe(expected);
  });

  it.each([
    'file:///a:b@c/x.js',
    'file://h/a:b@c',
    'file://h:80/a@b',
    'webpack://@scope/app/./src/x.js',
    'webpack://ns@1.0.0/./src/x.js',
    'file://host/share/x.js',
    'file://u:p?q=a@b',
    'file://u:p w@h/a',
    'file://u w:pw@h/a',
    'HTTPS://file://u:pw@',
  ])('leaves %s alone (the `@` is not the end of a userinfo with a password)', (url) => {
    expect(scrubFramePath(url)).not.toContain('redacted');
  });
});

describe('scrubFramePath (shared with profile.json frame urls)', () => {
  it('applies the crash-frame rules to one location', () => {
    setStackAppRoot('/Users/alice/app');
    try {
      expect(scrubFramePath('file:///Users/alice/app/src/main.mjs')).toBe('./src/main.mjs');
      expect(scrubFramePath('/Users/alice/app/node_modules/x/y.js')).toBe('node_modules/x/y.js');
      expect(scrubFramePath('/opt/other/z.js')).toBe('/opt/other/z.js');
      expect(scrubFramePath('node:internal/timers')).toBe('node:internal/timers');
      expect(scrubFramePath('')).toBe('');
      expect(scrubFramePath('https://u:pw@cdn.example/app.js?v=2')).not.toContain('pw');
      expect(scrubFramePath('https://u:pw@cdn.example/app.js?v=2')).toBe(
        parseLocation('https://u:pw@cdn.example/app.js?v=2').file,
      );
    } finally {
      setStackAppRoot(undefined);
    }
  });
});

describe('Windows ES module frames (#657)', () => {
  const withRoot = (root: string, run: () => void) => {
    setStackAppRoot(root);
    try {
      run();
    } finally {
      setStackAppRoot(undefined);
    }
  };
  const esm = (url: string) => parseV8Stack(`Error\n    at f (${url}:3:4)`)[0] as StackFrame;

  it('ships a file under the app root relative, not as /C:/Users/<name>/…', () => {
    withRoot('C:\\Users\\alice\\app', () => {
      const frame = esm('file:///C:/Users/alice/app/src/a.mjs');
      expect(frame.file).toBe('./src/a.mjs');
      expect(frame.line).toBe(3);
      expect(frame.column).toBe(4);
    });
  });

  it('matches a forward-slash root, a lower-case drive letter and a trailing separator', () => {
    for (const root of ['C:/Users/alice/app', 'C:\\Users\\alice\\app\\', 'c:\\Users\\alice\\app']) {
      withRoot(root, () => {
        expect(esm('file:///C:/Users/alice/app/src/a.mjs').file).toBe('./src/a.mjs');
        expect(esm('file:///c:/Users/alice/app/src/a.mjs').file).toBe('./src/a.mjs');
      });
    }
  });

  it('compares the whole root case-insensitively (a typed-lowercase cwd against the canonical url) and keeps the frame spelling', () => {
    withRoot('c:\\users\\alice\\app', () => {
      expect(esm('file:///C:/Users/alice/app/Src/A.mjs').file).toBe('./Src/A.mjs');
    });
    withRoot('C:\\Users\\Alice\\App', () => {
      expect(esm('file:///c:/users/alice/app/src/a.mjs').file).toBe('./src/a.mjs');
      // a sibling that differs by more than case is still another directory
      expect(esm('file:///C:/users/alice/apps/a.mjs').file).toBe('/C:/users/alice/apps/a.mjs');
    });
  });

  it('folds ASCII case only, and only for a drive-letter file', () => {
    withRoot('C:\\İx\\app', () => {
      expect(esm('file:///C:/i%CC%87x/app/a.mjs').file).toBe('/C:/i%CC%87x/app/a.mjs');
    });
    withRoot('C:\\app\\K', () => {
      expect(esm('file:///C:/app/%E2%84%AA/a.mjs').file).toBe('/C:/app/%E2%84%AA/a.mjs');
      expect(esm('file:///C:/app/K/a.mjs').file).toBe('./a.mjs');
    });
    withRoot('/srv/app', () => {
      expect(esm('file:////SRV/App/a.mjs').file).toBe('//SRV/App/a.mjs');
    });
  });

  it('folds every ASCII letter of the root, A to Z', () => {
    withRoot('C:\\abcdefghijklmnopqrstuvwxyz\\app', () => {
      expect(esm('file:///C:/ABCDEFGHIJKLMNOPQRSTUVWXYZ/app/a.mjs').file).toBe('./a.mjs');
    });
  });

  it('leaves a space or a non-ASCII character in the remainder decoded', () => {
    withRoot('C:\\Users\\alice\\app', () => {
      expect(esm('file:///C:/Users/alice/app/my%20dir/a.mjs').file).toBe('./my dir/a.mjs');
      expect(esm('file:///C:/Users/alice/app/%C3%A9.mjs').file).toBe('./é.mjs');
    });
  });

  it('reads an encoded root (a space in a directory name) as the path it is', () => {
    withRoot('C:\\Users\\alice smith\\my app', () => {
      expect(esm('file:///C:/Users/alice%20smith/my%20app/src/a.mjs').file).toBe('./src/a.mjs');
    });
  });

  it('does not match a sibling directory that merely starts with the root', () => {
    withRoot('C:\\Users\\alice\\app', () => {
      expect(esm('file:///C:/Users/alice/apples/a.mjs').file).toBe('/C:/Users/alice/apples/a.mjs');
    });
  });

  it('keeps an encoded spelling, segment by segment, when the path holds ?, # or %', () => {
    withRoot('C:\\Users\\alice\\app', () => {
      expect(esm('file:///C:/Users/alice/app/src/C%23/a%3Fb.mjs').file).toBe(
        './src/C%23/a%3Fb.mjs',
      );
      expect(esm('file:///C:/Users/alice/app/src/a%2520b.mjs').file).toBe('./src/a%2520b.mjs');
      expect(esm('file:///C:/Users/alice/app/src/a%3Fb.mjs').file).toBe('./src/a%3Fb.mjs');
    });
  });

  it('keeps the sanitized query and fragment of the module url', () => {
    withRoot('C:\\Users\\alice\\app', () => {
      const file = esm('file:///C:/Users/alice/app/src/a.mjs?token=SECRET&v=2#frag').file as string;
      expect(file.startsWith('./src/a.mjs?')).toBe(true);
      expect(file).not.toContain('SECRET');
      expect(file.endsWith('#frag')).toBe(true);
    });
  });

  it('reads an encoded drive colon as the same file', () => {
    withRoot('C:\\Users\\alice\\app', () => {
      expect(esm('file:///C%3A/Users/alice/app/a.mjs').file).toBe('./a.mjs');
    });
  });

  it('keeps a fragment on its own (no query) and encodes a # in the name', () => {
    withRoot('C:\\Users\\alice\\app', () => {
      expect(esm('file:///C:/Users/alice/app/src/a.mjs#frag').file).toBe('./src/a.mjs#frag');
      expect(esm('file:///C:/Users/alice/app/src/a%23b.mjs').file).toBe('./src/a%23b.mjs');
    });
  });

  it('cuts a dependency at node_modules as before', () => {
    withRoot('C:\\Users\\alice\\app', () => {
      expect(esm('file:///C:/Users/alice/app/node_modules/x/y.mjs').file).toBe(
        'node_modules/x/y.mjs',
      );
    });
  });

  it("keeps today's output outside the app root, on another volume, or with no root (open question)", () => {
    withRoot('C:\\Users\\alice\\app', () => {
      expect(esm('file:///C:/Users/alice/other/a.mjs').file).toBe('/C:/Users/alice/other/a.mjs');
      expect(esm('file:///D:/app/a.mjs').file).toBe('/D:/app/a.mjs');
      expect(esm('file:///srv/app/a.mjs').file).toBe('/srv/app/a.mjs');
      // the same path on ANOTHER volume is another file
      expect(esm('file:///D:/Users/alice/app/src/a.mjs').file).toBe(
        '/D:/Users/alice/app/src/a.mjs',
      );
    });
    expect(esm('file:///C:/Users/alice/app/a.mjs').file).toBe('/C:/Users/alice/app/a.mjs');
  });

  it('leaves a malformed escape alone rather than throwing', () => {
    withRoot('C:\\Users\\alice\\app', () => {
      expect(esm('file:///C:/Users/alice/app/a%E0%A4%A.mjs').file).toBe(
        '/C:/Users/alice/app/a%E0%A4%A.mjs',
      );
    });
  });

  it('does not touch a POSIX root or a POSIX file url', () => {
    withRoot('/Users/alice/app', () => {
      expect(esm('file:///Users/alice/app/src/a.mjs').file).toBe('./src/a.mjs');
      expect(esm('file:///C:/Users/alice/app/a.mjs').file).toBe('/C:/Users/alice/app/a.mjs');
    });
  });

  it('leaves the CommonJS (decoded, backslash) frame as it was', () => {
    withRoot('C:\\Users\\alice\\app', () => {
      expect(parseV8Stack('Error\n    at f (C:\\Users\\alice\\app\\src\\a.js:3:4)')[0]?.file).toBe(
        './src\\a.js',
      );
    });
  });
});

describe('POSIX and UNC ES module frames (#660)', () => {
  const withRoot = (root: string, run: () => void) => {
    setStackAppRoot(root);
    try {
      run();
    } finally {
      setStackAppRoot(undefined);
    }
  };
  const esm = (url: string) => parseV8Stack(`Error\n    at f (${url}:3:4)`)[0] as StackFrame;

  it('reads a POSIX root with a space as the path it is', () => {
    withRoot('/Users/John Smith/app', () => {
      const frame = esm('file:///Users/John%20Smith/app/a.mjs');
      expect(frame.file).toBe('./a.mjs');
      expect(frame.line).toBe(3);
    });
  });

  it('reads a non-ASCII POSIX root', () => {
    withRoot('/Users/Jos\u00e9/app/', () => {
      expect(esm('file:///Users/Jos%C3%A9/app/src/a.mjs').file).toBe('./src/a.mjs');
    });
  });

  it('writes a decoded remainder, and keeps segments encoded when it holds ?, # or %', () => {
    withRoot('/Users/John Smith/app', () => {
      expect(esm('file:///Users/John%20Smith/app/my%20dir/a.mjs').file).toBe('./my dir/a.mjs');
      expect(esm('file:///Users/John%20Smith/app/C%23/a%3Fb.mjs').file).toBe('./C%23/a%3Fb.mjs');
      expect(esm('file:///Users/John%20Smith/app/a%2520b.mjs').file).toBe('./a%2520b.mjs');
    });
  });

  it('keeps a backslash in a segment encoded, so an ES module never shares a key with a CommonJS file (x\\y.js?q)', () => {
    withRoot('/srv/app', () => {
      expect(esm('file:///srv/app/x%5Cy.js').file).toBe('./x%5Cy.js');
      // the ES module `x\y.js` + query `?q` and the CommonJS file literally named `x\y.js?q` are two different files
      const module = esm('file:///srv/app/x%5Cy.js?q').file;
      const commonJs = parseV8Stack('Error\n    at f (/srv/app/x\\y.js?q:3:4)')[0]?.file;
      expect(module).toBe('./x%5Cy.js?q');
      expect(commonJs).not.toBe(module);
    });
  });

  it('never throws on a lone surrogate in a remainder that needs re-encoding', () => {
    withRoot('/srv/app', () => {
      expect(() => esm('file:///srv/app/a\uD800%23.mjs')).not.toThrow();
      expect(esm('file:///srv/app/a\uD800%23.mjs').file).toBe('./a\uD800%23.mjs');
    });
  });

  it('reads a backslash in a POSIX folder name as the one name it is, not as a separator', () => {
    withRoot('/srv/a\\b', () => {
      expect(esm('file:///srv/a%5Cb/x.mjs').file).toBe('./x.mjs');
      expect(esm('file:///srv/a/b/x.mjs').file).toBe('/srv/a/b/x.mjs');
    });
  });

  it('is case-sensitive on POSIX', () => {
    withRoot('/Users/John Smith/app', () => {
      expect(esm('file:///users/john%20smith/app/a.mjs').file).toBe(
        '/users/john%20smith/app/a.mjs',
      );
    });
  });

  it('does not match a sibling that shares a prefix, or a path outside the root', () => {
    withRoot('/Users/John Smith/app', () => {
      expect(esm('file:///Users/John%20Smith/apples/a.mjs').file).toBe(
        '/Users/John%20Smith/apples/a.mjs',
      );
      expect(esm('file:///Users/John%20Smith/other/a.mjs').file).toBe(
        '/Users/John%20Smith/other/a.mjs',
      );
    });
  });

  it('leaves a malformed escape alone rather than throwing', () => {
    withRoot('/Users/John Smith/app', () => {
      // nothing is decoded, and the encoded root cannot match by its literal prefix: the frame is left as it is
      expect(esm('file:///Users/John%20Smith/app/a%E0%A4%A.mjs').file).toBe(
        '/Users/John%20Smith/app/a%E0%A4%A.mjs',
      );
    });
    // a POSIX root still cuts by its literal prefix, as before #660 (no user name leaks); a path outside it is left as it is
    withRoot('/srv/app', () => {
      expect(esm('file:///srv/app/a%E0%A4%A.mjs').file).toBe('./a%E0%A4%A.mjs');
      expect(esm('file:///srv/other/a%E0%A4%A.mjs').file).toBe('/srv/other/a%E0%A4%A.mjs');
    });
    withRoot('C:\\Users\\alice\\app', () => {
      expect(esm('file:///C:/Users/alice/app/a%E0%A4%A.mjs').file).toBe(
        '/C:/Users/alice/app/a%E0%A4%A.mjs',
      );
    });
  });

  it('keeps the sanitized query and fragment', () => {
    withRoot('/Users/John Smith/app', () => {
      const file = esm('file:///Users/John%20Smith/app/a.mjs?token=SECRET&v=2#frag').file as string;
      expect(file).toBe('./a.mjs?token=%3Credacted%3E&v=2#frag');
    });
  });

  it('matches a UNC root against the host form, case-insensitively', () => {
    for (const root of ['\\\\server\\share\\app', '\\\\SERVER\\Share\\App\\']) {
      withRoot(root, () => {
        expect(esm('file://server/share/app/src/a.mjs').file).toBe('./src/a.mjs');
        expect(esm('file://server/share/app/my%20dir/a.mjs').file).toBe('./my dir/a.mjs');
      });
    }
  });

  it('matches a UNC root against the four-slash form', () => {
    withRoot('\\\\server\\share\\app', () => {
      expect(esm('file:////server/share/app/a.mjs').file).toBe('./a.mjs');
    });
  });

  it('does not match a UNC sibling, another share or a drive path', () => {
    withRoot('\\\\server\\share\\app', () => {
      expect(esm('file://server/share/apples/a.mjs').file).toBe('server/share/apples/a.mjs');
      expect(esm('file://server/other/app/a.mjs').file).toBe('server/other/app/a.mjs');
      expect(esm('file:///C:/server/share/app/a.mjs').file).toBe('/C:/server/share/app/a.mjs');
    });
  });
});

describe('scrubStackTextBounded / withoutPartialRedaction (#688)', () => {
  const R = 'data:%3Credacted%3E';

  it('scrubs a text within the bound exactly as scrubStackText does', () => {
    const text = [
      'Error: x',
      '    at f (data:text/javascript,SECRET',
      'b',
      'c:1:2)',
      '    at m (/a.js:1:2)',
    ].join('\n');
    expect(scrubStackTextBounded(text)).toBe(scrubStackText(text));
    expect(scrubStackTextBounded(text)).not.toContain('SECRET');
  });

  it('a text exactly at the bound is scrubbed whole, one past it is cut and fail-closed', () => {
    const frame = '    at f (data:text/javascript,SECRET:1:2)';
    const pad = (n: number) => 'p'.repeat(n);
    const atBound = `Error: x\n${frame}\n${pad(SCRUB_INPUT_LIMIT - frame.length - 'Error: x\n'.length - 1)}`;
    expect(atBound.length).toBe(SCRUB_INPUT_LIMIT);
    expect(scrubStackTextBounded(atBound)).toBe(scrubStackText(atBound));
    const past = `${atBound}\n    at tail (/late.js:1:2)`;
    const out = scrubStackTextBounded(past);
    // the first line that may open a data: span, and all after it, are gone: no frame of the past-the-bound text is trusted
    expect(out).toBe('Error: x');
  });

  it('past the bound, a message line naming data: is no span opener, frames before the first data: frame are kept', () => {
    const text = [
      'TypeError: bad data: field',
      '    at a (/app/a.js:1:2)',
      `    at f (data:text/javascript,SECRET\n${'x'.repeat(SCRUB_INPUT_LIMIT)}`,
    ].join('\n');
    expect(scrubStackTextBounded(text)).toBe(
      ['TypeError: bad data: field', '    at a (/app/a.js:1:2)'].join('\n'),
    );
  });

  it('past the bound, an fn@location data: frame (Firefox / WebKit) opens too, and a text with none is just cut', () => {
    const body = `${'y'.repeat(SCRUB_INPUT_LIMIT)}`;
    expect(scrubStackTextBounded(`Error: x\nf@data:text/javascript,SECRET\n${body}`)).toBe(
      'Error: x',
    );
    expect(scrubStackTextBounded(`Error: x\n${body}`)).toBe(
      `Error: x\n${'y'.repeat(SCRUB_INPUT_LIMIT - 9)}`,
    );
  });

  it.each([
    '\u2028',
    '\r',
    '\t',
    ' ',
  ])('past the bound, an opener with %j between the paren and data: is found like the scrubber finds it', (space) => {
    const text = `Error: x\n    at f (${space}data:text/javascript,SECRET\n${'y'.repeat(SCRUB_INPUT_LIMIT)}`;
    expect(scrubStackTextBounded(text)).toBe('Error: x');
  });

  it('past the bound, a message line holding an e-mail address and a data: is no opener (it is not emptied)', () => {
    const text = `Error: write to admin@example.com failed: data: invalid\n    at a (/app/a.js:1:2)\n${'y'.repeat(SCRUB_INPUT_LIMIT)}`;
    expect(
      scrubStackTextBounded(text).startsWith(
        'Error: write to admin@example.com failed: data: invalid\n    at a (/app/a.js:1:2)\n',
      ),
    ).toBe(true);
  });

  it("a smaller bound is honoured: the same rule at the caller's limit", () => {
    const text = [
      'Error: x',
      '    at a (/a.js:1:2)',
      '    at f (data:text/javascript,S',
      'y'.repeat(100),
    ].join('\n');
    expect(scrubStackTextBounded(text, 64)).toBe('Error: x\n    at a (/a.js:1:2)');
    expect(scrubStackTextBounded(text, text.length)).toBe(scrubStackText(text));
  });

  it("a caller's limit cuts the text read: nothing past it is kept", () => {
    expect(scrubStackTextBounded(`Error: x\nline 2\n${'a'.repeat(100)}`, 20)).toBe(
      'Error: x\nline 2\naaaa',
    );
  });

  it('past the bound, the line the cut splits is dropped: a URL cut inside its user:password would not parse as one', () => {
    const text = `Error: x\n    at a (/app/a.js:1:2)\n    at g (https://user:SECRETPASSWORD@h.test/x.js:1:2)`;
    const cut = text.indexOf('SECRETPASSWORD') + 6;
    const out = scrubStackTextBounded(text, cut);
    expect(out).toBe('Error: x\n    at a (/app/a.js:1:2)');
    expect(out).not.toContain('SECRET');
    // the same line, whole, is scrubbed (its password redacted)
    expect(scrubStackTextBounded(text, text.length)).not.toContain('SECRETPASSWORD');
  });

  it.each([
    ['an upper-case DATA: opener', 'Error: x\n    at f (DATA:text/javascript,SECRET'],
    [
      'an anonymous fn@data: opener (the separator at index 0)',
      'Error: x\n@data:text/javascript,SECRET',
    ],
  ])('past the bound, %s is found', (_name, head) => {
    expect(scrubStackTextBounded(`${head}\n${'y'.repeat(SCRUB_INPUT_LIMIT)}`)).toBe('Error: x');
  });

  it.each([
    ['a', 'data:', 'a'],
    ['a', 'data:%3C', 'a'],
    ['a', 'data:%3Credacted%3', 'a'],
    ['a', `${R}`, `a${R}`],
    ['a', 'data:%3Cx', 'a' + 'data:%3Cx'],
    ['a', 'data', 'adata'],
    ['', 'data:%3Credacted%3Edata:%3Cre', `${R}`],
    ['x', '', 'x'],
  ])('withoutPartialRedaction(%s + %s)', (lead, tail, expected) => {
    expect(withoutPartialRedaction(lead + tail)).toBe(expected);
  });

  describe('a first line the cut splits that starts like a header path', () => {
    afterEach(() => setStackAppRoot(undefined));

    it.each([
      ['inside the path', '/Users/alice/proj/app.js:12', 20, './ap'],
      ['after the colon', '/Users/alice/proj/app.js:12', 25, './app.js:'],
    ])('%s: scrubbed as a path, the app root gone', (_name, text, limit, expected) => {
      setStackAppRoot('/Users/alice/proj');
      expect(scrubStackTextBounded(`${text}\nmore`, limit)).toBe(expected);
    });

    it('a message that merely starts with a slash keeps its text', () => {
      const text = `/v1/orders returned 500: ${'x'.repeat(100)}`;
      expect(scrubStackTextBounded(text, 40)).toBe(text.slice(0, 40));
    });

    it('a later line starting with a slash is a message line: kept', () => {
      const text = 'Error: x\n    at a (/app/a.js:1:2)\n/v1/orders failed qqqqqqqqqq';
      expect(scrubStackTextBounded(text, 55)).toBe(text.slice(0, 55));
    });
  });

  it('past the bound, the cut never leaves half a surrogate pair', () => {
    const text = `Error: x\n${'a'.repeat(20)}😀${'b'.repeat(20)}`;
    expect(scrubStackTextBounded(text, 9 + 21)).toBe(`Error: x\n${'a'.repeat(20)}`);
  });

  it('past the bound, a split fn@location line without a URL is kept as the scrubber writes it, one with a URL is dropped', () => {
    const message = `Request failed for admin@example.com: ${'x'.repeat(100)}`;
    expect(
      scrubStackTextBounded(message, 60).startsWith('Request failed for admin@example.com:'),
    ).toBe(true);
    expect(scrubStackTextBounded(`Error: x\nf@https://user:${'p'.repeat(100)}`, 40)).toBe(
      'Error: x',
    );
  });

  it('past the bound, a split V8 frame line without a URL is dropped too', () => {
    const text = 'Error: x\n    at a (/app/a.js:1:2)\n    at g (/app/b.js:3:4)';
    expect(scrubStackTextBounded(text, text.length - 6)).toBe('Error: x\n    at a (/app/a.js:1:2)');
  });

  it('past the bound, a slash-led message with a path inside keeps its words (only its first word is read as a path)', () => {
    const text = `/srv/app/node_modules/x/y.js failed to load ${'z'.repeat(100)}`;
    expect(scrubStackTextBounded(text, 60)).toBe(
      `node_modules/x/y.js failed to load ${'z'.repeat(16)}`,
    );
  });

  it('past the bound, a path later in a slash-led message does not cut the message down to it', () => {
    const text = `/v1/orders failed in /srv/app/node_modules/x.js ${'z'.repeat(100)}`;
    expect(scrubStackTextBounded(text, 70)).toBe(text.slice(0, 70));
  });

  it('past the bound, a header path WITH a space is scrubbed only up to its first word (documented residual: it reads as a message)', () => {
    setStackAppRoot('/home/u');
    try {
      const text = `/home/u/my project/app.js:12${'x'.repeat(100)}`;
      expect(scrubStackTextBounded(text, 40)).toBe(`./my project/app.js:12${'x'.repeat(12)}`);
    } finally {
      setStackAppRoot(undefined);
    }
  });

  it.each([
    ['POSIX', 'f@/Users/alice/proj/src/x.js:1:2', 'f@/Users/ali'],
    ['Windows', 'f@C:\\Users\\alice\\proj\\x.js:1:2', 'f@C:\\Users\\al'],
    ['file:', 'f@file:///Users/alice/x.js:1:2', 'f@file:///Users/al'],
  ])('past the bound, a split fn@<local path> line (%s) is dropped: cut inside its root it would ship raw', (_n, line, kept) => {
    setStackAppRoot('/Users/alice/proj');
    try {
      const text = `Error: boom\n    at a (/app/a.js:1:2)\n${line}`;
      const out = scrubStackTextBounded(text, text.indexOf(line) + kept.length);
      expect(out).toBe('Error: boom\n    at a (/app/a.js:1:2)');
    } finally {
      setStackAppRoot(undefined);
    }
  });
});

describe('redactFileUrlPassword (#755)', () => {
  it.each([
    ['file://u:pw7@h/a', 'file://u:%3Credacted%3E@h/a'],
    ['webpack://u:p)w7@h/a?x=1', 'webpack://u:%3Credacted%3E@h/a?x=1'],
    ['file://u:p@w7@h/a', 'file://u:%3Credacted%3E@h/a'],
  ])('redacts the password and keeps the scheme and the name: %s', (text, expected) => {
    expect(redactFileUrlPassword(text)).toBe(expected);
  });

  it.each([
    'file:///a:b@c/x',
    'webpack://ns@1.0.0/src/a.js',
    'webpack://@scope/app/a.js',
    'https://u:pw7@h/a',
    'x file://u:pw7@h/a',
    'file://u:p?q=a@b',
  ])('leaves a text that holds no such password as it was: %s', (text) => {
    expect(redactFileUrlPassword(text)).toBe(text);
  });
});
