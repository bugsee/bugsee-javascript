import { describe, expect, it, vi } from 'vitest';
import {
  type Baseline,
  baselineUrl,
  describeValue,
  evaluateSizeCheck,
  fetchBaseline,
  formatBytes,
  formatSizeCheckMessage,
  resolveSizeCheck,
  type SizeCheckThresholds,
} from './size-check';

describe('resolveSizeCheck', () => {
  it('is off by default, with no gate', () => {
    expect(resolveSizeCheck(undefined, {})).toEqual({ enabled: false });
  });

  it('reads every setting from its BUGSEE_SIZE_CHECK_* variable', () => {
    expect(
      resolveSizeCheck(undefined, {
        BUGSEE_SIZE_CHECK_ENABLED: 'true',
        BUGSEE_SIZE_CHECK_WARNING_PCT: '5',
        BUGSEE_SIZE_CHECK_FAIL_PCT: '10.5',
        BUGSEE_SIZE_CHECK_WARNING_BYTES: '1000',
        BUGSEE_SIZE_CHECK_FAIL_BYTES: '2000',
      }),
    ).toEqual({
      enabled: true,
      warningPercent: 5,
      failPercent: 10.5,
      warningBytes: 1000,
      failBytes: 2000,
    });
  });

  it('lets an option win over its variable, setting by setting', () => {
    expect(
      resolveSizeCheck(
        { enabled: false, failPercent: 7 },
        {
          BUGSEE_SIZE_CHECK_ENABLED: 'true',
          BUGSEE_SIZE_CHECK_FAIL_PCT: '10',
          BUGSEE_SIZE_CHECK_WARNING_PCT: '3',
        },
      ),
    ).toEqual({ enabled: false, failPercent: 7, warningPercent: 3 });
  });

  it.each(['true', 'TRUE', '1', 'yes', 'on', ' On '])('reads %j as enabled', (value) => {
    expect(resolveSizeCheck(undefined, { BUGSEE_SIZE_CHECK_ENABLED: value }).enabled).toBe(true);
  });

  it.each(['false', '0', '', 'no', 'off', 'maybe'])('reads %j as disabled', (value) => {
    expect(resolveSizeCheck(undefined, { BUGSEE_SIZE_CHECK_ENABLED: value }).enabled).toBe(false);
  });

  it('treats zero, negative and non-finite values as a disabled gate', () => {
    const bad = resolveSizeCheck(
      { warningPercent: 0, failPercent: Number.NaN, warningBytes: -5, failBytes: Infinity },
      {},
    );
    expect(bad).toMatchObject({ enabled: false });
    expect(bad).not.toHaveProperty('failBytes');
    expect(bad).not.toHaveProperty('warningPercent');
    expect(
      resolveSizeCheck(undefined, {
        BUGSEE_SIZE_CHECK_WARNING_PCT: 'abc',
        BUGSEE_SIZE_CHECK_FAIL_PCT: '',
        BUGSEE_SIZE_CHECK_WARNING_BYTES: '-1',
        BUGSEE_SIZE_CHECK_FAIL_BYTES: '  ',
      }),
    ).toMatchObject({ enabled: false });
  });

  it('names every malformed setting, and not a disabled (0, negative) or blank one', () => {
    const resolved = resolveSizeCheck(
      { failBytes: Infinity, warningBytes: {} as unknown as number },
      {
        BUGSEE_SIZE_CHECK_FAIL_PCT: '10..0',
        BUGSEE_SIZE_CHECK_WARNING_PCT: '0',
        BUGSEE_SIZE_CHECK_ENABLED: 'true',
      },
    );
    expect(resolved.invalid).toEqual([
      'ignoring BUGSEE_SIZE_CHECK_FAIL_PCT=10..0: not a finite number; that size-check threshold is disabled',
      'ignoring sizeCheck.warningBytes=[object Object]: not a finite number; that size-check threshold is disabled',
      'ignoring sizeCheck.failBytes=Infinity: not a finite number; that size-check threshold is disabled',
    ]);
    const fine = resolveSizeCheck(
      { warningPercent: -1 },
      { BUGSEE_SIZE_CHECK_FAIL_PCT: ' ', BUGSEE_SIZE_CHECK_FAIL_BYTES: '0' },
    );
    expect(fine).not.toHaveProperty('invalid');
  });

  it('reads a string `enabled` like the variable', () => {
    for (const [value, enabled] of [
      ['true', true],
      ['1', true],
      ['false', false],
      ['  ', true], // blank is unset: the variable (true here) decides
    ] as const) {
      expect(
        resolveSizeCheck(
          { enabled: value as unknown as boolean },
          { BUGSEE_SIZE_CHECK_ENABLED: 'true' },
        ).enabled,
      ).toBe(enabled);
    }
  });

  it('treats a blank string option as unset, falling back to the variable', () => {
    expect(
      resolveSizeCheck(
        { failPercent: '  ' as unknown as number },
        { BUGSEE_SIZE_CHECK_FAIL_PCT: '4' },
      ),
    ).toEqual({ enabled: false, failPercent: 4 });
  });

  it('names the variable, not the blank option, when the variable is the malformed one', () => {
    expect(
      resolveSizeCheck(
        { failPercent: ' ' as unknown as number },
        { BUGSEE_SIZE_CHECK_FAIL_PCT: 'abc' },
      ).invalid,
    ).toEqual([expect.stringContaining('ignoring BUGSEE_SIZE_CHECK_FAIL_PCT=abc')]);
  });

  it('an option that is present but disabled does not fall back to the variable', () => {
    // `failPercent: 0` is the user saying "no gate", whatever CI exports.
    expect(resolveSizeCheck({ failPercent: 0 }, { BUGSEE_SIZE_CHECK_FAIL_PCT: '10' })).toEqual({
      enabled: false,
    });
  });

  it('accepts a numeric string option (a value read straight from process.env) and ignores a non-number', () => {
    expect(
      resolveSizeCheck(
        { failPercent: '10' as unknown as number },
        { BUGSEE_SIZE_CHECK_FAIL_PCT: '4' },
      ),
    ).toEqual({ enabled: false, failPercent: 10 });
    expect(
      resolveSizeCheck(
        { failPercent: {} as unknown as number },
        { BUGSEE_SIZE_CHECK_FAIL_PCT: '4' },
      ),
    ).toMatchObject({
      enabled: false,
      invalid: [expect.stringContaining('sizeCheck.failPercent')],
    });
  });
});

const T = (t: Partial<SizeCheckThresholds>): SizeCheckThresholds => t;

describe('evaluateSizeCheck', () => {
  it('passes when no gate is crossed', () => {
    expect(evaluateSizeCheck(1050, 1000, T({ warningPercent: 10, failPercent: 20 }))).toEqual({
      outcome: 'pass',
      deltaBytes: 50,
      deltaPercent: 5,
    });
  });

  it('warns at or above a warning percent, naming the gate', () => {
    expect(evaluateSizeCheck(1100, 1000, T({ warningPercent: 10 }))).toEqual({
      outcome: 'warn',
      deltaBytes: 100,
      deltaPercent: 10,
      triggeredBy: 'warning threshold 10%',
      triggerPercent: 10,
    });
  });

  it('warns at or above a warning byte count', () => {
    expect(evaluateSizeCheck(3048, 1000, T({ warningBytes: 2048 }))).toMatchObject({
      outcome: 'warn',
      triggeredBy: 'warning threshold 2.0 KB',
    });
  });

  it('fails at or above a fail percent, and fail wins over warn', () => {
    expect(evaluateSizeCheck(1200, 1000, T({ warningPercent: 5, failPercent: 20 }))).toMatchObject({
      outcome: 'fail',
      triggeredBy: 'fail threshold 20%',
    });
  });

  it('is inclusive at exactly a percent threshold despite float rounding', () => {
    // 2900 / 10000 * 100 === 28.999999999999996
    expect(evaluateSizeCheck(12900, 10000, T({ failPercent: 29 })).outcome).toBe('fail');
    expect(evaluateSizeCheck(12899, 10000, T({ failPercent: 29 })).outcome).toBe('pass');
    expect(evaluateSizeCheck(12900, 10000, T({ warningPercent: 29 })).outcome).toBe('warn');
    expect(evaluateSizeCheck(12899, 10000, T({ warningPercent: 29 })).outcome).toBe('pass');
  });

  it('is exact for a fractional percent threshold (0.27% of 1,640,000)', () => {
    // The f64 product 0.27 * 1640000 is 442800.00000000006, which would miss a 4428-byte delta.
    const t = T({ failPercent: 0.27 });
    expect(evaluateSizeCheck(1_644_428, 1_640_000, t).outcome).toBe('fail');
    expect(evaluateSizeCheck(1_644_427, 1_640_000, t).outcome).toBe('pass');
    expect(evaluateSizeCheck(1_644_429, 1_640_000, t).outcome).toBe('fail');
    expect(evaluateSizeCheck(1_644_428, 1_640_000, T({ warningPercent: 0.27 })).outcome).toBe(
      'warn',
    );
  });

  it('keeps the threshold exact where scaling to millionths would not (2.01%, 1.0000006%)', () => {
    const base = 1_000_000_000;
    // 2.01 * 1e6 is 2009999.9999999998 in f64.
    expect(evaluateSizeCheck(base + 20_100_000, base, T({ failPercent: 2.01 })).outcome).toBe(
      'fail',
    );
    expect(evaluateSizeCheck(base + 20_099_999, base, T({ failPercent: 2.01 })).outcome).toBe(
      'pass',
    );
    // 1.0000006% of 1e9 is 10,000,006 bytes exactly.
    const t = T({ failPercent: 1.0000006 });
    expect(evaluateSizeCheck(base + 10_000_006, base, t).outcome).toBe('fail');
    expect(evaluateSizeCheck(base + 10_000_005, base, t).outcome).toBe('pass');
  });

  it('reads exponent notation: 1e-7 and 1.5e-10 are tiny, 1e21 is huge', () => {
    // String(1e-7) is "1e-7": 0.0000001% of 1e9 is 0.001 byte, so one byte of growth reaches it.
    expect(evaluateSizeCheck(1_000_000_001, 1_000_000_000, T({ failPercent: 1e-7 })).outcome).toBe(
      'fail',
    );
    // 1.5e-10 has 11 fractional digits; 0.00000000015% of 1e12 is 1.5 bytes: 2 reach it, 1 does not.
    const t = T({ failPercent: 1.5e-10 });
    expect(evaluateSizeCheck(1_000_000_000_002, 1_000_000_000_000, t).outcome).toBe('fail');
    expect(evaluateSizeCheck(1_000_000_000_001, 1_000_000_000_000, t).outcome).toBe('pass');
    // 1e21 percent of 10 bytes never fires, however much it grew.
    expect(evaluateSizeCheck(Number.MAX_SAFE_INTEGER, 10, T({ failPercent: 1e21 })).outcome).toBe(
      'pass',
    );
    expect(evaluateSizeCheck(2e20, 10, T({ failPercent: 1e21 })).outcome).toBe('fail');
  });

  it('digits beyond twelve fractional places are truncated, without throwing (1e-300)', () => {
    // 1e-300 truncates to 0.000000000000%: any growth reaches it.
    expect(evaluateSizeCheck(11, 10, T({ failPercent: 1e-300 })).outcome).toBe('fail');
    // 0.1234567890123456% keeps 0.123456789012%: 1e12 * 0.123456789012% = 1234567890.12 bytes.
    const t = T({ failPercent: 0.1234567890123456 });
    expect(evaluateSizeCheck(1e12 + 1_234_567_891, 1e12, t).outcome).toBe('fail');
    expect(evaluateSizeCheck(1e12 + 1_234_567_890, 1e12, t).outcome).toBe('pass');
  });

  it('a threshold that is not a positive number never fires (a direct caller can pass one)', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(
        evaluateSizeCheck(2000, 1000, T({ failPercent: bad, warningPercent: bad })).outcome,
      ).toBe('pass');
    }
  });

  it('honours exactly twelve fractional digits of the threshold', () => {
    // 1e-12 % of 9e15 needs 90 bytes of growth: one byte is not enough (a limit of 11 would truncate it to 0).
    expect(evaluateSizeCheck(9e15 + 1, 9e15, T({ failPercent: 1e-12 })).outcome).toBe('pass');
    // 1e-13 has a 13th fractional digit: truncated to 0%, any growth reaches it (a limit of 13 would not).
    expect(evaluateSizeCheck(9e15 + 1, 9e15, T({ failPercent: 1e-13 })).outcome).toBe('fail');
  });

  it('a threshold too large to matter never triggers and never throws', () => {
    expect(evaluateSizeCheck(Number.MAX_SAFE_INTEGER, 1, T({ failPercent: 1e300 })).outcome).toBe(
      'pass',
    );
    expect(
      evaluateSizeCheck(Number.MAX_SAFE_INTEGER, 1, T({ failPercent: Number.MAX_VALUE })).outcome,
    ).toBe('pass');
  });

  it('never throws on fractional sizes', () => {
    const t = T({ failPercent: 0.27, warningPercent: 0.1 });
    expect(() => evaluateSizeCheck(1_644_428, 1_640_000.5, t)).not.toThrow();
    expect(evaluateSizeCheck(1_644_428.5, 1_640_000, t).outcome).toBe('fail');
    expect(evaluateSizeCheck(1_640_001.5, 1_640_000.5, T({ failPercent: 50 })).outcome).toBe(
      'pass',
    );
  });

  it('treats a non-finite size as no measurement: pass, never a throw', () => {
    const t = T({ failPercent: 0.27, warningPercent: 1, failBytes: 1 });
    for (const [local, base] of [
      [Number.NaN, 1000],
      [Number.POSITIVE_INFINITY, 1000],
      [Number.NEGATIVE_INFINITY, 1000],
      [1000, Number.NaN],
      [1000, Number.POSITIVE_INFINITY],
    ] as const) {
      expect(evaluateSizeCheck(local, base, t)).toEqual({
        outcome: 'pass',
        deltaBytes: 0,
        deltaPercent: 0,
      });
    }
  });

  it('truncates fractional sizes once, so no gate fires on less than a byte of growth', () => {
    expect(evaluateSizeCheck(5, 0.5, T({ failPercent: 1e300 })).outcome).toBe('pass');
    expect(evaluateSizeCheck(1000.9, 1000.5, T({ failPercent: 1e-7 })).outcome).toBe('pass');
    expect(evaluateSizeCheck(1001.1, 1000.9, T({ failPercent: 1e-7 })).outcome).toBe('fail');
  });

  it('a half-percent gate is inclusive at the byte', () => {
    const t = T({ failPercent: 0.5 });
    expect(evaluateSizeCheck(10050, 10000, t).outcome).toBe('fail');
    expect(evaluateSizeCheck(10049, 10000, t).outcome).toBe('pass');
  });

  it('fails at or above a fail byte count', () => {
    expect(evaluateSizeCheck(1500, 1000, T({ failBytes: 500 }))).toMatchObject({
      outcome: 'fail',
      triggeredBy: 'fail threshold 500 B',
    });
  });

  it('checks percent before bytes inside one severity', () => {
    expect(evaluateSizeCheck(2000, 1000, T({ failPercent: 50, failBytes: 1 }))).toMatchObject({
      triggeredBy: 'fail threshold 50%',
    });
    expect(evaluateSizeCheck(2000, 1000, T({ warningPercent: 50, warningBytes: 1 }))).toMatchObject(
      {
        triggeredBy: 'warning threshold 50%',
      },
    );
  });

  it('a fail byte gate still fails when only the percent gate is set below it', () => {
    expect(
      evaluateSizeCheck(1030, 1000, T({ failPercent: 50, failBytes: 30, warningBytes: 1 })),
    ).toMatchObject({ outcome: 'fail', triggeredBy: 'fail threshold 30 B' });
  });

  it('never triggers on a shrunk or unchanged artifact', () => {
    const all = T({ warningPercent: 0.001, failPercent: 0.001, warningBytes: 1, failBytes: 1 });
    expect(evaluateSizeCheck(900, 1000, all)).toEqual({
      outcome: 'pass',
      deltaBytes: -100,
      deltaPercent: -10,
    });
    expect(evaluateSizeCheck(1000, 1000, all).outcome).toBe('pass');
  });

  it('treats a zero, negative or non-finite threshold as that gate being off', () => {
    for (const off of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(evaluateSizeCheck(101, 100, T({ failPercent: off }))).toMatchObject({
        outcome: 'pass',
      });
      expect(evaluateSizeCheck(101, 100, T({ failBytes: off }))).toMatchObject({ outcome: 'pass' });
      expect(evaluateSizeCheck(101, 100, T({ warningPercent: off }))).toMatchObject({
        outcome: 'pass',
      });
      expect(evaluateSizeCheck(101, 100, T({ warningBytes: off }))).toMatchObject({
        outcome: 'pass',
      });
    }
    // A positive threshold beside a disabled one still fires, inclusive at equality.
    expect(evaluateSizeCheck(101, 100, T({ failPercent: 0, failBytes: 1 }))).toMatchObject({
      outcome: 'fail',
    });
  });

  it('passes a zero baseline rather than dividing by it', () => {
    expect(evaluateSizeCheck(5000, 0, T({ failBytes: 1 }))).toEqual({
      outcome: 'pass',
      deltaBytes: 0,
      deltaPercent: 0,
    });
  });

  it('names the configured threshold with its full precision, not rounded', () => {
    const result = evaluateSizeCheck(1_000_700, 1_000_000, T({ failPercent: 0.07 }));
    expect(result.triggeredBy).toBe('fail threshold 0.07%');
    expect(evaluateSizeCheck(1_000_700, 1_000_000, T({ warningPercent: 0.07 })).triggeredBy).toBe(
      'warning threshold 0.07%',
    );
  });

  it('describeValue never throws, even for a value that cannot be printed', () => {
    expect(describeValue('x')).toBe('x');
    expect(describeValue({ toString: null })).toBe('[unprintable object]');
    expect(
      resolveSizeCheck({ failPercent: { toString: null } as never }, {}).invalid?.[0],
    ).toContain('[unprintable object]');
  });

  it('renders a fractional percent with one decimal', () => {
    expect(evaluateSizeCheck(1100, 1000, T({ failPercent: 2.5 })).triggeredBy).toBe(
      'fail threshold 2.5%',
    );
  });
});

describe('formatBytes', () => {
  it.each([
    [0, '0 B'],
    [1023, '1023 B'],
    [1024, '1.0 KB'],
    [1536, '1.5 KB'],
    [1_000_000, '976.6 KB'],
    [1048576, '1.0 MB'],
    [1_000_000_000, '953.7 MB'],
    [1073741824, '1.00 GB'],
    [-2048, '-2.0 KB'],
    [-5, '-5 B'],
  ])('%d -> %s', (n, text) => {
    expect(formatBytes(n)).toBe(text);
  });
});

describe('formatSizeCheckMessage', () => {
  const baseline: Baseline = { artifactSize: 1000, version: '1.4.2', build: '318' };

  it('shows the delta with at least the threshold precision, never reading below it', () => {
    const say = (local: number, base: number, t: Partial<SizeCheckThresholds>): string =>
      formatSizeCheckMessage(local, { artifactSize: base }, evaluateSizeCheck(local, base, T(t)));
    expect(say(1_001_400, 1_000_000, { failPercent: 0.14 })).toContain('(+0.14%, ');
    expect(say(1_001_245, 1_000_000, { failPercent: 0.1245 })).toContain('(+0.1245%, ');
    expect(say(1_012_501, 1_000_000, { failPercent: 1.25 })).toContain('(+1.25%, ');
    expect(say(1_013_000, 1_000_000, { warningPercent: 1.25 })).toContain('(+1.3%, ');
    expect(say(1_001_000, 1_000_000, { failPercent: 1e-7 })).toContain('(+0.1%, ');
    expect(say(1_000_001, 1_000_000, { failPercent: 1e-7 })).toContain('(+0.0001%, ');
    // Past the 12 digits the gate compares, the message names the value that fired.
    expect(say(101_000, 100_000, { failPercent: 1.0000000000001 })).toContain(
      '(+1%, +1000 B) vs previous build — exceeds fail threshold 1%',
    );
    expect(say(1_000_001, 1_000_000, { failPercent: 0.0001000000000049 })).toContain(
      '(+0.0001%, +1 B) vs previous build — exceeds fail threshold 0.0001%',
    );
    expect(say(8, 7, { failPercent: 14.2857142857142 })).toContain(
      '(+14.285714285714%, +1 B) vs previous build — exceeds fail threshold 14.285714285714%',
    );
    // No percent gate fired: two decimals below 0.1%, never exponent notation.
    expect(say(200_000_001, 200_000_000, { warningPercent: 5 })).toContain('(+0.00%, +1 B)');
    expect(say(1_000_699, 1_000_000, { warningPercent: 5 })).toContain('(+0.07%, +699 B)');
    // Exponent notation is cut to the same 12 digits: 3 bytes of 2e9 is 1.5e-7%, so 1.500009e-7 fires as 1.5e-7.
    expect(say(2_000_000_003, 2_000_000_000, { failPercent: 1.500009e-7 })).toContain(
      'exceeds fail threshold 0.00000015%',
    );
    expect(say(2_000_000_003, 2_000_000_000, { failPercent: 1.5e-7 })).toContain(
      'exceeds fail threshold 0.00000015%',
    );
    // A byte gate says nothing about percent precision.
    expect(say(1_001_400, 1_000_000, { failBytes: 100 })).toContain('(+0.1%, ');
  });

  it('renders the delta with one decimal, or two significant digits below 0.1%', () => {
    expect(
      formatSizeCheckMessage(1025, baseline, evaluateSizeCheck(1025, 1000, T({ failPercent: 2 }))),
    ).toContain('(+2.5%, +25 B)');
    const big = { artifactSize: 1_000_000 };
    expect(
      formatSizeCheckMessage(
        1_000_400,
        big,
        evaluateSizeCheck(1_000_400, 1_000_000, T({ failPercent: 0.03 })),
      ),
    ).toContain('(+0.04%, +400 B)');
  });

  it('names both sizes, the signed delta, the baseline build and the gate that fired', () => {
    const result = evaluateSizeCheck(1100, 1000, T({ failPercent: 10 }));
    expect(formatSizeCheckMessage(1100, baseline, result)).toBe(
      'Bugsee size check: 1000 B → 1.1 KB (+10%, +100 B) vs version 1.4.2 (318) — exceeds fail threshold 10%',
    );
  });

  it('is the bare summary for a pass, with a minus sign for a shrink', () => {
    const result = evaluateSizeCheck(900, 1000, T({ failPercent: 10 }));
    expect(formatSizeCheckMessage(900, baseline, result)).toBe(
      'Bugsee size check: 1000 B → 900 B (-10%, -100 B) vs version 1.4.2 (318)',
    );
  });

  it.each([
    [{ artifactSize: 1000, version: '2.0.0' }, 'vs version 2.0.0'],
    [{ artifactSize: 1000, build: '7' }, 'vs (7)'],
    [{ artifactSize: 1000 }, 'vs previous build'],
  ] as [Baseline, string][])('labels a baseline %j as %s', (b, label) => {
    expect(formatSizeCheckMessage(1000, b, evaluateSizeCheck(1000, 1000, {}))).toContain(label);
  });

  it('falls back to a generic gate name when the result names none', () => {
    expect(
      formatSizeCheckMessage(1100, baseline, {
        outcome: 'warn',
        deltaBytes: 100,
        deltaPercent: 10,
      }),
    ).toMatch(/exceeds warning threshold$/);
    expect(
      formatSizeCheckMessage(1100, baseline, {
        outcome: 'fail',
        deltaBytes: 100,
        deltaPercent: 10,
      }),
    ).toMatch(/exceeds fail threshold$/);
  });
});

describe('baselineUrl', () => {
  it('builds the v2 builds/baseline URL with the lineup as query', () => {
    expect(
      baselineUrl('https://api.example.test', 'TOK', {
        packageId: '@acme/web',
        buildConfiguration: 'production',
      }),
    ).toBe(
      'https://api.example.test/v2/apps/TOK/builds/baseline?package_id=%40acme%2Fweb&format=js&build_configuration=production',
    );
  });

  it('sends exclude_uuid only when it is non-blank (a blank value is a 400)', () => {
    const url = (excludeUuid?: string): string =>
      baselineUrl('https://h', 'T', { packageId: 'p', excludeUuid });
    expect(url('abc-123')).toBe(
      'https://h/v2/apps/T/builds/baseline?package_id=p&format=js&exclude_uuid=abc-123',
    );
    expect(url(' abc ')).toContain('&exclude_uuid=abc');
    expect(url('')).not.toContain('exclude_uuid');
    expect(url('   ')).not.toContain('exclude_uuid');
    expect(url(undefined)).not.toContain('exclude_uuid');
  });

  it('defaults the endpoint, tolerates /v1 /v2 and a trailing slash, omits an absent configuration', () => {
    expect(baselineUrl(undefined, 'T', { packageId: 'p' })).toBe(
      'https://api.bugsee.com/v2/apps/T/builds/baseline?package_id=p&format=js',
    );
    for (const e of [
      'https://h///',
      'https://h/',
      'https://h/v2',
      'https://h/v2/',
      'https://h/v1',
      'https://h/v1/',
    ]) {
      expect(baselineUrl(e, 'T', { packageId: 'p' })).toBe(
        'https://h/v2/apps/T/builds/baseline?package_id=p&format=js',
      );
    }
  });

  it('strips the API version from the path only, never from a host named v2', () => {
    const tail = '/v2/apps/T/builds/baseline?package_id=p&format=js';
    expect(baselineUrl('https://v2', 'T', { packageId: 'p' })).toBe(`https://v2${tail}`);
    expect(baselineUrl('https://v2/v2', 'T', { packageId: 'p' })).toBe(`https://v2${tail}`);
    expect(baselineUrl('http://v1:8080/v1/', 'T', { packageId: 'p' })).toBe(
      `http://v1:8080${tail}`,
    );
    expect(baselineUrl('https://h/base/v2', 'T', { packageId: 'p' })).toBe(`https://h/base${tail}`);
    // Not `scheme://host`: handled as text, as before.
    expect(baselineUrl('localhost:3000/v2', 'T', { packageId: 'p' })).toBe(`localhost:3000${tail}`);
    expect(baselineUrl('not a url/v1', 'T', { packageId: 'p' })).toBe(`not a url${tail}`);
  });

  it('treats a blank endpoint as the default', () => {
    for (const e of ['', '   ']) {
      expect(baselineUrl(e, 'T', { packageId: 'p' })).toBe(
        'https://api.bugsee.com/v2/apps/T/builds/baseline?package_id=p&format=js',
      );
    }
  });

  it('encodes the token in the path', () => {
    expect(baselineUrl('https://h', 'a/b', { packageId: 'p' })).toContain('/apps/a%2Fb/');
  });
});

function reply(status: number, body: unknown): typeof fetch {
  return vi.fn(
    async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
  ) as unknown as typeof fetch;
}

const LINEUP = { packageId: 'p', buildConfiguration: 'production' };

describe('fetchBaseline', () => {
  it('returns the baseline from the v2 result envelope', async () => {
    const f = reply(200, {
      ok: true,
      result: { build: { artifact_size: 1234, version: '1.0.0', build: '5' } },
    });
    await expect(fetchBaseline('https://h', 'T', LINEUP, f)).resolves.toEqual({
      kind: 'baseline',
      baseline: { artifactSize: 1234, version: '1.0.0', build: '5' },
    });
    const [url, init] = (f as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      'https://h/v2/apps/T/builds/baseline?package_id=p&format=js&build_configuration=production',
    );
    expect(init.method).toBe('GET');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('accepts the flat shape and drops empty or non-string version and build', async () => {
    await expect(
      fetchBaseline(
        'https://h',
        'T',
        LINEUP,
        reply(200, { build: { artifact_size: 10, version: '', build: 3 } }),
      ),
    ).resolves.toEqual({ kind: 'baseline', baseline: { artifactSize: 10 } });
  });

  it('reports no baseline for { build: null }, a record without a size, and a size of 0', async () => {
    for (const body of [
      { result: { build: null } },
      { result: { build: { artifact_size: 0 } } },
      { result: { build: { artifact_size: null } } },
      { result: { build: { version: '1' } } },
    ]) {
      await expect(fetchBaseline('https://h', 'T', LINEUP, reply(200, body))).resolves.toEqual({
        kind: 'none',
      });
    }
  });

  it('reports a malformed response as an error: no build field, or a size that is present but not usable', async () => {
    for (const [body, error] of [
      [{ result: {} }, 'baseline lookup returned no build field'],
      [{ ok: true }, 'baseline lookup returned no build field'],
      [
        { result: { build: { artifact_size: -4 } } },
        'baseline lookup returned an unusable artifact_size',
      ],
      [
        { result: { build: { artifact_size: 'big' } } },
        'baseline lookup returned an unusable artifact_size',
      ],
      [
        { result: { build: { artifact_size: 1234.5 } } },
        'baseline lookup returned an unusable artifact_size',
      ],
      [
        { result: { build: { artifact_size: 2 ** 60 } } },
        'baseline lookup returned an unusable artifact_size',
      ],
    ] as const) {
      await expect(fetchBaseline('https://h', 'T', LINEUP, reply(200, body))).resolves.toEqual({
        kind: 'error',
        error,
        malformed: true,
      });
    }
  });

  it('reports an error for a non-2xx status, bad JSON, a non-object body and a network failure', async () => {
    const down = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const results = await Promise.all([
      fetchBaseline('https://h', 'T', LINEUP, reply(500, 'boom')),
      fetchBaseline('https://h', 'T', LINEUP, reply(401, { error: 'no' })),
      fetchBaseline('https://h', 'T', LINEUP, reply(200, 'not json')),
      fetchBaseline('https://h', 'T', LINEUP, reply(200, 'null')),
      fetchBaseline('https://h', 'T', LINEUP, reply(200, '5')),
      fetchBaseline('https://h', 'T', LINEUP, reply(200, 'true')),
      fetchBaseline('https://h', 'T', LINEUP, reply(200, { result: 5 })),
      fetchBaseline('https://h', 'T', LINEUP, down),
      fetchBaseline('https://h', 'T', LINEUP, reply(200, { result: [] })),
      fetchBaseline('https://h', 'T', LINEUP, reply(200, { build: 'bad' })),
      fetchBaseline('https://h', 'T', LINEUP, reply(200, { build: [] })),
    ]);
    expect(results.map((r) => r.kind)).toEqual(Array(11).fill('error'));
    expect(results[0]).toMatchObject({ error: expect.stringContaining('500') });
    expect(results[7]).toMatchObject({ error: expect.stringContaining('ECONNREFUSED') });
    // A 200 with an unusable body was REACHED (`malformed`); a 5xx/401 or a network failure was not.
    expect(results.map((r) => ('malformed' in r ? r.malformed : false))).toEqual([
      false,
      false,
      true,
      true,
      true,
      true,
      true,
      false,
      true,
      true,
      true,
    ]);
    expect(results[8]).toMatchObject({ error: 'baseline lookup returned an unexpected body' });
    expect(results[9]).toMatchObject({ error: 'baseline lookup returned an unexpected build' });
    expect(results[10]).toMatchObject({ error: 'baseline lookup returned an unexpected build' });
  });

  it('contains a rejection that cannot be printed', async () => {
    const f = vi.fn(async () => {
      throw { toString: null };
    });
    await expect(fetchBaseline('https://h', 'T', LINEUP, f as never)).resolves.toEqual({
      kind: 'error',
      error: '[unprintable object]',
    });
  });

  it('releases the response body on an HTTP error', async () => {
    const cancel = vi.fn(async () => undefined);
    const f = vi.fn(async () => ({ ok: false, status: 503, body: { cancel } })) as never;
    await expect(fetchBaseline('https://h', 'T', LINEUP, f)).resolves.toEqual({
      kind: 'error',
      error: 'baseline lookup returned HTTP 503',
    });
    expect(cancel).toHaveBeenCalledOnce();
    // A body that cannot be cancelled, or no body at all, changes nothing.
    const reject = vi.fn(async () => ({
      ok: false,
      status: 500,
      body: {
        cancel: async () => {
          throw new Error('locked');
        },
      },
    })) as never;
    await expect(fetchBaseline('https://h', 'T', LINEUP, reject)).resolves.toMatchObject({
      kind: 'error',
    });
    const bodyless = vi.fn(async () => ({ ok: false, status: 502, body: null })) as never;
    await expect(fetchBaseline('https://h', 'T', LINEUP, bodyless)).resolves.toMatchObject({
      kind: 'error',
    });
  });

  it('describes a non-Error rejection', async () => {
    const f = vi.fn(async () => {
      throw 'plain';
    }) as unknown as typeof fetch;
    await expect(fetchBaseline('https://h', 'T', LINEUP, f)).resolves.toEqual({
      kind: 'error',
      error: 'plain',
    });
  });

  it('never throws, even when the timeout signal cannot be created', async () => {
    const result = await fetchBaseline('https://h', 'T', { packageId: 'p' }, reply(200, {}), {
      timeoutMs: Number.NaN,
    });
    expect(result.kind).toBe('error');
  });

  it('gives up after the timeout', async () => {
    const hang = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    ) as unknown as typeof fetch;
    const result = await fetchBaseline('https://h', 'T', LINEUP, hang, { timeoutMs: 20 });
    expect(result).toEqual({ kind: 'error', error: 'aborted' });
  });
});
