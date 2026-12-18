import { describe, expect, it, vi } from 'vitest';
import type { RunFn } from './orchestrate';
import { BugseeCliError } from './run-cli';
import { type CliSizeCheckInput, runCliSizeCheck, sanitizeCliText } from './size-check-cli';

const input = (over: Partial<CliSizeCheckInput> = {}): CliSizeCheckInput => ({
  appToken: 'SECRET-TOKEN',
  endpoint: 'https://api.x.test',
  packageId: '@acme/web',
  buildConfiguration: 'production',
  excludeUuid: 'uuid-1',
  artifactSize: 1100.9,
  thresholds: { warningPercent: 5, failPercent: 20.5, warningBytes: 1500.2, failBytes: 1e21 },
  failOnError: false,
  ...over,
});

const verdictDoc = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    verdict: 'warn',
    reason: null,
    message:
      'warning: Bugsee size check: 1000 B → 1.1 KB (+10%, +100 B) vs version 1.3.0 (41) — exceeds warning threshold 5%',
    artifact_size: 1100,
    delta_bytes: 100,
    delta_pct: 10,
    triggered_by: 'warning threshold 5%',
    ...over,
  });

const ok = (stdout: string): RunFn => vi.fn(async () => ({ code: 0, stdout, stderr: '' }));
const failing =
  (code: number, stderr = '', stdout = ''): RunFn =>
  async (args) => {
    throw new BugseeCliError(
      `bugsee-cli ${args.join(' ')} failed (exit ${code})`,
      code,
      stderr,
      stdout,
    );
  };

describe('runCliSizeCheck', () => {
  it('asks the CLI with every flag, the token only in the environment', async () => {
    const run = ok(verdictDoc());
    await runCliSizeCheck(run, input());
    const [args, options] = (run as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string[],
      Record<string, unknown>,
    ];
    expect(args).toEqual([
      'build',
      'size-check',
      '--package-id=@acme/web',
      '--format',
      'js',
      '--build-configuration=production',
      '--artifact-size',
      '1100',
      '--exclude-uuid',
      'uuid-1',
      '--warning-pct',
      '5',
      '--fail-pct',
      '20.5',
      '--warning-bytes',
      '1501',
      '--fail-bytes',
      String(Number.MAX_SAFE_INTEGER),
      '--json',
    ]);
    expect(args.join(' ')).not.toContain('SECRET-TOKEN');
    expect(options).toMatchObject({ token: 'SECRET-TOKEN', endpoint: 'https://api.x.test' });
    expect(options.timeoutMs).toBe(300_000);
  });

  it('sends an inactive gate as 0 so the CLI never falls back to its own environment variable', async () => {
    const run = ok(verdictDoc());
    await runCliSizeCheck(
      run,
      input({
        thresholds: { failPercent: 10, warningBytes: Number.NaN, failBytes: -3 },
        buildConfiguration: undefined,
      }),
    );
    const args = (run as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string[];
    expect(args.slice(args.indexOf('--warning-pct'))).toEqual([
      '--warning-pct',
      '0',
      '--fail-pct',
      '10',
      '--warning-bytes',
      '0',
      '--fail-bytes',
      '0',
      '--json',
    ]);
    expect(args).not.toContain('--build-configuration');
    expect(args).not.toContain('--fail-on-error');
  });

  it('sends a percent below the CLI resolution (1e-12) as off, keeping the other gates alive', async () => {
    const run = ok(verdictDoc());
    await runCliSizeCheck(
      run,
      input({ thresholds: { warningPercent: 1e-13, failPercent: 1e-12 } }),
    );
    const args = (run as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string[];
    expect(args.slice(args.indexOf('--warning-pct'), args.indexOf('--warning-bytes'))).toEqual([
      '--warning-pct',
      '0',
      '--fail-pct',
      '1e-12',
    ]);
  });

  it('omits a blank build configuration and asks for --fail-on-error when told to', async () => {
    const run = ok(verdictDoc());
    await runCliSizeCheck(run, input({ buildConfiguration: '', failOnError: true }));
    const args = (run as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string[];
    expect(args).not.toContain('--build-configuration');
    expect(args).toContain('--fail-on-error');
    expect(args.indexOf('--fail-on-error')).toBeLessThan(args.indexOf('--json'));
  });

  it('maps a warn verdict and strips the CLI warning prefix', async () => {
    expect(await runCliSizeCheck(ok(verdictDoc()), input())).toEqual({
      kind: 'verdict',
      message:
        'Bugsee size check: 1000 B → 1.1 KB (+10%, +100 B) vs version 1.3.0 (41) — exceeds warning threshold 5%',
      result: {
        outcome: 'warn',
        deltaBytes: 100,
        deltaPercent: 10,
        triggeredBy: 'warning threshold 5%',
      },
    });
  });

  it('maps a pass verdict (no trigger)', async () => {
    const got = await runCliSizeCheck(
      ok(verdictDoc({ verdict: 'pass', triggered_by: null, message: 'Bugsee size check: ok' })),
      input(),
    );
    expect(got).toEqual({
      kind: 'verdict',
      message: 'Bugsee size check: ok',
      result: { outcome: 'pass', deltaBytes: 100, deltaPercent: 10 },
    });
  });

  it('names a verdict itself when the CLI sent no message', async () => {
    const got = await runCliSizeCheck(ok(verdictDoc({ message: undefined })), input());
    expect(got).toMatchObject({ kind: 'verdict', message: 'Bugsee size check: warn' });
  });

  it('reads the verdict after a banner line on stdout', async () => {
    const got = await runCliSizeCheck(ok(`banner\n${verdictDoc()}\n`), input());
    expect(got.kind).toBe('verdict');
  });

  it.each([
    ['no_baseline', 'no-baseline', false],
    ['baseline_has_no_size', 'no-baseline', false],
    ['no_thresholds', 'no-threshold', true],
    ['baseline_unavailable', 'lookup-failed', true],
  ] as const)('maps skipped/%s', async (cliReason, reason, hasNotice) => {
    const got = await runCliSizeCheck(
      ok(
        JSON.stringify({
          verdict: 'skipped',
          reason: cliReason,
          message: 'Bugsee size check skipped — baseline unavailable: network down',
        }),
      ),
      input(),
    );
    expect(got).toMatchObject({ kind: 'skipped', reason });
    expect('notice' in got).toBe(hasNotice);
    if (hasNotice) {
      expect(got).toMatchObject({
        notice:
          reason === 'lookup-failed'
            ? 'size check skipped: the baseline lookup failed (network down)'
            : 'size check skipped: Bugsee size check skipped — baseline unavailable: network down',
      });
    }
  });

  it('falls back to the reason code when a skip has no message', async () => {
    const got = await runCliSizeCheck(
      ok(JSON.stringify({ verdict: 'skipped', reason: 'baseline_unavailable' })),
      input(),
    );
    expect(got).toMatchObject({
      notice: 'size check skipped: the baseline lookup failed (baseline_unavailable)',
    });
  });

  it.each([
    ['empty stdout', ''],
    ['not JSON', 'oops'],
    ['an array', '[]'],
    ['an unknown verdict', JSON.stringify({ verdict: 'maybe' })],
    ['an unknown skip reason', JSON.stringify({ verdict: 'skipped', reason: 'new_one' })],
    ['a skip without a reason', JSON.stringify({ verdict: 'skipped' })],
    ['no delta_bytes', verdictDoc({ delta_bytes: undefined })],
    ['a non-numeric delta_bytes', verdictDoc({ delta_bytes: '100' })],
    ['a non-finite delta_pct', verdictDoc({ delta_pct: null })],
    ['a non-numeric delta_pct', verdictDoc({ delta_pct: 'x' })],
  ])('treats %s as a malformed answer, never as a verdict', async (_name, stdout) => {
    expect(await runCliSizeCheck(ok(stdout), input())).toEqual({
      kind: 'error',
      error: 'bugsee-cli build size-check printed no usable verdict',
      malformed: true,
    });
  });

  it('exit 40 is a fail, with the numbers from the JSON on stdout', async () => {
    const stdout = verdictDoc({
      verdict: 'fail',
      message: 'Bugsee size check: 1000 B → 2.0 KB — exceeds fail threshold 20%',
      delta_bytes: 1048,
      delta_pct: 104.8,
      triggered_by: 'fail threshold 20%',
    });
    expect(await runCliSizeCheck(failing(40, 'error: boom', stdout), input())).toEqual({
      kind: 'verdict',
      message: 'Bugsee size check: 1000 B → 2.0 KB — exceeds fail threshold 20%',
      result: {
        outcome: 'fail',
        deltaBytes: 1048,
        deltaPercent: 104.8,
        triggeredBy: 'fail threshold 20%',
      },
    });
  });

  it('exit 40 still fails when stdout has no usable document (the exit code is the verdict)', async () => {
    const got = await runCliSizeCheck(
      failing(
        40,
        'Bugsee size check: grew\nerror: Bugsee size check: 1 → 2 — exceeds fail threshold 1%\n',
      ),
      input(),
    );
    expect(got).toEqual({
      kind: 'verdict',
      message: 'Bugsee size check: 1 → 2 — exceeds fail threshold 1%',
      result: { outcome: 'fail', deltaBytes: 0, deltaPercent: 0 },
    });
    // A document that says "pass" next to exit 40 is not trusted over the exit code.
    const contradicting = await runCliSizeCheck(
      failing(40, '', verdictDoc({ verdict: 'pass' })),
      input(),
    );
    expect(contradicting).toMatchObject({ kind: 'verdict', result: { outcome: 'fail' } });
    expect(await runCliSizeCheck(failing(40), input())).toMatchObject({
      message: 'Bugsee size check failed',
    });
  });

  it('exit 2 "unrecognized subcommand" means a CLI older than 0.10.0', async () => {
    expect(
      await runCliSizeCheck(
        failing(
          2,
          "error: unrecognized subcommand 'build'\n\nUsage: bugsee-cli [OPTIONS] <COMMAND>",
        ),
        input(),
      ),
    ).toEqual({ kind: 'unsupported' });
  });

  it('exit 2 names the CLI error line, not the clap help tail', async () => {
    const got = await runCliSizeCheck(
      failing(
        2,
        "error: unexpected argument '-p' found\n\nUsage: bugsee-cli build size-check\n\nFor more information, try '--help'.\n",
      ),
      input(),
    );
    expect(got).toMatchObject({
      error: expect.stringContaining("error: unexpected argument '-p' found"),
    });
    expect(JSON.stringify(got)).not.toContain('For more information');
  });

  it('passes a value that starts with a dash as part of its flag', async () => {
    const run = ok(verdictDoc());
    await runCliSizeCheck(run, input({ packageId: '-odd', buildConfiguration: '-cfg' }));
    const args = (run as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string[];
    expect(args).toContain('--package-id=-odd');
    expect(args).toContain('--build-configuration=-cfg');
  });

  it('words an outage notice without the CLI wrapper text', async () => {
    const got = await runCliSizeCheck(
      ok(
        JSON.stringify({
          verdict: 'skipped',
          reason: 'baseline_unavailable',
          message:
            'Bugsee size check skipped — baseline unavailable: upload failed: server responded with status 503 — baseline lookup failed (non-2xx or error response)',
        }),
      ),
      input(),
    );
    expect(got).toMatchObject({
      notice: 'size check skipped: the baseline lookup failed (server responded with status 503)',
    });
  });

  it('exit 2 for anything else is a malformed (version mismatch) error', async () => {
    expect(await runCliSizeCheck(failing(2, "error: unexpected argument '--x'"), input())).toEqual({
      kind: 'error',
      error: "bugsee-cli build size-check failed (exit 2): error: unexpected argument '--x'",
      malformed: true,
    });
  });

  it.each([
    [20, 'invalid input', true],
    [21, 'app token rejected', false],
    [30, 'server error', false],
    [31, 'network failure', false],
    [1, 'failed', false],
    [50, 'failed', false],
  ])('exit %i is %s', async (code, named, malformed) => {
    const got = await runCliSizeCheck(failing(code, 'error: detail here\n'), input());
    expect(got).toEqual({
      kind: 'error',
      error: `bugsee-cli build size-check ${named} (exit ${code}): error: detail here`,
      ...(malformed ? { malformed: true } : {}),
    });
  });

  it('never puts the app token in an error, from stderr or from a thrown error', async () => {
    const got = await runCliSizeCheck(
      failing(
        30,
        'error: GET https://h/v2/apps/SECRET-TOKEN/builds/baseline?x=1 failed: SECRET-TOKEN',
      ),
      input(),
    );
    expect(JSON.stringify(got)).not.toContain('SECRET-TOKEN');
    expect(JSON.stringify(got)).toContain('/apps/***');
    const thrown = await runCliSizeCheck(async () => {
      throw new Error('spawn SECRET-TOKEN ENOENT');
    }, input());
    expect(thrown).toEqual({ kind: 'error', error: 'spawn *** ENOENT' });
  });

  it('keeps a message with no stderr and a non-Error throw', async () => {
    expect(await runCliSizeCheck(failing(31), input())).toEqual({
      kind: 'error',
      error: 'bugsee-cli build size-check network failure (exit 31)',
    });
    const got = await runCliSizeCheck(async () => Promise.reject('plain'), input());
    expect(got).toEqual({ kind: 'error', error: 'plain' });
  });

  it('masks the token in a verdict message too', async () => {
    const got = await runCliSizeCheck(ok(verdictDoc({ message: 'x SECRET-TOKEN y' })), input());
    expect(got).toMatchObject({ message: 'x *** y' });
  });
});

describe('message precision (the CLI rounds a percent to one decimal)', () => {
  const thresholds = { failPercent: 0.27 };
  const doc = (over: Record<string, unknown>): string =>
    JSON.stringify({
      verdict: 'fail',
      message:
        'Bugsee size check: 1.0 KB → 1.0 KB (+0.3%, +3 B) vs version 1.3.0 (41) — exceeds fail threshold 0.3%',
      delta_bytes: 3,
      delta_pct: 0.2999,
      triggered_by: 'fail threshold 0.3%',
      baseline: { artifact_size: 1000, version: '1.3.0', build: '41' },
      ...over,
    });

  it('words the verdict with the plugin formatter when it agrees with the CLI', async () => {
    const got = await runCliSizeCheck(ok(doc({})), input({ artifactSize: 1003, thresholds }));
    expect(got).toMatchObject({
      kind: 'verdict',
      message: expect.stringContaining('exceeds fail threshold 0.27%'),
      result: { outcome: 'fail', triggeredBy: 'fail threshold 0.27%', deltaBytes: 3 },
    });
    expect(JSON.stringify(got)).not.toContain('"baseline"');
  });

  it('keeps the CLI message when the two evaluators disagree, or there is no usable baseline', async () => {
    // Local: 1001 vs 1000 at 0.27% does not fail; the CLI said it did, so its words stand.
    const disagree = await runCliSizeCheck(ok(doc({})), input({ artifactSize: 1001, thresholds }));
    expect(disagree).toMatchObject({ message: expect.stringContaining('fail threshold 0.3%') });
    for (const baseline of [undefined, null, { artifact_size: 0 }, { artifact_size: 1.5 }, 'x']) {
      const got = await runCliSizeCheck(
        ok(doc({ baseline })),
        input({ artifactSize: 1003, thresholds }),
      );
      expect(got).toMatchObject({ message: expect.stringContaining('fail threshold 0.3%') });
    }
  });

  it('a baseline without version/build is labelled as a previous build; exit 40 is worded the same way', async () => {
    const stdout = doc({ baseline: { artifact_size: 1000, version: '', build: 7 } });
    const got = await runCliSizeCheck(
      failing(40, '', stdout),
      input({ artifactSize: 1003, thresholds }),
    );
    expect(got).toMatchObject({
      message: expect.stringContaining('vs previous build — exceeds fail threshold 0.27%'),
    });
  });
});

describe('sanitizeCliText', () => {
  it('masks the token and the apps segment, flattens whitespace and truncates', () => {
    expect(sanitizeCliText('a\n  b /apps/abc/x tok', 'tok')).toBe('a b /apps/***/x ***');
    expect(sanitizeCliText('x'.repeat(400), '')).toHaveLength(300);
    expect(sanitizeCliText('keep tok', '')).toBe('keep tok');
  });
});
