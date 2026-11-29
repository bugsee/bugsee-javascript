import { describe, expect, it } from 'vitest';
import type { CrashJson } from './crash';
import { createReportIgnorer, type IgnoreErrorRule, normalizeIgnoreErrors } from './report-ignore';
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
});
