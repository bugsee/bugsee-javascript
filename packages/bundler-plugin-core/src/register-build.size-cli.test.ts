// The size check through `bugsee-cli build size-check` (#438): argv, verdict mapping, exit codes, failOnError.
import { describe, expect, it, vi } from 'vitest';
import { deriveBuildUuid } from './build-id';
import { type RegisterJsBuildOptions, registerJsBuild, SizeCheckError } from './register-build';
import { BugseeCliError, type RunBugseeCliOptions } from './run-cli';

const ID = '0f3c2a1e-7b1d-5e2a-9c4b-1a2b3c4d5e6f';
type Handler = (args: string[]) => { stdout?: string } | Promise<{ stdout?: string }>;

const doc = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    verdict: 'pass',
    reason: null,
    message: 'Bugsee size check: 1000 B → 1.1 KB (+10%, +100 B) vs version 1.3.0 (41)',
    artifact_size: 1100,
    delta_bytes: 100,
    delta_pct: 10,
    triggered_by: null,
    ...over,
  });

/** A fake bugsee-cli: `build size-check` answers with `handler`, every other call succeeds. */
function setup(handler: Handler, over: Partial<RegisterJsBuildOptions> = {}) {
  const calls: { args: string[]; options: RunBugseeCliOptions }[] = [];
  const run: RegisterJsBuildOptions['run'] = async (args, options) => {
    calls.push({ args, options });
    if (args[0] === 'build') {
      return { code: 0, stderr: '', stdout: '', ...(await handler(args)) };
    }
    return { code: 0, stdout: args[0] === 'build-env' ? '\n' : 'build-1\n', stderr: '' };
  };
  const onNotice = vi.fn();
  const options: RegisterJsBuildOptions = {
    outDir: '/out',
    appToken: 'tok-SECRET',
    appVersion: '1.4.0',
    appBuild: '42',
    setting: 'release',
    bundler: { isProduction: true, configuration: 'production' },
    env: {},
    projectRoot: '/proj',
    run,
    collectDebugIds: async () => [ID],
    findPackageName: async () => '@acme/web-app',
    measureArtifactSize: async () => 1100,
    sizeCheck: { enabled: true, warningPercent: 5, failPercent: 20 },
    endpoint: 'https://api.x.test',
    onNotice,
    ...over,
  };
  return { options, calls, onNotice };
}
const sizeCalls = <T extends { args: string[] }>(calls: T[]): T[] =>
  calls.filter((c) => c.args[0] === 'build');
const registerCalls = <T extends { args: string[] }>(calls: T[]): T[] =>
  calls.filter((c) => c.args[0] === 'upload');
const cliFails =
  (code: number, stderr = '', stdout = ''): Handler =>
  (args) => {
    throw new BugseeCliError(
      `bugsee-cli ${args.join(' ')} failed (exit ${code})`,
      code,
      stderr,
      stdout,
    );
  };

describe('size check through bugsee-cli (#438)', () => {
  it('runs `build size-check` once, with the lineup, the measured size, the build uuid and no token on argv', async () => {
    const { options, calls } = setup(() => ({ stdout: doc() }));
    const result = await registerJsBuild(options);
    const [call] = sizeCalls(calls);
    expect(sizeCalls(calls)).toHaveLength(1);
    const args = call?.args as string[];
    const at = (flag: string) =>
      args.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1) ??
      args[args.indexOf(flag) + 1];
    expect(args.slice(0, 2)).toEqual(['build', 'size-check']);
    expect(at('--package-id')).toBe('@acme/web-app');
    expect(at('--format')).toBe('js');
    expect(at('--build-configuration')).toBe('production');
    expect(at('--artifact-size')).toBe('1100');
    expect(at('--warning-pct')).toBe('5');
    expect(at('--fail-pct')).toBe('20');
    expect(at('--warning-bytes')).toBe('0');
    expect(at('--fail-bytes')).toBe('0');
    expect(args).toContain('--json');
    expect(args).not.toContain('--fail-on-error');
    // The uuid the registration itself sends: a re-run can never be its own baseline.
    expect(registerCalls(calls)).toHaveLength(1);
    expect(at('--exclude-uuid')).toBe(
      deriveBuildUuid([ID], {
        packageId: '@acme/web-app',
        version: '1.4.0',
        build: '42',
        configuration: 'production',
      }),
    );
    expect(args.join(' ')).not.toContain('tok-SECRET');
    expect(call?.options).toMatchObject({ token: 'tok-SECRET', endpoint: 'https://api.x.test' });
    expect(result).toMatchObject({
      registered: true,
      sizeCheck: { status: 'pass', message: expect.stringContaining('1000 B → 1.1 KB') },
    });
  });

  it('asks before it registers (the lookup is not racing the registration)', async () => {
    const { options, calls } = setup(() => ({ stdout: doc() }));
    await registerJsBuild(options);
    const order = calls.map((c) => c.args[0]);
    expect(order.indexOf('build')).toBeLessThan(order.indexOf('upload'));
  });

  it('a warn verdict is said (without the CLI prefix) and the build goes on', async () => {
    const { options, onNotice } = setup(() => ({
      stdout: doc({
        verdict: 'warn',
        message:
          'warning: Bugsee size check: 1000 B → 1.1 KB (+10%, +100 B) — exceeds warning threshold 5%',
        triggered_by: 'warning threshold 5%',
      }),
    }));
    const result = await registerJsBuild(options);
    expect(onNotice).toHaveBeenCalledWith(
      'Bugsee size check: 1000 B → 1.1 KB (+10%, +100 B) — exceeds warning threshold 5%',
    );
    expect(result).toMatchObject({ registered: true, sizeCheck: { status: 'warn' } });
  });

  it('a fail verdict (exit 40) throws SizeCheckError AFTER the build registered, regardless of failOnError', async () => {
    const stdout = doc({
      verdict: 'fail',
      message: 'Bugsee size check: 1000 B → 2.0 KB — exceeds fail threshold 20%',
      delta_bytes: 1048,
      delta_pct: 104.8,
      triggered_by: 'fail threshold 20%',
    });
    const { options, calls } = setup(cliFails(40, 'error: x', stdout));
    const error = await registerJsBuild(options).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SizeCheckError);
    expect(error).toMatchObject({
      message: 'Bugsee size check: 1000 B → 2.0 KB — exceeds fail threshold 20%',
      registered: true,
      result: { outcome: 'fail', deltaBytes: 1048, triggeredBy: 'fail threshold 20%' },
    });
    expect(registerCalls(calls)).toHaveLength(1);
  });

  it('a fail verdict still wins over a failed registration under failOnError', async () => {
    const { options, calls } = setup(cliFails(40, '', doc({ verdict: 'fail', delta_bytes: 5 })));
    const base = options.run as NonNullable<RegisterJsBuildOptions['run']>;
    options.failOnError = true;
    options.onError = vi.fn();
    options.run = async (args, o) => {
      if (args[0] === 'upload') {
        calls.push({ args, options: o });
        throw new BugseeCliError('register failed', 30, '');
      }
      return base(args, o);
    };
    await expect(registerJsBuild(options)).rejects.toBeInstanceOf(SizeCheckError);
  });

  it.each([
    ['no_baseline', 'no-baseline', false],
    ['baseline_has_no_size', 'no-baseline', false],
    ['baseline_unavailable', 'lookup-failed', true],
  ])('skipped/%s is %s and never fails the build', async (cliReason, reason, noticed) => {
    const { options, onNotice } = setup(() => ({
      stdout: JSON.stringify({
        verdict: 'skipped',
        reason: cliReason,
        message: 'Bugsee size check skipped — baseline unavailable: down',
      }),
    }));
    const result = await registerJsBuild(options);
    expect(result).toMatchObject({ registered: true, sizeCheck: { status: 'skipped', reason } });
    expect(onNotice).toHaveBeenCalledTimes(noticed ? 1 : 0);
  });

  it('failOnError passes --fail-on-error and an outage (exit 31) then fails the build after registering', async () => {
    const { options, calls } = setup(cliFails(31, 'error: network failure'), { failOnError: true });
    await expect(registerJsBuild(options)).rejects.toThrow(
      /size check baseline lookup failed \(bugsee-cli build size-check network failure \(exit 31\): error: network failure\)/,
    );
    expect(sizeCalls(calls)[0]?.args).toContain('--fail-on-error');
    expect(registerCalls(calls)).toHaveLength(1);
  });

  it.each([21, 30])('failOnError: exit %i fails the build', async (code) => {
    const { options } = setup(cliFails(code, 'error: nope'), { failOnError: true });
    await expect(registerJsBuild(options)).rejects.toThrow(`exit ${code}`);
  });

  it('without failOnError an unexpected CLI failure (exit 1) is contained as a skip', async () => {
    const { options, onNotice } = setup(cliFails(1, 'boom'));
    const result = await registerJsBuild(options);
    expect(result).toMatchObject({ registered: true, sizeCheck: { reason: 'lookup-failed' } });
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('exit 1'));
  });

  it('exit 20 (invalid input) never stops a build, even with failOnError', async () => {
    const { options, onNotice } = setup(cliFails(20, 'error: --fail-pct must not be below 1e-12'), {
      failOnError: true,
    });
    const result = await registerJsBuild(options);
    expect(result).toMatchObject({ registered: true, sizeCheck: { reason: 'lookup-failed' } });
    expect(onNotice).toHaveBeenCalledWith(
      expect.stringMatching(
        /^size check skipped: bugsee-cli build size-check invalid input \(exit 20\)/,
      ),
    );
  });

  it('an unusable answer (exit 0, no JSON) is a contained skip', async () => {
    const { options, onNotice } = setup(() => ({ stdout: 'garbage' }), { failOnError: true });
    const result = await registerJsBuild(options);
    expect(result).toMatchObject({ sizeCheck: { reason: 'lookup-failed' } });
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('no usable verdict'));
  });

  it('never leaks the app token into a notice or an error', async () => {
    const { options, onNotice } = setup(
      cliFails(30, 'error: GET https://h/v2/apps/tok-SECRET/builds/baseline failed: tok-SECRET'),
    );
    await registerJsBuild(options);
    expect(JSON.stringify(onNotice.mock.calls)).not.toContain('tok-SECRET');
    const strict = setup(cliFails(30, 'error: tok-SECRET'), { failOnError: true });
    const error = (await registerJsBuild(strict.options).catch((e: unknown) => e)) as Error;
    expect(error.message).not.toContain('tok-SECRET');
  });

  it('an unmeasured or empty artifact is skipped without spawning the CLI', async () => {
    for (const size of [undefined, 0]) {
      const { options, calls } = setup(() => ({ stdout: doc() }), {
        measureArtifactSize: async () => size,
      });
      const result = await registerJsBuild(options);
      expect(result).toMatchObject({ sizeCheck: { reason: 'no-artifact-size' } });
      expect(sizeCalls(calls)).toHaveLength(0);
    }
  });

  it('is not run when off, in a dry run, without a threshold or without a package id', async () => {
    const cases: Partial<RegisterJsBuildOptions>[] = [
      { sizeCheck: { enabled: false, failPercent: 1 } },
      { dryRun: true },
      { sizeCheck: { enabled: true } },
      { findPackageName: async () => undefined },
    ];
    for (const over of cases) {
      const { options, calls } = setup(() => ({ stdout: doc() }), over);
      await registerJsBuild(options);
      expect(sizeCalls(calls)).toHaveLength(0);
    }
  });

  it('a CLI without the subcommand falls back to the direct lookup (notice, same verdict)', async () => {
    const real = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ result: { build: { artifact_size: 1000 } } })),
      );
    try {
      const { options, onNotice } = setup(cliFails(2, "error: unrecognized subcommand 'build'"), {
        sizeCheck: { enabled: true, failPercent: 5 },
      } as never);
      await expect(registerJsBuild(options)).rejects.toBeInstanceOf(SizeCheckError);
      expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('Update @bugsee/cli'));
      expect(String(real.mock.calls[0]?.[0])).toContain('exclude_uuid=');
    } finally {
      real.mockRestore();
    }
  });

  it('an injected fetchBaseline replaces the CLI step entirely', async () => {
    const fetchBaseline = vi.fn(async () => ({ kind: 'none' as const }));
    const { options, calls } = setup(() => ({ stdout: doc() }), { fetchBaseline });
    await registerJsBuild(options);
    expect(fetchBaseline).toHaveBeenCalledOnce();
    expect(sizeCalls(calls)).toHaveLength(0);
  });
});
