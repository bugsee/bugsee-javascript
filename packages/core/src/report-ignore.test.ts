import { describe, expect, it } from 'vitest';
import { cpuNowMs } from './cpu-clock.test-helper';
import type { CrashJson } from './crash';
import {
  createReportIgnorer,
  type IgnoreErrorRule,
  MAX_MATCH_LENGTH,
  normalizeIgnoreErrors,
} from './report-ignore';
import { createReportingRequest, type ReportingRequest } from './reporting';

type Kind = 'error' | 'crash' | 'bug';

const request = (
  init: { summary?: string; reason?: string; name?: string; type?: Kind } = {},
): ReportingRequest => {
  const crash: CrashJson | undefined =
    init.reason === undefined && init.name === undefined
      ? undefined
      : {
          exception_type: 'error',
          ndkCrash: false,
          handled: false,
          exception: {
            name: init.name ?? 'Error',
            ...(init.reason !== undefined ? { reason: init.reason } : {}),
            frames: [],
          },
        };
  const type = init.type ?? 'error';
  return createReportingRequest({
    source: { type: type === 'bug' ? 'code_upload' : type },
    ...(init.summary !== undefined ? { summary: init.summary } : {}),
    ...(crash !== undefined ? { crash } : {}),
  });
};

describe('normalizeIgnoreErrors', () => {
  it('accepts strings and RegExps, returning a serialisable rule list', () => {
    expect(normalizeIgnoreErrors(['Script error.', /^Net.*$/i])).toEqual([
      'Script error.',
      { source: '^Net.*$', flags: 'i' },
    ]);
  });

  it('accepts an empty list', () => {
    expect(normalizeIgnoreErrors([])).toEqual([]);
  });

  it.each([
    ['not an array', 'Script error.'],
    ['null', null],
    ['an object', {}],
    ['an empty string (it would match everything)', ['']],
    ['a number entry', [1]],
    ['a null entry', [null]],
    ['a plain object entry', [{ source: 'x' }]],
    ['one bad entry among good ones', ['ok', 5]],
  ])('rejects %s', (_label, value) => {
    expect(normalizeIgnoreErrors(value)).toBeUndefined();
  });
});

describe('createReportIgnorer', () => {
  const ignorerFor = (rules: IgnoreErrorRule[]) => createReportIgnorer(rules);

  it('ignores nothing with no rules', () => {
    expect(ignorerFor([])(request({ summary: 'Script error.' }))).toBe(false);
  });

  it('matches a string as a substring of the summary', () => {
    const ignore = ignorerFor(['Script error']);
    expect(ignore(request({ summary: 'Script error.' }))).toBe(true);
    expect(ignore(request({ summary: 'TypeError: x is undefined' }))).toBe(false);
  });

  it('matches the exception reason and the "Name: reason" form', () => {
    expect(
      ignorerFor(['widget blew up'])(request({ summary: 'other', reason: 'widget blew up' })),
    ).toBe(true);
    expect(ignorerFor(['TypeError: bad'])(request({ name: 'TypeError', reason: 'bad' }))).toBe(
      true,
    );
  });

  it('does not match an exception with no reason against a stray "undefined"', () => {
    expect(ignorerFor(['undefined'])(request({ name: 'Error' }))).toBe(false);
  });

  it('an anchored RegExp is an exact match; an unanchored one is a search', () => {
    const exact = ignorerFor([{ source: '^Script error\\.$', flags: '' }]);
    expect(exact(request({ summary: 'Script error.' }))).toBe(true);
    expect(exact(request({ summary: 'My Script error. here' }))).toBe(false);
    const loose = ignorerFor([{ source: 'script error', flags: 'i' }]);
    expect(loose(request({ summary: 'My Script error. here' }))).toBe(true);
  });

  it('is stateless across calls even for a global or sticky RegExp', () => {
    for (const flags of ['g', 'y']) {
      const ignore = ignorerFor([{ source: 'boom', flags }]);
      for (let i = 0; i < 3; i += 1) {
        expect(ignore(request({ summary: 'boom' }))).toBe(true);
      }
    }
  });

  it('applies only to crash and error reports, never to a user-initiated bug report', () => {
    const ignore = ignorerFor(['boom']);
    expect(ignore(request({ summary: 'boom', type: 'error' }))).toBe(true);
    expect(ignore(request({ summary: 'boom', type: 'crash' }))).toBe(true);
    expect(ignore(request({ summary: 'boom', type: 'bug' }))).toBe(false);
  });

  it('skips a rule that cannot compile (bad pattern or flags) and keeps the rest', () => {
    const ignore = ignorerFor([{ source: '(', flags: '' }, { source: 'x', flags: 'zz' }, 'boom']);
    expect(ignore(request({ summary: 'boom' }))).toBe(true);
    expect(ignore(request({ summary: 'fine' }))).toBe(false);
  });

  it('a report with no summary and no crash is never ignored', () => {
    expect(ignorerFor(['x'])(request())).toBe(false);
  });

  it('ORs the rules: any one matching drops the report', () => {
    const ignore = ignorerFor(['aaa', { source: '^nope$', flags: '' }, 'boom']);
    expect(ignore(request({ summary: 'boom' }))).toBe(true);
    expect(ignore(request({ summary: 'none' }))).toBe(false);
  });

  it('a string is a case-sensitive SUBSTRING (not a prefix, not case-folded)', () => {
    const ignore = ignorerFor(['Script error']);
    expect(ignore(request({ summary: 'Uncaught Script error.' }))).toBe(true);
    expect(ignore(request({ summary: 'script error' }))).toBe(false);
  });

  it('matches a RegExp against the bare reason, and against Name: reason', () => {
    const bare = ignorerFor([{ source: '^widget blew up$', flags: '' }]);
    expect(bare(request({ summary: 'other', reason: 'widget blew up' }))).toBe(true);
    const named = ignorerFor([{ source: '^TypeError: bad$', flags: '' }]);
    expect(named(request({ summary: 'other', name: 'TypeError', reason: 'bad' }))).toBe(true);
    expect(named(request({ summary: 'other', name: 'RangeError', reason: 'bad' }))).toBe(false);
  });

  // `null` is how JSON (and a forwarded renderer request) says "absent": a `crash: null` or `summary: null` threw inside the matcher, the
  // ignorer failed open, and a report the application asked to drop was SENT. Only strings are ever matched.
  describe('null and non-string fields are absent, never a throw', () => {
    const shaped = (summary: unknown, crash: unknown): ReportingRequest => {
      const r = createReportingRequest({ source: { type: 'error' } });
      (r.report as unknown as { summary: unknown }).summary = summary;
      (r.report as unknown as { crash: unknown }).crash = crash;
      return r;
    };
    const exception = (name: unknown, reason: unknown) => ({
      exception_type: 'error',
      ndkCrash: false,
      handled: false,
      exception: { name, reason, frames: [] },
    });

    it.each([
      ['a null crash', 'boom', null],
      ['a crash that is a string', 'boom', 'crash'],
      ['a null exception', 'boom', { exception_type: 'error', exception: null }],
      ['an exception that is a string', 'boom', { exception_type: 'error', exception: 'x' }],
    ])('%s: the summary still matches', (_what, summary, crash) => {
      expect(ignorerFor(['boom'])(shaped(summary, crash))).toBe(true);
      expect(ignorerFor(['other'])(shaped(summary, crash))).toBe(false);
    });

    it.each([
      ['a null summary', null],
      ['a numeric summary', 42],
      ['an object summary', { includes: () => true }],
    ])('%s: the reason still matches, the summary never does', (_what, summary) => {
      expect(ignorerFor(['boom'])(shaped(summary, exception('Error', 'boom')))).toBe(true);
      expect(ignorerFor(['4'])(shaped(summary, exception('Error', 'x')))).toBe(false);
      expect(ignorerFor([{ source: '.', flags: '' }])(shaped(summary, exception('Error', 7)))).toBe(
        false,
      );
    });

    it('a non-string reason is never matched, nor is `Name: reason` built from it', () => {
      for (const reason of [null, 7, { toString: () => 'boom' }]) {
        expect(ignorerFor(['boom'])(shaped(undefined, exception('Error', reason)))).toBe(false);
        expect(ignorerFor(['Error:'])(shaped(undefined, exception('Error', reason)))).toBe(false);
      }
    });

    it('a non-string name: the reason matches alone, `Name: reason` is not built', () => {
      for (const name of [null, undefined, 7]) {
        expect(ignorerFor(['boom'])(shaped(undefined, exception(name, 'boom')))).toBe(true);
        expect(
          ignorerFor([`${String(name)}: boom`])(shaped(undefined, exception(name, 'boom'))),
        ).toBe(false);
      }
    });
  });

  it('a native crash (no exception) is matched on its summary and never throws', () => {
    const native = (summary: string): ReportingRequest => {
      const r = createReportingRequest({ source: { type: 'crash' }, summary });
      r.report.crash = { exception_type: 'native', ndkCrash: true, minidumpFile: 'x.dmp' };
      return r;
    };
    expect(ignorerFor(['segv'])(native('segv in addon'))).toBe(true);
    expect(ignorerFor(['segv'])(native('other'))).toBe(false);
  });

  it('rejects an object whose source/flags are not strings', () => {
    expect(normalizeIgnoreErrors([{ [Symbol.toStringTag]: 'RegExp' }])).toBeUndefined();
    const bad = { [Symbol.toStringTag]: 'RegExp', source: 'x', flags: 1 };
    expect(normalizeIgnoreErrors([bad])).toBeUndefined();
    expect(normalizeIgnoreErrors([{ source: 'x', flags: undefined }])).toBeUndefined();
  });

  it('accepts the serialised { source, flags } form (a RegExp after JSON in an adapter config)', () => {
    const viaJson = JSON.parse(JSON.stringify({ r: { source: '^a$', flags: 'i' } })).r;
    expect(normalizeIgnoreErrors(['x', viaJson])).toEqual(['x', { source: '^a$', flags: 'i' }]);
    expect(JSON.stringify(/a/)).toBe('{}'); // why the form exists
  });

  it('rejects a { source, flags } rule that cannot compile, so the whole option is reported invalid', () => {
    expect(normalizeIgnoreErrors([{ source: '[a-', flags: '' }])).toBeUndefined();
    expect(normalizeIgnoreErrors(['ok', { source: 'a', flags: 'x' }])).toBeUndefined();
  });

  it('rejects an empty pattern, which would match every report', () => {
    expect(normalizeIgnoreErrors([/(?:)/])).toBeUndefined();
    expect(normalizeIgnoreErrors([{ source: '', flags: '' }])).toBeUndefined();
    expect(normalizeIgnoreErrors([/a?/])).toEqual([{ source: 'a?', flags: '' }]);
  });

  it('a hostile option value is merely invalid, it never throws', () => {
    const spoof = {
      [Symbol.toStringTag]: 'RegExp',
      get source(): string {
        throw new Error('hostile');
      },
    };
    expect(normalizeIgnoreErrors([spoof])).toBeUndefined();
    const proxy = new Proxy([], {
      get() {
        throw new Error('hostile');
      },
    });
    expect(normalizeIgnoreErrors(proxy)).toBeUndefined();
  });

  it('accepts a RegExp from another realm and keeps its flags', () => {
    // What a RegExp from another realm (an iframe, `vm`) looks like to this realm: not an instance, same brand.
    const foreign = {
      [Symbol.toStringTag]: 'RegExp',
      source: 'x',
      flags: 'i',
    } as unknown as RegExp;
    expect(foreign instanceof RegExp).toBe(false);
    expect(normalizeIgnoreErrors([foreign])).toEqual([{ source: 'x', flags: 'i' }]);
  });

  it('keeps u/s/m flags and gives g/y rules a stateless match', () => {
    expect(ignorerFor([{ source: '\\p{Lu}+', flags: 'u' }])(request({ summary: 'ÄÖ' }))).toBe(true);
    expect(ignorerFor([{ source: 'a.b', flags: 's' }])(request({ summary: 'a\nb' }))).toBe(true);
    expect(ignorerFor([{ source: '^b$', flags: 'm' }])(request({ summary: 'a\nb' }))).toBe(true);
    const both = ignorerFor([{ source: 'boom', flags: 'gy' }]);
    for (let i = 0; i < 3; i += 1) {
      expect(both(request({ summary: 'boom' }))).toBe(true);
    }
  });

  it('a non-ASCII string rule matches', () => {
    expect(ignorerFor(['Ошибка'])(request({ summary: 'Ошибка сети' }))).toBe(true);
  });

  it('skips malformed rules that came from a custom container without throwing', () => {
    const ignore = ignorerFor([5, null, { source: 1 }, 'boom'] as never);
    expect(ignore(request({ summary: 'boom' }))).toBe(true);
    expect(ignore(request({ summary: 'fine' }))).toBe(false);
  });

  it('never hands a message longer than MAX_MATCH_LENGTH to a RegExp (sent, not truncated); strings still match', () => {
    const huge = `${'a'.repeat(MAX_MATCH_LENGTH)}TAIL`;
    expect(ignorerFor(['TAIL'])(request({ summary: huge }))).toBe(true); // linear: sees the full text
    expect(ignorerFor([{ source: 'TAIL$', flags: '' }])(request({ summary: huge }))).toBe(false);
    expect(
      ignorerFor([{ source: '^a+$', flags: '' }])(
        request({ summary: 'a'.repeat(MAX_MATCH_LENGTH) }),
      ),
    ).toBe(true);
    // No false drop from truncation: a negative lookahead must not "match" a message whose tail it never saw.
    const lookahead = ignorerFor([{ source: '^(?!.*PaymentError)', flags: '' }]);
    expect(lookahead(request({ summary: `${'a'.repeat(MAX_MATCH_LENGTH)}PaymentError` }))).toBe(
      false,
    );
    // A catastrophic pattern on a huge message costs nothing.
    const start = cpuNowMs();
    ignorerFor([{ source: '(a+)+b', flags: '' }])(request({ summary: 'a'.repeat(5_000_000) }));
    expect(cpuNowMs() - start).toBeLessThan(2000);
  });

  it('a sticky rule keeps its meaning (matches at the start only), not widened to a search', () => {
    const ignore = ignorerFor([{ source: 'Timeout', flags: 'y' }]);
    expect(ignore(request({ summary: 'Timeout exceeded' }))).toBe(true);
    expect(ignore(request({ summary: 'Payment failed: Timeout exceeded' }))).toBe(false);
  });

  it('checks the same text once when summary and reason are equal (dedupe)', () => {
    let calls = 0;
    const counted = { source: 'x', flags: '' };
    const spy = createReportIgnorer([counted]);
    const original = RegExp.prototype.test;
    RegExp.prototype.test = function patched(this: RegExp, text: string) {
      calls += 1;
      return original.call(this, text);
    };
    try {
      spy(request({ summary: 'same', reason: 'same', name: 'Error' }));
    } finally {
      RegExp.prototype.test = original;
    }
    expect(calls).toBe(2); // 'same' and 'Error: same'
  });

  it('does not look into the cause chain', () => {
    const r = request({ summary: 'outer', name: 'Error', reason: 'outer' });
    if (r.report.crash !== undefined && 'exception' in r.report.crash) {
      r.report.crash.exception.cause = { name: 'Error', reason: 'inner-only', frames: [] };
    }
    expect(ignorerFor(['inner-only'])(r)).toBe(false);
  });
});
