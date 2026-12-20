import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveBuildUuid } from './build-id';
import { ownPackageVersion } from './build-metadata';
import type { DependenciesPayload } from './deps';
import {
  findPackageName,
  type RegisterJsBuildOptions,
  registerJsBuild,
  resolveRegistration,
  SizeCheckError,
} from './register-build';
import { BugseeCliError, type RunBugseeCliOptions } from './run-cli';

import type { TimedTask } from './timings';

const ID_A = '0f3c2a1e-7b1d-5e2a-9c4b-1a2b3c4d5e6f';

describe('resolveRegistration', () => {
  // The bundler's OWN production signal is the analog of AGP's `isDebuggable` — not
  // minification, and not a guess from the output directory's name.
  it('registers a production build by default', () => {
    expect(resolveRegistration('release', { isProduction: true }, {})).toEqual({ register: true });
  });

  it('does not register a development build by default', () => {
    expect(resolveRegistration('release', { isProduction: false }, {})).toEqual({
      register: false,
      reason: 'not-release',
    });
  });

  it("prefers the bundler's signal over NODE_ENV", () => {
    // `vite build --mode staging` is a production build whose NODE_ENV the user may never have set.
    expect(
      resolveRegistration('release', { isProduction: true }, { NODE_ENV: 'development' }),
    ).toEqual({ register: true });
    expect(
      resolveRegistration('release', { isProduction: false }, { NODE_ENV: 'production' }),
    ).toEqual({ register: false, reason: 'not-release' });
  });

  it('falls back to NODE_ENV for a bundler with no production signal', () => {
    // Rollup has no mode; NODE_ENV is the convention its users follow.
    expect(resolveRegistration('release', {}, { NODE_ENV: 'production' })).toEqual({
      register: true,
    });
    expect(resolveRegistration('release', {}, { NODE_ENV: 'test' })).toEqual({
      register: false,
      reason: 'not-release',
    });
    expect(resolveRegistration('release', {}, {})).toEqual({
      register: false,
      reason: 'not-release',
    });
  });

  it("'always' registers every build, release or not", () => {
    expect(resolveRegistration('always', { isProduction: false }, {})).toEqual({ register: true });
  });

  it('false registers nothing, even a release build', () => {
    expect(resolveRegistration(false, { isProduction: true }, {})).toEqual({
      register: false,
      reason: 'disabled',
    });
  });
});

describe('findPackageName', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'bugsee-pkg-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('reads the name from the nearest package.json, scope included', async () => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@acme/web-app' }));
    expect(await findPackageName(root)).toBe('@acme/web-app');
  });

  it('walks up from a nested project directory', async () => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@acme/web-app' }));
    await mkdir(join(root, 'apps', 'site'), { recursive: true });
    expect(await findPackageName(join(root, 'apps', 'site'))).toBe('@acme/web-app');
  });

  it('stops at the NEAREST package.json, so a monorepo app is not named after its workspace', async () => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'monorepo-root' }));
    await mkdir(join(root, 'apps', 'site'), { recursive: true });
    await writeFile(join(root, 'apps', 'site', 'package.json'), JSON.stringify({ name: 'site' }));
    expect(await findPackageName(join(root, 'apps', 'site'))).toBe('site');
  });

  it('skips a package.json that has no usable name', async () => {
    // A workspace root is often `"private": true` with no name at all.
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@acme/web-app' }));
    await mkdir(join(root, 'apps'));
    await writeFile(join(root, 'apps', 'package.json'), JSON.stringify({ private: true }));
    await writeFile(join(root, 'apps', 'empty.json'), '');
    expect(await findPackageName(join(root, 'apps'))).toBe('@acme/web-app');
  });

  it('skips a package.json that is not valid JSON rather than failing', async () => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'outer' }));
    await mkdir(join(root, 'inner'));
    await writeFile(join(root, 'inner', 'package.json'), '{ not json');
    expect(await findPackageName(join(root, 'inner'))).toBe('outer');
  });

  it('returns nothing when no ancestor has a named package.json', async () => {
    // Bounded at `root` so the result does not depend on whatever sits above the temp directory on
    // the machine running the test. Starts from a directory that does not exist: must not throw.
    expect(await findPackageName(join(root, 'no', 'such', 'dir'), root)).toBeTypeOf('undefined');
  });

  it('does not look above the boundary', async () => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'outside' }));
    await mkdir(join(root, 'inner'));
    expect(await findPackageName(join(root, 'inner'), join(root, 'inner'))).toBeTypeOf('undefined');
  });
});

const phases: TimedTask[] = [
  { path: 'build:transform', category: 'transform', startMs: 1000, endMs: 1400 },
  { path: 'build:write', category: 'emit', startMs: 1400, endMs: 1450 },
  { path: 'bugsee:sourcemaps', category: 'bugsee', startMs: 1450, endMs: 1550, upload: true },
];

describe('registerJsBuild', () => {
  type Call = { args: string[]; options: RunBugseeCliOptions; payload?: unknown };
  let calls: Call[];
  let machineCalls: string[][];
  /** What `bugsee-cli build-env machine-label` prints in these tests (empty: the CLI had no answer). */
  let machineLabel: string;

  const recordingRun = (): RegisterJsBuildOptions['run'] =>
    vi.fn(async (args: string[], options: RunBugseeCliOptions) => {
      if (args[0] === 'build-env') {
        machineCalls.push(args);
        return { code: 0, stdout: `${machineLabel}\n`, stderr: '' };
      }
      const at = args.indexOf('--payload-json');
      // Read the payload WHILE the CLI would be reading it — it is cleaned up afterwards.
      const payload =
        at === -1 ? undefined : JSON.parse(await readFile(args[at + 1] as string, 'utf8'));
      calls.push({ args, options, payload });
      return { code: 0, stdout: 'build-123\n', stderr: '' };
    });

  const base = (over: Partial<RegisterJsBuildOptions> = {}): RegisterJsBuildOptions => ({
    outDir: '/out',
    appToken: 'tok',
    appVersion: '1.4.0',
    appBuild: '42',
    setting: 'release',
    bundler: { isProduction: true, configuration: 'production' },
    env: {},
    projectRoot: '/proj',
    run: recordingRun(),
    collectDebugIds: async () => [ID_A],
    findPackageName: async () => '@acme/web-app',
    ...over,
  });

  beforeEach(() => {
    calls = [];
    machineCalls = [];
    machineLabel = '';
  });

  it('registers through `upload build` with no artefact', async () => {
    const result = await registerJsBuild(base());

    expect(calls).toHaveLength(1);
    const [call] = calls as [Call];
    expect(call.args.slice(0, 2)).toEqual(['upload', 'build']);
    // Register-only. No `--artifact`, so the CLI sends `request_artifact_upload: false` itself;
    // the flags that only describe artefact bytes would be refused without one.
    for (const flag of ['--artifact', '--mapping', '--chunked', '--out']) {
      expect(call.args).not.toContain(flag);
    }
    expect(result).toMatchObject({ registered: true, dryRun: false });
  });

  describe('the structured outcome (bugsee-cli upload build --json, #445)', () => {
    const jsonRun = (stdout: string): RegisterJsBuildOptions['run'] =>
      vi.fn(async (args: string[]) => {
        if (args[0] === 'build-env') {
          return { code: 0, stdout: '', stderr: '' };
        }
        return { code: 0, stdout, stderr: '' };
      });
    const upload = (run: RegisterJsBuildOptions['run']): string[][] =>
      (run as ReturnType<typeof vi.fn>).mock.calls
        .map((c) => c[0] as string[])
        .filter((a) => a[0] === 'upload');

    it('asks for --json, right after the payload argument', async () => {
      await registerJsBuild(base());
      expect(calls[0]?.args.slice(0, 5)).toEqual([
        'upload',
        'build',
        '--payload-json',
        expect.any(String),
        '--json',
      ]);
    });

    it('build_registered: true is a registered build, with no notice', async () => {
      const notices: string[] = [];
      const result = await registerJsBuild(
        base({
          run: jsonRun(
            '{"build_registered":true,"build_id":"b1","sidecar_failures":[],"dry_run":false}',
          ),
          onNotice: (m) => notices.push(m),
        }),
      );
      expect(result).toMatchObject({ registered: true, dryRun: false });
      expect(notices).toEqual([]);
    });

    it('sidecar_failures are a warning per sidecar: still registered, never retried, even with failOnError', async () => {
      const notices: string[] = [];
      const onError = vi.fn();
      const run = jsonRun(
        '{"build_registered":true,"build_id":"b1","sidecar_failures":[{"sidecar":"timings","reason":"503"},{"sidecar":"dependencies","reason":"boom"}],"dry_run":false}',
      );
      const result = await registerJsBuild(
        base({
          run,
          timings: phases,
          failOnError: true,
          onError,
          onNotice: (m) => notices.push(m),
        }),
      );
      expect(result).toMatchObject({ registered: true });
      expect(onError).not.toHaveBeenCalled();
      expect(upload(run)).toHaveLength(1);
      expect(notices).toHaveLength(2);
      expect(notices[0]).toMatch(/registered, but its timings upload failed \(503\)/);
      expect(notices[1]).toMatch(/registered, but its dependencies upload failed \(boom\)/);
    });

    it('exit 0 with build_registered: false is a failed registration', async () => {
      const onError = vi.fn();
      const result = await registerJsBuild(
        base({ run: jsonRun('{"build_registered":false,"dry_run":false}'), onError }),
      );
      expect(result).toEqual({ registered: false, reason: 'failed' });
      expect(String(onError.mock.calls[0]?.[0])).toMatch(/build_registered: false/);
    });

    it('a dry run reporting build_registered: false is a successful dry run', async () => {
      const result = await registerJsBuild(
        base({ run: jsonRun('{"build_registered":false,"dry_run":true}'), dryRun: true }),
      );
      expect(result).toMatchObject({ registered: true, dryRun: true });
    });

    it('a dry run we asked for is exempt even when the CLI does not echo dry_run', async () => {
      const result = await registerJsBuild(
        base({ run: jsonRun('{"build_registered":false}'), dryRun: true }),
      );
      expect(result).toMatchObject({ registered: true, dryRun: true });
    });

    it('stdout that is not the object (an unrelated line) falls back to the exit code', async () => {
      const result = await registerJsBuild(base({ run: jsonRun('build-123\n') }));
      expect(result).toMatchObject({ registered: true });
    });

    it('a CLI without --json: asked again without it, once, and the legacy registration line still decides', async () => {
      const notices: string[] = [];
      const seen: string[][] = [];
      const run: RegisterJsBuildOptions['run'] = async (args) => {
        if (args[0] === 'build-env') {
          return { code: 0, stdout: '', stderr: '' };
        }
        seen.push(args);
        if (args.includes('--json')) {
          throw new BugseeCliError('x', 2, "error: unexpected argument '--json' found");
        }
        throw new BugseeCliError('x', 20, 'INFO build registered id=1\nERROR PUT failed: 503');
      };
      const result = await registerJsBuild(
        base({ run, timings: phases, onNotice: (m) => notices.push(m) }),
      );
      expect(result).toMatchObject({ registered: true });
      expect(seen.map((a) => a.includes('--json'))).toEqual([true, false]);
      expect(seen[1]).toContain('--timings');
      expect(seen[1]).toEqual(seen[0]?.filter((a) => a !== '--json'));
      expect(notices[0]).toMatch(/sidecar upload failed/);
    });

    it('a CLI without --json succeeding plainly registers', async () => {
      const run: RegisterJsBuildOptions['run'] = async (args) => {
        if (args.includes('--json')) {
          throw new BugseeCliError('x', 2, "error: unexpected argument '--json' found");
        }
        return { code: 0, stdout: '', stderr: '' };
      };
      expect(await registerJsBuild(base({ run }))).toMatchObject({ registered: true });
    });

    it('a CLI that rejects both --json and --deps: --json is probed once, the list is dropped, nothing registers twice', async () => {
      const seen: string[][] = [];
      const run: RegisterJsBuildOptions['run'] = async (args) => {
        if (args[0] === 'build-env') {
          return { code: 0, stdout: '', stderr: '' };
        }
        seen.push(args);
        const bad = args.includes('--json') ? '--json' : args.includes('--deps') ? '--deps' : '';
        if (bad !== '') {
          throw new BugseeCliError('x', 2, `error: unexpected argument '${bad}' found`);
        }
        return { code: 0, stdout: '', stderr: '' };
      };
      const result = await registerJsBuild(
        base({
          run,
          onNotice: () => undefined,
          dependencies: { enabled: true, scope: 'prod', maxCount: 10 } as never,
          collectDependencies: async () =>
            ({
              collected: true,
              payload: { summary: { count: 1 }, sidecar: { deps: [] } },
            }) as never,
        }),
      );
      expect(result).toMatchObject({ registered: true });
      expect(seen.map((a) => [a.includes('--json'), a.includes('--deps')])).toEqual([
        [true, true],
        [false, true],
        [false, false],
      ]);
    });

    it('any other failure with --json is a failed registration, not retried', async () => {
      const run = vi.fn(async (args: string[]) => {
        if (args[0] === 'build-env') {
          return { code: 0, stdout: '', stderr: '' };
        }
        throw new BugseeCliError('x', 20, 'ERROR 503');
      });
      const result = await registerJsBuild(base({ run, onError: () => undefined }));
      expect(result).toEqual({ registered: false, reason: 'failed' });
      expect(upload(run)).toHaveLength(1);
    });
  });

  describe('artifact_size', () => {
    it('sends the measured size', async () => {
      const measure = vi.fn(async () => 1234);
      await registerJsBuild(base({ measureArtifactSize: measure }));
      expect((calls[0]?.payload as { artifact_size?: number }).artifact_size).toBe(1234);
      // Measured over the output directory when nothing narrower is given.
      expect(measure).toHaveBeenCalledWith('/out', undefined);
    });

    it('measures the build own files, or another directory, when told to', async () => {
      const measure = vi.fn(async () => 7);
      await registerJsBuild(
        base({ measureArtifactSize: measure, artifactFiles: ['/out/a.js'], artifactDir: '/other' }),
      );
      expect(measure).toHaveBeenCalledWith('/other', ['/out/a.js']);
    });

    it('a measurement that throws leaves the field out and still registers', async () => {
      const result = await registerJsBuild(
        base({
          measureArtifactSize: async () => {
            throw new Error('disk gone');
          },
        }),
      );
      expect(result).toMatchObject({ registered: true });
      expect(calls[0]?.payload).not.toHaveProperty('artifact_size');
    });

    it('omits the field when nothing was measured (never sends 0)', async () => {
      await registerJsBuild(base({ measureArtifactSize: async () => undefined }));
      expect(calls[0]?.payload).not.toHaveProperty('artifact_size');
    });

    it('measures the real files on disk by default, source maps excluded', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'bugsee-size-'));
      try {
        await writeFile(join(dir, 'a.js'), 'x'.repeat(100));
        await writeFile(join(dir, 'a.js.map'), 'm'.repeat(999));
        await registerJsBuild(base({ outDir: dir }));
        expect((calls[0]?.payload as { artifact_size?: number }).artifact_size).toBe(100);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  it('sends the JavaScript-build payload', async () => {
    await registerJsBuild(base());

    expect(calls[0]?.payload).toEqual({
      uuid: deriveBuildUuid([ID_A], {
        packageId: '@acme/web-app',
        version: '1.4.0',
        build: '42',
        configuration: 'production',
      }),
      format: 'js',
      package_id: '@acme/web-app',
      version: '1.4.0',
      build: '42',
      build_configuration: 'production',
      // Only what is known: no machine (the CLI said nothing), no build system (the bundler gave none).
      build_metadata: {
        plugin_version: ownPackageVersion(),
        build_sdk_version: `node ${process.versions.node}`,
      },
    });
  });

  it('names the format `js` — the artefact, not a runtime', async () => {
    // This one plugin registers browser bundles, SSR server bundles, edge workers, bundled Node
    // services and Electron's main process alike. `web` (its first name, briefly accepted by
    // bugsee-appserver#42) described only the first; the runtime lives on the application.
    await registerJsBuild(base());
    expect((calls[0]?.payload as { format: string }).format).toBe('js');
  });

  it('never puts the app token in the payload file or on argv', async () => {
    // The payload lands on disk in a temp directory; the token belongs in the child's environment.
    await registerJsBuild(base({ appToken: 'secret-token' }));

    expect(JSON.stringify(calls[0]?.payload)).not.toContain('secret-token');
    expect(calls[0]?.args).not.toContain('secret-token');
    expect(calls[0]?.options.token).toBe('secret-token');
  });

  it('forwards the endpoint the source-map upload uses', async () => {
    await registerJsBuild(base({ endpoint: 'https://apidev.bugsee.com' }));
    expect(calls[0]?.options.endpoint).toBe('https://apidev.bugsee.com');
  });

  it('carries the VCS metadata the plugin already collected', async () => {
    const vcs = { provider: 'github', commit_sha: 'a'.repeat(40), branch: 'main' };
    await registerJsBuild(base({ vcs }));
    expect((calls[0]?.payload as { vcs: unknown }).vcs).toEqual(vcs);
  });

  it('omits what it does not know rather than sending it empty', async () => {
    // Absence is how the backend tells "unknown" from "known empty".
    await registerJsBuild(
      base({ findPackageName: async () => undefined, bundler: { isProduction: true } }),
    );
    const payload = calls[0]?.payload as Record<string, unknown>;
    expect(payload).not.toHaveProperty('package_id');
    expect(payload).not.toHaveProperty('vcs');
    expect(payload).not.toHaveProperty('build_configuration');
  });

  it('omits an EMPTY configuration too — an empty NODE_ENV names nothing', async () => {
    await registerJsBuild(base({ bundler: { isProduction: true }, env: { NODE_ENV: '' } }));
    expect(calls[0]?.payload as Record<string, unknown>).not.toHaveProperty('build_configuration');
  });

  it('prefers an explicit package id over package.json', async () => {
    const findPackageName = vi.fn(async () => '@acme/web-app');
    await registerJsBuild(base({ packageId: 'com.acme.web', findPackageName }));
    expect((calls[0]?.payload as { package_id: string }).package_id).toBe('com.acme.web');
    expect(findPackageName).not.toHaveBeenCalled();
  });

  it('looks for package.json from the project root', async () => {
    const findPackageName = vi.fn(async () => 'x');
    await registerJsBuild(base({ projectRoot: '/proj/apps/site', findPackageName }));
    expect(findPackageName).toHaveBeenCalledWith('/proj/apps/site');
  });

  it('reads the debug-ids from the output directory', async () => {
    const collectDebugIds = vi.fn(async () => [ID_A]);
    await registerJsBuild(base({ outDir: '/out/dist', collectDebugIds }));
    expect(collectDebugIds).toHaveBeenCalledWith('/out/dist');
  });

  it('falls back to NODE_ENV as the configuration when the bundler names none', async () => {
    await registerJsBuild(base({ bundler: {}, env: { NODE_ENV: 'production' } }));
    expect((calls[0]?.payload as { build_configuration: string }).build_configuration).toBe(
      'production',
    );
  });

  describe('build timings', () => {
    it('sends the summary in build_metadata and the sidecar through --timings', async () => {
      let sidecar: unknown;
      const inner = recordingRun() as NonNullable<RegisterJsBuildOptions['run']>;
      const run = vi.fn(async (args: string[], options: RunBugseeCliOptions) => {
        const at = args.indexOf('--timings');
        sidecar =
          at === -1 ? undefined : JSON.parse(await readFile(args[at + 1] as string, 'utf8'));
        return inner(args, options);
      }) as unknown as RegisterJsBuildOptions['run'];
      const result = await registerJsBuild(base({ run, timings: phases }));

      const args = calls[0]?.args as string[];
      expect(args.slice(0, 2)).toEqual(['upload', 'build']);
      expect(args.indexOf('--timings')).toBeGreaterThan(args.indexOf('--payload-json'));
      expect(calls[0]?.payload).toMatchObject({
        build_metadata: {
          timings: {
            transform_ms: 400,
            emit_ms: 50,
            // up to the upload's start, not its end (the appserver's definition)
            total_ms: 450,
            top_tasks: [
              { name: 'build:transform', duration_ms: 400 },
              { name: 'build:write', duration_ms: 50 },
            ],
          },
        },
      });
      expect(sidecar).toEqual({
        schema_version: 1,
        build_started_at_ms: 1000,
        wall_clock_ms: 550,
        tasks: [
          { path: 'build:transform', category: 'transform', start_ms: 0, end_ms: 400 },
          { path: 'build:write', category: 'emit', start_ms: 400, end_ms: 450 },
          { path: 'bugsee:sourcemaps', category: 'bugsee', start_ms: 450, end_ms: 550 },
        ],
      });
      expect(result).toMatchObject({
        registered: true,
        payload: { build_metadata: { timings: { total_ms: 450 } } },
      });
    });

    it('puts the timings INTO build_metadata next to the provenance fields, as one object', async () => {
      await registerJsBuild(base({ timings: phases }));
      const metadata = (calls[0]?.payload as { build_metadata: Record<string, unknown> })
        .build_metadata;
      expect(metadata.plugin_version).toEqual(expect.any(String));
      expect(metadata.timings).toMatchObject({ total_ms: 450 });
    });

    it('keeps --timings alongside --dry-run, and sends nothing extra without timings', async () => {
      await registerJsBuild(base({ dryRun: true, timings: phases }));
      await registerJsBuild(base());
      expect(calls[0]?.args).toContain('--dry-run');
      expect(calls[0]?.args).toContain('--timings');
      expect(calls[1]?.args).not.toContain('--timings');
      expect(calls[1]?.payload).not.toHaveProperty('build_metadata.timings');
    });

    it('sends nothing when only the plugin own phases were observed', async () => {
      await registerJsBuild(base({ timings: [phases[2] as TimedTask] }));
      expect(calls[0]?.args).not.toContain('--timings');
      expect(calls[0]?.payload).not.toHaveProperty('build_metadata.timings');
    });

    describe('a sidecar that fails AFTER the build registered', () => {
      const registeredThenFailed = (): RegisterJsBuildOptions['run'] =>
        vi.fn(async () => {
          throw new BugseeCliError(
            'bugsee-cli exited 20',
            20,
            'INFO bugsee_cli::upload::build: build registered build_id=b1\nERROR upload failed: 503',
          );
        });

      it('is a notice, not a failed registration, and never a failOnError throw', async () => {
        const notices: string[] = [];
        const onError = vi.fn();
        const run = registeredThenFailed();
        const result = await registerJsBuild(
          base({
            run,
            timings: phases,
            failOnError: true,
            onError,
            onNotice: (m) => notices.push(m),
          }),
        );
        expect(result).toMatchObject({ registered: true });
        expect(onError).not.toHaveBeenCalled();
        // never re-registered (the run is also used for the machine label, so count the registrations)
        expect(
          (run as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0][0] === 'upload'),
        ).toHaveLength(1);
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatch(/registered, but its sidecar upload failed/);
        // the CLI's own words say why
        expect(notices[0]).toContain('ERROR upload failed: 503');
      });

      it('asks the CLI to log the registration line, only when a sidecar rides along', async () => {
        await registerJsBuild(base({ timings: phases }));
        await registerJsBuild(base());
        expect(calls[0]?.options).toMatchObject({ logRegistration: true });
        expect(calls[1]?.options).not.toHaveProperty('logRegistration');
      });

      it('warns on the console without onNotice', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
          await registerJsBuild(base({ run: registeredThenFailed(), timings: phases }));
          expect(String(warn.mock.calls[0]?.[0])).toMatch(/^\[bugsee\] the build was registered/);
        } finally {
          warn.mockRestore();
        }
      });

      it('a failure with no registration line is still a failed registration', async () => {
        const onError = vi.fn();
        const run = vi.fn(async () => {
          throw new BugseeCliError('bugsee-cli exited 20', 20, 'ERROR registration POST: 503');
        }) as unknown as RegisterJsBuildOptions['run'];
        expect(await registerJsBuild(base({ run, timings: phases, onError }))).toEqual({
          registered: false,
          reason: 'failed',
        });
        expect(onError).toHaveBeenCalledOnce();
      });

      it('a non-CLI error is never mistaken for one, whatever it says', async () => {
        const run = vi.fn(async () => {
          throw new Error('build registered');
        }) as unknown as RegisterJsBuildOptions['run'];
        expect(await registerJsBuild(base({ run, timings: phases, onError: vi.fn() }))).toEqual({
          registered: false,
          reason: 'failed',
        });
      });

      it('without a sidecar even the registration line does not excuse a failure', async () => {
        const result = await registerJsBuild(
          base({ run: registeredThenFailed(), onError: vi.fn() }),
        );
        expect(result).toEqual({ registered: false, reason: 'failed' });
      });
    });

    it('does not leave the sidecar behind', async () => {
      let path = '';
      const run = vi.fn(async (args: string[]) => {
        path = args[args.indexOf('--timings') + 1] as string;
        return { code: 0, stdout: '', stderr: '' };
      }) as unknown as RegisterJsBuildOptions['run'];
      await registerJsBuild(base({ run, timings: phases }));
      await expect(readFile(path, 'utf8')).rejects.toThrow();
    });
  });

  it('passes --dry-run through, and reports it', async () => {
    const result = await registerJsBuild(base({ dryRun: true }));
    expect(calls[0]?.args).toContain('--dry-run');
    expect(result).toMatchObject({ registered: true, dryRun: true });
  });

  it('skips a non-release build without touching the CLI', async () => {
    const run = recordingRun();
    const collectDebugIds = vi.fn(async () => [ID_A]);
    const result = await registerJsBuild(
      base({ bundler: { isProduction: false }, run, collectDebugIds }),
    );
    expect(result).toEqual({ registered: false, reason: 'not-release' });
    expect(run).not.toHaveBeenCalled();
    // Nothing else is done either: a skipped registration reads no files at all.
    expect(collectDebugIds).not.toHaveBeenCalled();
  });

  it('skips entirely when disabled', async () => {
    const run = recordingRun();
    expect(await registerJsBuild(base({ setting: false, run }))).toEqual({
      registered: false,
      reason: 'disabled',
    });
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses an empty token outright, like the source-map upload', async () => {
    await expect(registerJsBuild(base({ appToken: '' }))).rejects.toThrow(/appToken/);
  });

  describe('the dependency list (bugsee-cli upload build --deps)', () => {
    const sidecar: DependenciesPayload['sidecar'] = {
      schema_version: 1,
      truncated: false,
      collection_config: { scope: 'runtime', include_selected_reason: false, max_count: 5000 },
      dependencies: [
        {
          id: 'library::debug',
          group: '',
          name: 'debug',
          version: '4.3.4',
          direct: true,
          type: 'library',
          ecosystem: 'npm',
        },
      ],
    };
    const summary: DependenciesPayload['summary'] = {
      total: 1,
      direct: 1,
      transitive: 0,
      by_type: { library: 1, project: 0, file: 0 },
      truncated: false,
      collected_at: '2026-01-01T00:00:00.000Z',
      collection_config: sidecar.collection_config,
    };
    const settings = { enabled: true, scope: 'runtime', maxCount: 5000 } as const;
    const collected = () => async () => ({
      collected: true as const,
      lockfile: '/proj/yarn.lock',
      payload: { sidecar, summary },
    });

    /** A `run` that also reads the `--deps` file while the CLI would. */
    const depsRun = (): RegisterJsBuildOptions['run'] =>
      vi.fn(async (args: string[], options: RunBugseeCliOptions) => {
        const at = args.indexOf('--deps');
        const deps =
          at === -1 ? undefined : JSON.parse(await readFile(args[at + 1] as string, 'utf8'));
        const payload = JSON.parse(
          await readFile(args[args.indexOf('--payload-json') + 1] as string, 'utf8'),
        );
        calls.push({
          args,
          options,
          payload: { payload, deps, depsPath: at === -1 ? undefined : args[at + 1] },
        });
        return { code: 0, stdout: '', stderr: '' };
      });

    it('ships the sidecar with --deps and the summary inline in the registration payload', async () => {
      const collectDependencies = vi.fn(collected());
      const result = await registerJsBuild(
        base({
          run: depsRun(),
          dependencies: settings,
          collectDependencies,
          packageManagerAgent: 'pnpm/9.0.0',
        }),
      );
      expect(calls).toHaveLength(1);
      const { args, payload } = calls[0] as Call & {
        payload: { payload: Record<string, unknown>; deps: unknown };
      };
      expect(args.slice(0, 4)).toEqual(['upload', 'build', '--payload-json', expect.any(String)]);
      expect(args[5]).toBe('--deps');
      expect(payload.deps).toEqual(sidecar);
      expect(payload.payload.dependencies_summary).toEqual(summary);
      expect(payload.payload.format).toBe('js');
      expect(result).toMatchObject({
        registered: true,
        payload: { dependencies_summary: summary },
      });
      expect(collectDependencies).toHaveBeenCalledWith({
        from: '/proj',
        scope: 'runtime',
        maxCount: 5000,
        env: { npm_config_user_agent: 'pnpm/9.0.0' },
      });
    });

    it('carries --deps together with --dry-run, and removes the sidecar afterwards', async () => {
      await registerJsBuild(
        base({
          run: depsRun(),
          dependencies: settings,
          collectDependencies: collected(),
          dryRun: true,
        }),
      );
      const { args, payload } = calls[0] as Call & { payload: { depsPath: string } };
      expect(args).toContain('--dry-run');
      expect(args).toContain('--deps');
      await expect(readFile(payload.depsPath)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    describe('which directory owns the dependency list (#420)', () => {
      const run = async (over: Partial<RegisterJsBuildOptions>) => {
        const onNotice = vi.fn();
        const collectDependencies = vi.fn(collected());
        await registerJsBuild(
          base({ run: depsRun(), dependencies: settings, onNotice, collectDependencies, ...over }),
        );
        return { onNotice, collectDependencies };
      };
      const names: Record<string, string | undefined> = {
        '/proj': 'root-pkg',
        '/proj/apps/web': 'web-app',
        '/proj/apps/other': 'root-pkg',
      };
      const lookup = async (from: string) => names[from];

      it('starts the list at the bundler root, the package id stays on projectRoot, and one notice says so', async () => {
        const { onNotice, collectDependencies } = await run({
          dependenciesRoot: '/proj/apps/web',
          findPackageName: lookup,
        });
        expect(collectDependencies).toHaveBeenCalledWith(
          expect.objectContaining({ from: '/proj/apps/web' }),
        );
        expect((calls[0]?.payload as { payload: { package_id: string } }).payload.package_id).toBe(
          'root-pkg',
        );
        expect(onNotice).toHaveBeenCalledTimes(1);
        expect(onNotice).toHaveBeenCalledWith(
          expect.stringContaining(
            'registered as package "root-pkg" (found from `projectRoot`), but its dependency list is read from package "web-app"',
          ),
        );
      });

      it('names a missing package as such', async () => {
        const { onNotice } = await run({
          dependenciesRoot: '/proj/apps/web',
          findPackageName: async (from) => (from === '/proj' ? undefined : 'web-app'),
        });
        expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('as no named package'));
      });

      it('is silent when both start points resolve to the same package', async () => {
        const { onNotice, collectDependencies } = await run({
          dependenciesRoot: '/proj/apps/other',
          findPackageName: lookup,
        });
        expect(collectDependencies).toHaveBeenCalledWith(
          expect.objectContaining({ from: '/proj/apps/other' }),
        );
        expect(onNotice).not.toHaveBeenCalled();
      });

      it('is silent, and does no lookup, when the roots are the same or a user-set packageId names the build', async () => {
        const findPackageName = vi.fn(lookup);
        const same = await run({ dependenciesRoot: '/proj', findPackageName });
        expect(findPackageName.mock.calls).toEqual([['/proj']]); // the id lookup only
        findPackageName.mockClear();
        const explicit = await run({
          dependenciesRoot: '/proj/apps/web',
          packageId: 'root-pkg',
          packageIdFixed: true,
          findPackageName,
        });
        expect(same.onNotice).not.toHaveBeenCalled();
        expect(explicit.onNotice).not.toHaveBeenCalled();
        expect(findPackageName).not.toHaveBeenCalled(); // not even the id lookup: it is fixed
      });

      it('a projectRoot lookup that fails in the notice check never costs the list', async () => {
        let calls = 0;
        const { onNotice, collectDependencies } = await run({
          dependenciesRoot: '/proj/apps/web',
          findPackageName: async () => {
            calls += 1;
            if (calls === 1) return 'root-pkg'; // the id lookup
            throw new Error('gone');
          },
        });
        expect(collectDependencies).toHaveBeenCalled();
        expect(onNotice).not.toHaveBeenCalled();
      });

      it('hands the collector the old start as the fallback, and names the package it actually used', async () => {
        const inner = await collected()();
        // The collector kept the old start (the bundler only reported the cwd): that is the id's package.
        const collectDependencies = vi.fn(async (_input: unknown) => ({
          ...inner,
          packageDir: '/proj',
        }));
        const { onNotice } = await run({
          dependenciesRoot: '/proj/apps/web',
          findPackageName: lookup,
          collectDependencies,
        });
        expect(collectDependencies).toHaveBeenCalledWith(
          expect.objectContaining({ from: '/proj/apps/web', fallbackFrom: '/proj' }),
        );
        expect(onNotice).not.toHaveBeenCalled();
      });

      it('falls back to projectRoot when the bundler reported no root', async () => {
        const { collectDependencies } = await run({});
        expect(collectDependencies).toHaveBeenCalledWith(
          expect.objectContaining({ from: '/proj' }),
        );
      });

      it('a lookup that throws counts as no package', async () => {
        const { onNotice } = await run({
          dependenciesRoot: '/proj/apps/web',
          findPackageName: async (from) => {
            if (from === '/proj') return 'root-pkg';
            throw new Error('gone');
          },
        });
        expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('no named package'));
      });
    });

    it('does not collect at all when disabled, or when no settings are given', async () => {
      const collectDependencies = vi.fn(collected());
      await registerJsBuild(
        base({ dependencies: { ...settings, enabled: false }, collectDependencies }),
      );
      await registerJsBuild(base({ collectDependencies }));
      expect(collectDependencies).not.toHaveBeenCalled();
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call.args).not.toContain('--deps');
        expect(call.payload).not.toHaveProperty('dependencies_summary');
      }
    });

    it('a list that cannot be produced is a notice, and the build is still registered without it', async () => {
      const onNotice = vi.fn();
      const result = await registerJsBuild(
        base({
          dependencies: settings,
          onNotice,
          collectDependencies: async () => ({ collected: false, reason: 'no lockfile found' }),
        }),
      );
      expect(onNotice).toHaveBeenCalledWith('dependency list skipped: no lockfile found');
      expect(calls[0]?.args).not.toContain('--deps');
      expect(calls[0]?.payload).not.toHaveProperty('dependencies_summary');
      expect(result).toMatchObject({ registered: true });
    });

    it('relays what the collector warns about, and still sends the list', async () => {
      const onNotice = vi.fn();
      const inner = await collected()();
      await registerJsBuild(
        base({
          run: depsRun(),
          dependencies: settings,
          onNotice,
          collectDependencies: async () => ({ ...inner, warnings: ['several lockfiles found'] }),
        }),
      );
      expect(onNotice).toHaveBeenCalledWith('dependency list: several lockfiles found');
      expect(calls[0]?.args).toContain('--deps');
    });

    it('a throwing onNotice cannot turn a skipped list into a failed registration', async () => {
      const result = await registerJsBuild(
        base({
          dependencies: settings,
          onNotice: () => {
            throw new Error('sink');
          },
          collectDependencies: async () => ({ collected: false, reason: 'r' }),
        }),
      );
      expect(result).toMatchObject({ registered: true });
    });

    it('a list whose payload cannot be prepared is skipped, and the build is still registered', async () => {
      const onNotice = vi.fn();
      const inner = await collected()();
      const result = await registerJsBuild(
        base({
          dependencies: settings,
          onNotice,
          // JSON cannot hold a BigInt: preparing the registration payload throws
          collectDependencies: async () => ({
            ...inner,
            payload: {
              ...inner.payload,
              summary: { ...inner.payload.summary, total: 1n as never },
            },
          }),
        }),
      );
      expect(String(onNotice.mock.calls[0]?.[0])).toMatch(/^dependency list skipped: TypeError/);
      expect(calls[0]?.args).not.toContain('--deps');
      expect(result).toMatchObject({ registered: true });
    });

    it('a collector that throws is contained the same way', async () => {
      const onNotice = vi.fn();
      const result = await registerJsBuild(
        base({
          dependencies: settings,
          onNotice,
          collectDependencies: async () => {
            throw new Error('EMFILE');
          },
        }),
      );
      expect(String(onNotice.mock.calls[0]?.[0])).toMatch(
        /^dependency list skipped: Error: EMFILE/,
      );
      expect(result).toMatchObject({ registered: true });
      expect(calls).toHaveLength(1);
    });

    it('with no onNotice the notice is a console warning naming the plugin', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await registerJsBuild(
          base({
            dependencies: settings,
            collectDependencies: async () => ({ collected: false, reason: 'nope' }),
          }),
        );
        expect(warn).toHaveBeenCalledWith('[bugsee] dependency list skipped: nope');
      } finally {
        warn.mockRestore();
      }
    });

    describe('a bugsee-cli older than --deps (an explicit BUGSEE_CLI_PATH)', () => {
      it('registers the build without the list, once, and says to update', async () => {
        const seen: string[][] = [];
        const payloads: unknown[] = [];
        const run: RegisterJsBuildOptions['run'] = async (args) => {
          if (args[0] === 'build-env') {
            return { code: 0, stdout: '', stderr: '' };
          }
          seen.push(args);
          payloads.push(
            JSON.parse(await readFile(args[args.indexOf('--payload-json') + 1] as string, 'utf8')),
          );
          if (args.includes('--deps')) {
            throw new BugseeCliError(
              'bugsee-cli upload build --deps /x failed (exit 2)',
              2,
              "error: unexpected argument '--deps' found",
            );
          }
          return { code: 0, stdout: '', stderr: '' };
        };
        const onNotice = vi.fn();
        const result = await registerJsBuild(
          base({ run, dependencies: settings, collectDependencies: collected(), onNotice }),
        );
        expect(seen).toHaveLength(2);
        expect(seen[0]).toContain('--deps');
        expect(seen[1]).not.toContain('--deps');
        // the retry's payload no longer promises a list the CLI will not send
        expect(payloads[0]).toHaveProperty('dependencies_summary');
        expect(payloads[1]).not.toHaveProperty('dependencies_summary');
        expect(String(onNotice.mock.calls[0]?.[0])).toMatch(
          /does not support --deps.*Update @bugsee\/cli/,
        );
        expect(result).toMatchObject({ registered: true });
        expect(result.registered && result.payload).not.toHaveProperty('dependencies_summary');
      });

      const REGISTERED = 'INFO build registered id=1\nERROR PUT failed: 503';
      const guard = async (
        args: string[],
      ): Promise<{ code: number; stdout: string; stderr: string } | undefined> =>
        args[0] === 'build-env' ? { code: 0, stdout: '', stderr: '' } : undefined;

      it('a list upload that failed AFTER the build registered is a notice: one upload, never a second registration', async () => {
        const seen: string[][] = [];
        const run: RegisterJsBuildOptions['run'] = async (args) => {
          const probe = await guard(args);
          if (probe !== undefined) {
            return probe;
          }
          seen.push(args);
          throw new BugseeCliError(
            'bugsee-cli upload build --deps /x failed (exit 30)',
            30,
            REGISTERED,
          );
        };
        const onNotice = vi.fn();
        const result = await registerJsBuild(
          base({ run, dependencies: settings, collectDependencies: collected(), onNotice }),
        );
        expect(seen).toHaveLength(1);
        expect(seen[0]).toContain('--deps');
        expect(String(onNotice.mock.calls[0]?.[0])).toMatch(
          /registered, but its sidecar upload failed.*PUT failed: 503/,
        );
        expect(result).toMatchObject({ registered: true });
        expect((result as { payload: object }).payload).toHaveProperty('dependencies_summary');
      });

      it('a throwing onNotice does not cost the registration after a failed list upload', async () => {
        const seen: string[][] = [];
        const run: RegisterJsBuildOptions['run'] = async (args) => {
          const probe = await guard(args);
          if (probe !== undefined) {
            return probe;
          }
          seen.push(args);
          throw new BugseeCliError('failed (exit 30)', 30, REGISTERED);
        };
        const result = await registerJsBuild(
          base({
            run,
            dependencies: settings,
            collectDependencies: collected(),
            onNotice: () => {
              throw new Error('sink');
            },
          }),
        );
        expect(seen).toHaveLength(1);
        expect(result).toMatchObject({ registered: true });
      });

      it('a failure WITHOUT the registration line is a failed registration: reported, never retried (no double POST)', async () => {
        const run = vi.fn(async (args: string[]) => {
          const probe = await guard(args);
          if (probe !== undefined) {
            return probe;
          }
          throw new BugseeCliError(
            'bugsee-cli upload build failed (exit 30)',
            30,
            'server said no',
          );
        });
        const onError = vi.fn();
        const result = await registerJsBuild(
          base({
            run,
            dependencies: settings,
            collectDependencies: collected(),
            onError,
            onNotice: () => undefined,
          }),
        );
        expect(run.mock.calls.filter(([args]) => args[0] !== 'build-env')).toHaveLength(1);
        expect(String(onError.mock.calls[0]?.[0])).toMatch(/failed \(exit 30\)/);
        expect(result).toEqual({ registered: false, reason: 'failed' });
      });

      it('an older CLI that rejects --deps is retried without it, keeping the timings sidecar', async () => {
        const seen: string[][] = [];
        const run: RegisterJsBuildOptions['run'] = async (args) => {
          const probe = await guard(args);
          if (probe !== undefined) {
            return probe;
          }
          seen.push(args);
          if (args.includes('--deps')) {
            throw new BugseeCliError(
              'failed (exit 2)',
              2,
              "error: unexpected argument '--deps' found",
            );
          }
          return { code: 0, stdout: '', stderr: '' };
        };
        const result = await registerJsBuild(
          base({
            run,
            dependencies: settings,
            collectDependencies: collected(),
            onNotice: () => undefined,
            timings: phases,
          }),
        );
        expect(seen.map((args) => [args.includes('--timings'), args.includes('--deps')])).toEqual([
          [true, true],
          [true, false],
        ]);
        expect(result).toMatchObject({ registered: true });
        expect((result as { payload: object }).payload).not.toHaveProperty('dependencies_summary');
      });

      it('after the retry without --deps, a failed timings sidecar is a notice and a failed registration is reported', async () => {
        const mk = (stderr: string) => {
          const seen: string[][] = [];
          const run: RegisterJsBuildOptions['run'] = async (args) => {
            const probe = await guard(args);
            if (probe !== undefined) {
              return probe;
            }
            seen.push(args);
            throw new BugseeCliError(
              'failed',
              2,
              args.includes('--deps') ? "error: unexpected argument '--deps' found" : stderr,
            );
          };
          return { run, seen };
        };
        const onNotice = vi.fn();
        const a = mk(REGISTERED);
        expect(
          await registerJsBuild(
            base({
              run: a.run,
              dependencies: settings,
              collectDependencies: collected(),
              onNotice,
              timings: phases,
            }),
          ),
        ).toMatchObject({ registered: true });
        expect(onNotice).toHaveBeenCalledTimes(2); // not supported, then the failed timings sidecar
        const b = mk('nope');
        expect(
          await registerJsBuild(
            base({
              run: b.run,
              dependencies: settings,
              collectDependencies: collected(),
              onNotice,
              onError: () => undefined,
              timings: phases,
            }),
          ),
        ).toEqual({ registered: false, reason: 'failed' });
        // no timings sidecar: the retry's registration line cannot excuse a failure
        const c = mk(REGISTERED);
        expect(
          await registerJsBuild(
            base({
              run: c.run,
              dependencies: settings,
              collectDependencies: collected(),
              onNotice,
              onError: () => undefined,
            }),
          ),
        ).toEqual({ registered: false, reason: 'failed' });
      });

      it('a timeout is not retried: it would only double the wait', async () => {
        const run = vi.fn(async (args: string[]) => {
          if (args[0] === 'build-env') {
            return { code: 0, stdout: '', stderr: '' };
          }
          throw new Error('bugsee-cli upload build --deps /x timed out after 120000ms');
        });
        const result = await registerJsBuild(
          base({
            run,
            dependencies: settings,
            collectDependencies: collected(),
            onError: () => undefined,
          }),
        );
        expect(run.mock.calls.filter(([args]) => args[0] !== 'build-env')).toHaveLength(1);
        expect(result).toEqual({ registered: false, reason: 'failed' });
      });
    });
  });

  describe('a failure (never fails the build by default)', () => {
    const failingRun = (): RegisterJsBuildOptions['run'] =>
      vi.fn(async () => {
        throw new Error('bugsee-cli exited 30: server said no');
      });

    it('is reported and contained', async () => {
      const onError = vi.fn();
      const result = await registerJsBuild(base({ run: failingRun(), onError }));
      expect(result).toEqual({ registered: false, reason: 'failed' });
      expect(onError).toHaveBeenCalledOnce();
      expect(String(onError.mock.calls[0]?.[0])).toMatch(/server said no/);
    });

    it('rethrows under failOnError', async () => {
      await expect(registerJsBuild(base({ run: failingRun(), failOnError: true }))).rejects.toThrow(
        /server said no/,
      );
    });

    it('warns on the console, naming the step, when no handler is given', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await registerJsBuild(base({ run: failingRun() }));
        expect(warn).toHaveBeenCalledOnce();
        // Distinct from the source-map upload's own message, so the log says WHICH step failed.
        expect(String(warn.mock.calls[0]?.[0])).toMatch(/\[bugsee\] build registration skipped/);
      } finally {
        warn.mockRestore();
      }
    });

    it('is contained even when collecting context throws', async () => {
      const onError = vi.fn();
      const result = await registerJsBuild(
        base({
          collectDebugIds: async () => {
            throw new Error('EACCES');
          },
          onError,
        }),
      );
      expect(result).toEqual({ registered: false, reason: 'failed' });
      expect(onError).toHaveBeenCalledOnce();
    });
  });

  it('removes the payload file afterwards, on success and on failure', async () => {
    const seen: string[] = [];
    const run: RegisterJsBuildOptions['run'] = async (args) => {
      if (args[0] === 'build-env') {
        return { code: 0, stdout: '', stderr: '' };
      }
      seen.push(args[args.indexOf('--payload-json') + 1] as string);
      if (seen.length === 2) {
        throw new Error('boom');
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    await registerJsBuild(base({ run }));
    await registerJsBuild(base({ run, onError: () => undefined }));

    expect(seen).toHaveLength(2);
    for (const path of seen) {
      await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  describe('size check (#405)', () => {
    const baseline = {
      kind: 'baseline',
      baseline: { artifactSize: 1000, version: '1.3.0', build: '41' },
    } as const;
    const sizeBase = (over: Partial<RegisterJsBuildOptions> = {}): RegisterJsBuildOptions =>
      base({
        measureArtifactSize: async () => 1100,
        sizeCheck: { enabled: true, warningPercent: 5, failPercent: 20 },
        fetchBaseline: vi.fn(async () => baseline),
        onNotice: vi.fn(),
        ...over,
      });

    it('does nothing at all when off: no lookup, no notice, no field', async () => {
      const fetchBaseline = vi.fn(async () => baseline);
      const onNotice = vi.fn();
      const result = await registerJsBuild(
        sizeBase({ sizeCheck: { enabled: false, failPercent: 1 }, fetchBaseline, onNotice }),
      );
      expect(fetchBaseline).not.toHaveBeenCalled();
      expect(onNotice).not.toHaveBeenCalled();
      expect(result).not.toHaveProperty('sizeCheck');
      expect(calls).toHaveLength(1);
    });

    it('does nothing when no sizeCheck is given', async () => {
      const result = await registerJsBuild(base());
      expect(result).not.toHaveProperty('sizeCheck');
    });

    it('looks up the lineup it registers, with the endpoint and token', async () => {
      const fetchBaseline = vi.fn(async () => baseline);
      await registerJsBuild(sizeBase({ fetchBaseline, endpoint: 'https://api.x.test' }));
      expect(fetchBaseline).toHaveBeenCalledWith('https://api.x.test', 'tok', {
        packageId: '@acme/web-app',
        buildConfiguration: 'production',
        excludeUuid: expect.any(String),
      });
    });

    it('excludes the very uuid it registers from the baseline lookup', async () => {
      const fetchBaseline = vi.fn(async () => baseline);
      await registerJsBuild(sizeBase({ fetchBaseline }));
      const lineup = (
        fetchBaseline.mock.calls[0] as unknown as [unknown, unknown, { excludeUuid: string }]
      )[2];
      expect(lineup.excludeUuid).not.toBe('');
      expect(lineup.excludeUuid).toBe((calls[0]?.payload as { uuid: string }).uuid);
    });

    it('looks the baseline up BEFORE registering, so a build is never its own baseline', async () => {
      const order: string[] = [];
      await registerJsBuild(
        sizeBase({
          fetchBaseline: async () => {
            order.push('baseline');
            return baseline;
          },
          run: async (args) => {
            // The CLI also answers the build_metadata machine label; only `upload build` is the registration.
            if (args[0] === 'upload' && args[1] === 'build') {
              order.push('register');
            }
            return { code: 0, stdout: '', stderr: '' };
          },
        }),
      );
      expect(order).toEqual(['baseline', 'register']);
    });

    it('looks the baseline up at the collector the CLI registers with: the option, else the process BUGSEE_ENDPOINT', async () => {
      const seen: Array<string | undefined> = [];
      const fetchBaseline = async (endpoint: string | undefined) => {
        seen.push(endpoint);
        return baseline;
      };
      const saved = process.env.BUGSEE_ENDPOINT;
      try {
        // `env` is the NODE_ENV input; the CLI inherits `process.env`, so that is where the variable is read.
        process.env.BUGSEE_ENDPOINT = 'https://env.test';
        await registerJsBuild(sizeBase({ fetchBaseline, endpoint: 'https://opt.test' }));
        await registerJsBuild(sizeBase({ fetchBaseline, endpoint: undefined }));
        delete process.env.BUGSEE_ENDPOINT;
        await registerJsBuild(sizeBase({ fetchBaseline, endpoint: undefined }));
      } finally {
        if (saved === undefined) {
          delete process.env.BUGSEE_ENDPOINT;
        } else {
          process.env.BUGSEE_ENDPOINT = saved;
        }
      }
      expect(seen).toEqual(['https://opt.test', 'https://env.test', undefined]);
    });

    describe('the verdict is still given when a sidecar failed after the build registered', () => {
      const REGISTERED_THEN_503 = 'INFO build registered id=1\nERROR PUT failed: 503';
      const collection = {
        schema_version: 1,
        truncated: false,
        collection_config: { scope: 'runtime', include_selected_reason: false, max_count: 5000 },
      } as const;
      const deps = {
        dependencies: { enabled: true, scope: 'runtime', maxCount: 5000 } as const,
        collectDependencies: async () => ({
          collected: true as const,
          lockfile: '/proj/yarn.lock',
          payload: {
            sidecar: { ...collection, dependencies: [] },
            summary: {
              total: 0,
              direct: 0,
              transitive: 0,
              by_type: { library: 0, project: 0, file: 0 },
              truncated: false,
              collected_at: '2026-01-01T00:00:00.000Z',
              collection_config: collection.collection_config,
            },
          },
        }),
      };
      const probe = (args: string[]) =>
        args[0] === 'build-env' ? { code: 0, stdout: '', stderr: '' } : undefined;

      it('a FAIL still rejects after a timings upload that failed once registered', async () => {
        const run: RegisterJsBuildOptions['run'] = async (args) => {
          const answered = probe(args);
          if (answered !== undefined) {
            return answered;
          }
          throw new BugseeCliError('failed (exit 30)', 30, REGISTERED_THEN_503);
        };
        await expect(
          registerJsBuild(
            sizeBase({ run, timings: phases, measureArtifactSize: async () => 1300 }),
          ),
        ).rejects.toBeInstanceOf(SizeCheckError);
      });

      it('a WARN is still printed', async () => {
        const run: RegisterJsBuildOptions['run'] = async (args) => {
          const answered = probe(args);
          if (answered !== undefined) {
            return answered;
          }
          throw new BugseeCliError('failed (exit 30)', 30, REGISTERED_THEN_503);
        };
        const onNotice = vi.fn();
        const result = await registerJsBuild(
          sizeBase({ run, timings: phases, onNotice, measureArtifactSize: async () => 1100 }),
        );
        expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('exceeds warning threshold'));
        expect(result).toMatchObject({ registered: true, sizeCheck: { status: 'warn' } });
      });

      it('after the retry without --deps (an older CLI), a FAIL still rejects', async () => {
        const run: RegisterJsBuildOptions['run'] = async (args) => {
          const answered = probe(args);
          if (answered !== undefined) {
            return answered;
          }
          if (args.includes('--deps')) {
            throw new BugseeCliError(
              'failed (exit 2)',
              2,
              "error: unexpected argument '--deps' found",
            );
          }
          return { code: 0, stdout: '', stderr: '' };
        };
        await expect(
          registerJsBuild(sizeBase({ run, ...deps, measureArtifactSize: async () => 1300 })),
        ).rejects.toBeInstanceOf(SizeCheckError);
      });

      it('after the retry whose own sidecar failed once registered, a FAIL still rejects', async () => {
        const run: RegisterJsBuildOptions['run'] = async (args) => {
          const answered = probe(args);
          if (answered !== undefined) {
            return answered;
          }
          if (args.includes('--deps')) {
            throw new BugseeCliError(
              'failed (exit 2)',
              2,
              "error: unexpected argument '--deps' found",
            );
          }
          throw new BugseeCliError('failed (exit 30)', 30, REGISTERED_THEN_503);
        };
        await expect(
          registerJsBuild(
            sizeBase({ run, ...deps, timings: phases, measureArtifactSize: async () => 1300 }),
          ),
        ).rejects.toBeInstanceOf(SizeCheckError);
      });
    });

    it('a pass is silent and reports the measurement', async () => {
      const onNotice = vi.fn();
      const result = await registerJsBuild(
        sizeBase({ measureArtifactSize: async () => 1010, onNotice }),
      );
      expect(onNotice).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        registered: true,
        sizeCheck: { status: 'pass', message: expect.stringContaining('1000 B → 1010 B') },
      });
    });

    it('a warn prints the message once and the build still registers', async () => {
      const onNotice = vi.fn();
      const result = await registerJsBuild(
        sizeBase({ measureArtifactSize: async () => 1100, onNotice }),
      );
      expect(onNotice).toHaveBeenCalledTimes(1);
      expect(onNotice).toHaveBeenCalledWith(
        'Bugsee size check: 1000 B → 1.1 KB (+10%, +100 B) vs version 1.3.0 (41) — exceeds warning threshold 5%',
      );
      expect(result).toMatchObject({ registered: true, sizeCheck: { status: 'warn' } });
      expect(calls).toHaveLength(1);
    });

    it('a fail rejects with the message — AFTER registering, and without failOnError', async () => {
      const failure = registerJsBuild(sizeBase({ measureArtifactSize: async () => 1300 }));
      await expect(failure).rejects.toBeInstanceOf(SizeCheckError);
      await expect(failure).rejects.toThrow(
        'Bugsee size check: 1000 B → 1.3 KB (+30%, +300 B) vs version 1.3.0 (41) — exceeds fail threshold 20%',
      );
      // The build exists on the dashboard: the gate fails the BUILD, it does not hide the build.
      expect(calls).toHaveLength(1);
    });

    it('with failOnError, a FAIL verdict outranks the registration error, and a pass lets that error through', async () => {
      const run = async () => {
        throw new Error('cli down');
      };
      await expect(
        registerJsBuild(
          sizeBase({ failOnError: true, measureArtifactSize: async () => 1300, run }),
        ),
      ).rejects.toBeInstanceOf(SizeCheckError);
      await expect(
        registerJsBuild(
          sizeBase({ failOnError: true, measureArtifactSize: async () => 1010, run }),
        ),
      ).rejects.toThrow('cli down');
    });

    it('with failOnError, a malformed baseline body (the server was reached) is a notice and a skip, not a failure', async () => {
      const onNotice = vi.fn();
      const result = await registerJsBuild(
        sizeBase({
          failOnError: true,
          onNotice,
          fetchBaseline: async () => ({ kind: 'error', error: 'bad body', malformed: true }),
        }),
      );
      expect(result).toMatchObject({
        registered: true,
        sizeCheck: { status: 'skipped', reason: 'lookup-failed' },
      });
      expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('bad body'));
    });

    it('with failOnError, a failed lookup does not replace a failed registration error', async () => {
      await expect(
        registerJsBuild(
          sizeBase({
            failOnError: true,
            fetchBaseline: async () => ({ kind: 'error', error: 'ECONNREFUSED' }),
            run: async () => {
              throw new Error('cli down');
            },
          }),
        ),
      ).rejects.toThrow('cli down');
    });

    it('with failOnError, the registration error is still reported when a FAIL outranks it', async () => {
      const onError = vi.fn();
      await expect(
        registerJsBuild(
          sizeBase({
            failOnError: true,
            onError,
            measureArtifactSize: async () => 1300,
            run: async () => {
              throw new Error('cli down');
            },
          }),
        ),
      ).rejects.toMatchObject({ name: 'BugseeSizeCheckError', registered: false });
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'cli down' }));
    });

    it('a fail still fails when the registration itself failed and was contained', async () => {
      const onError = vi.fn();
      await expect(
        registerJsBuild(
          sizeBase({
            measureArtifactSize: async () => 1300,
            onError,
            run: async () => {
              throw new Error('cli down');
            },
          }),
        ),
      ).rejects.toBeInstanceOf(SizeCheckError);
      expect(onError).toHaveBeenCalledTimes(1);
    });

    it('a throwing onError cannot replace the FAIL verdict (either path)', async () => {
      const onError = vi.fn(() => {
        throw new Error('reporter broke');
      });
      const run = async () => {
        throw new Error('cli down');
      };
      await expect(
        registerJsBuild(sizeBase({ measureArtifactSize: async () => 1300, onError, run })),
      ).rejects.toBeInstanceOf(SizeCheckError);
      await expect(
        registerJsBuild(
          sizeBase({ failOnError: true, measureArtifactSize: async () => 1300, onError, run }),
        ),
      ).rejects.toBeInstanceOf(SizeCheckError);
      expect(onError).toHaveBeenCalledTimes(2);
      // What is reported is the registration failure, not the verdict.
      expect(onError).toHaveBeenNthCalledWith(1, expect.objectContaining({ message: 'cli down' }));
      expect(onError).toHaveBeenNthCalledWith(2, expect.objectContaining({ message: 'cli down' }));
    });

    it('contains a lookup that rejects with an unprintable value', async () => {
      const onNotice = vi.fn();
      const result = await registerJsBuild(
        sizeBase({
          onNotice,
          fetchBaseline: async () => {
            throw { toString: null };
          },
        }),
      );
      expect(result).toMatchObject({ registered: true });
      expect(calls).toHaveLength(1);
      expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('[unprintable object]'));
    });

    it('the default onError survives an unprintable registration error', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const result = await registerJsBuild(
          sizeBase({
            run: async () => {
              throw { toString: null };
            },
          }),
        );
        expect(result).toMatchObject({ registered: false, reason: 'failed' });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('[unprintable object]'));
      } finally {
        warn.mockRestore();
      }
    });

    it('carries the evaluation on the error', async () => {
      const error = (await registerJsBuild(
        sizeBase({ measureArtifactSize: async () => 1300 }),
      ).catch((e: unknown) => e)) as SizeCheckError;
      expect(error.name).toBe('BugseeSizeCheckError');
      expect(error.result).toMatchObject({ outcome: 'fail', deltaBytes: 300 });
    });

    it('says on the verdict whether the build got registered', async () => {
      const ok = (await registerJsBuild(sizeBase({ measureArtifactSize: async () => 1300 })).catch(
        (e: unknown) => e,
      )) as SizeCheckError;
      expect(ok.registered).toBe(true);
      const failed = (await registerJsBuild(
        sizeBase({
          measureArtifactSize: async () => 1300,
          onError: vi.fn(),
          run: async () => {
            throw new Error('cli down');
          },
        }),
      ).catch((e: unknown) => e)) as SizeCheckError;
      expect(failed.registered).toBe(false);
    });

    it('with no baseline yet (the first build) it skips, silently', async () => {
      const onNotice = vi.fn();
      const result = await registerJsBuild(
        sizeBase({ fetchBaseline: async () => ({ kind: 'none' }), onNotice }),
      );
      expect(onNotice).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        registered: true,
        sizeCheck: { status: 'skipped', reason: 'no-baseline' },
      });
    });

    it('with the server unreachable it warns, skips and never fails the build', async () => {
      const onNotice = vi.fn();
      const result = await registerJsBuild(
        sizeBase({
          fetchBaseline: async () => ({ kind: 'error', error: 'ECONNREFUSED' }),
          onNotice,
          measureArtifactSize: async () => 9_999_999,
        }),
      );
      expect(onNotice).toHaveBeenCalledWith(
        'size check skipped: the baseline lookup failed (ECONNREFUSED)',
      );
      expect(result).toMatchObject({
        registered: true,
        sizeCheck: { status: 'skipped', reason: 'lookup-failed' },
      });
    });

    it('a lookup that throws is a skipped check, and the build is still registered', async () => {
      const onNotice = vi.fn();
      const result = await registerJsBuild(
        sizeBase({
          fetchBaseline: () => {
            throw new Error('boom');
          },
          onNotice,
        }),
      );
      expect(result).toMatchObject({
        registered: true,
        sizeCheck: { status: 'skipped', reason: 'lookup-failed' },
      });
      expect(onNotice).toHaveBeenCalledWith(
        expect.stringContaining('the baseline lookup failed (Error: boom)'),
      );
      expect(calls).toHaveLength(1);
    });

    it('with the server unreachable and failOnError it fails, AFTER registering', async () => {
      await expect(
        registerJsBuild(
          sizeBase({
            failOnError: true,
            fetchBaseline: async () => ({ kind: 'error', error: 'ECONNREFUSED' }),
          }),
        ),
      ).rejects.toThrow('size check baseline lookup failed (ECONNREFUSED)');
      expect(calls).toHaveLength(1);
    });

    it('failOnError does not turn a first build (no baseline) into a failure', async () => {
      const result = await registerJsBuild(
        sizeBase({ failOnError: true, fetchBaseline: async () => ({ kind: 'none' }) }),
      );
      expect(result).toMatchObject({ registered: true });
    });

    it('tells the user about a malformed threshold, before comparing with the rest', async () => {
      const onNotice = vi.fn();
      await registerJsBuild(
        sizeBase({
          sizeCheck: {
            enabled: true,
            failPercent: 20,
            invalid: ['ignoring X=1..0: not a finite number'],
          },
          measureArtifactSize: async () => 1010,
          onNotice,
        }),
      );
      expect(onNotice).toHaveBeenCalledTimes(1);
      expect(onNotice).toHaveBeenCalledWith('ignoring X=1..0: not a finite number');
    });

    it('says nothing about a malformed setting while the check is off', async () => {
      const onNotice = vi.fn();
      await registerJsBuild(
        sizeBase({ sizeCheck: { enabled: false, invalid: ['ignoring X'] }, onNotice }),
      );
      expect(onNotice).not.toHaveBeenCalled();
    });

    it('treats thresholds that are all off (0, negative, NaN) as no threshold: no lookup, even with failOnError', async () => {
      const fetchBaseline = vi.fn(async () => ({ kind: 'error' as const, error: 'down' }));
      const result = await registerJsBuild(
        sizeBase({
          failOnError: true,
          sizeCheck: { enabled: true, failBytes: 0, warningPercent: -1, failPercent: Number.NaN },
          fetchBaseline,
        }),
      );
      expect(fetchBaseline).not.toHaveBeenCalled();
      expect(result).toMatchObject({ registered: true, sizeCheck: { reason: 'no-threshold' } });
    });

    it('says so when it is enabled with no threshold, and does not look anything up', async () => {
      const fetchBaseline = vi.fn(async () => baseline);
      const onNotice = vi.fn();
      const result = await registerJsBuild(
        sizeBase({ sizeCheck: { enabled: true }, fetchBaseline, onNotice }),
      );
      expect(fetchBaseline).not.toHaveBeenCalled();
      expect(onNotice).toHaveBeenCalledWith(
        'size check is enabled but no threshold is set (warningPercent, failPercent, warningBytes, failBytes); skipping',
      );
      expect(result).toMatchObject({ sizeCheck: { status: 'skipped', reason: 'no-threshold' } });
    });

    it('skips, saying why, when there is no package_id to look the lineup up by', async () => {
      const fetchBaseline = vi.fn(async () => baseline);
      const onNotice = vi.fn();
      const result = await registerJsBuild(
        sizeBase({ findPackageName: async () => undefined, fetchBaseline, onNotice }),
      );
      expect(fetchBaseline).not.toHaveBeenCalled();
      expect(onNotice).toHaveBeenCalledWith(
        'size check skipped: no package_id (set `packageId`, or give the project a package.json name)',
      );
      expect(result).toMatchObject({ sizeCheck: { status: 'skipped', reason: 'no-package-id' } });
    });

    it('skips, saying why, when nothing was measured', async () => {
      const fetchBaseline = vi.fn(async () => baseline);
      const onNotice = vi.fn();
      const result = await registerJsBuild(
        sizeBase({ measureArtifactSize: async () => undefined, fetchBaseline, onNotice }),
      );
      expect(fetchBaseline).not.toHaveBeenCalled();
      expect(onNotice).toHaveBeenCalledWith('size check skipped: no output was measured');
      expect(result).toMatchObject({
        sizeCheck: { status: 'skipped', reason: 'no-artifact-size' },
      });
    });

    it('does no network on a dry run, and says so', async () => {
      const fetchBaseline = vi.fn(async () => baseline);
      const onNotice = vi.fn();
      const result = await registerJsBuild(sizeBase({ dryRun: true, fetchBaseline, onNotice }));
      expect(fetchBaseline).not.toHaveBeenCalled();
      expect(onNotice).toHaveBeenCalledWith('size check skipped: dry run');
      expect(result).toMatchObject({ sizeCheck: { status: 'skipped', reason: 'dry-run' } });
    });

    it('is not evaluated for a build that is not registered', async () => {
      const fetchBaseline = vi.fn(async () => baseline);
      const result = await registerJsBuild(
        sizeBase({ bundler: { isProduction: false }, fetchBaseline }),
      );
      expect(result).toEqual({ registered: false, reason: 'not-release' });
      expect(fetchBaseline).not.toHaveBeenCalled();
    });

    it('a throwing notice sink never fails a warn', async () => {
      const onNotice = vi.fn(() => {
        throw new Error('logger broke');
      });
      await expect(
        registerJsBuild(sizeBase({ measureArtifactSize: async () => 1100, onNotice })),
      ).resolves.toMatchObject({ registered: true, sizeCheck: { status: 'warn' } });
    });

    it('prints notices with the plugin prefix on the console by default', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await registerJsBuild(
          sizeBase({ onNotice: undefined, measureArtifactSize: async () => 1100 }),
        );
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[bugsee\] Bugsee size check: /));
      } finally {
        warn.mockRestore();
      }
    });

    it('falls back to the real fetch for a CLI without `build size-check`, and says so', async () => {
      const real = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            result: { build: { artifact_size: 1000, version: '1', build: '2' } },
          }),
        ),
      );
      const onNotice = vi.fn();
      const inner = recordingRun() as NonNullable<RegisterJsBuildOptions['run']>;
      const run: RegisterJsBuildOptions['run'] = async (args, options) => {
        if (args[0] === 'build') {
          throw new BugseeCliError(
            'bugsee-cli build failed (exit 2)',
            2,
            "error: unrecognized subcommand 'build'",
          );
        }
        return inner(args, options);
      };
      try {
        const result = await registerJsBuild(
          sizeBase({
            fetchBaseline: undefined,
            run,
            onNotice,
            measureArtifactSize: async () => 1010,
          }),
        );
        expect(result).toMatchObject({ sizeCheck: { status: 'pass' } });
        expect(String(real.mock.calls[0]?.[0])).toContain('/v2/apps/tok/builds/baseline?');
        expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('needs 0.10.0'));
      } finally {
        real.mockRestore();
      }
    });
  });

  describe('build_metadata', () => {
    const metadataOf = (): unknown =>
      (calls[0]?.payload as { build_metadata?: unknown }).build_metadata;

    it('carries the CI machine from `bugsee-cli build-env machine-label`, the CLI being the one resolver', async () => {
      machineLabel = 'github-actions:runner-7';
      await registerJsBuild(base());
      expect(machineCalls).toEqual([['build-env', 'machine-label']]);
      expect(metadataOf()).toMatchObject({ machine: 'github-actions:runner-7' });
    });

    it('records the bundler as `<bundler> <version>` and the framework with the runtime', async () => {
      await registerJsBuild(
        base({
          bundler: {
            isProduction: true,
            buildSystem: { name: 'vite', version: '7.1.3' },
            framework: { name: 'next', version: '16.0.1' },
            pluginVersion: '1.2.3',
          },
        }),
      );
      expect(metadataOf()).toEqual({
        plugin_version: '1.2.3',
        build_system_version: 'vite 7.1.3',
        build_sdk_version: `next 16.0.1; node ${process.versions.node}`,
      });
    });

    it('sends no timings: they are a separate feature', async () => {
      await registerJsBuild(base());
      expect(metadataOf()).not.toHaveProperty('timings');
    });

    it('still registers when the machine label cannot be had (an old CLI)', async () => {
      const run: RegisterJsBuildOptions['run'] = async (args, options) => {
        if (args[0] === 'build-env') {
          throw new Error('unrecognized subcommand');
        }
        return recordingRun()?.(args, options) as never;
      };
      const result = await registerJsBuild(base({ run }));
      expect(result.registered).toBe(true);
      expect(metadataOf()).not.toHaveProperty('machine');
    });
  });

  describe('with its real defaults — no seam injected', () => {
    // Every other test injects the file walk, the package.json lookup and the CLI runner. This one
    // injects none of them, so what ships is what runs: a real directory, a real package.json above it,
    // and a real child process (a stand-in binary, found the way the real one is — BUGSEE_CLI_PATH).
    let root: string;
    const saved = process.env.BUGSEE_CLI_PATH;
    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'bugsee-reg-defaults-'));
    });
    afterEach(async () => {
      if (saved === undefined) {
        delete process.env.BUGSEE_CLI_PATH;
      } else {
        process.env.BUGSEE_CLI_PATH = saved;
      }
      await rm(root, { recursive: true, force: true });
    });

    it('finds the ids, names the package and spawns the CLI', async () => {
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@acme/defaults' }));
      await mkdir(join(root, 'dist'));
      await writeFile(join(root, 'dist', 'app.js'), `x();\n//# debugId=${ID_A}\n`);
      const log = join(root, 'argv.json');
      const cli = join(root, 'fake-cli.mjs');
      await writeFile(
        cli,
        `#!/usr/bin/env node\nimport { writeFileSync, readFileSync } from 'node:fs';\n` +
          `const argv = process.argv.slice(2);\n` +
          `writeFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, payload: JSON.parse(readFileSync(argv[3], 'utf8')) }));\n`,
      );
      await chmod(cli, 0o755);
      process.env.BUGSEE_CLI_PATH = cli;

      const result = await registerJsBuild({
        outDir: join(root, 'dist'),
        appToken: 'tok',
        appVersion: '1.0.0',
        appBuild: '1',
        setting: 'always',
        bundler: {},
        env: {},
        projectRoot: join(root, 'dist'),
      });

      expect(result).toMatchObject({ registered: true });
      const seen = JSON.parse(await readFile(log, 'utf8')) as {
        argv: string[];
        payload: { uuid: string; package_id: string };
      };
      expect(seen.argv.slice(0, 3)).toEqual(['upload', 'build', '--payload-json']);
      expect(seen.payload.package_id).toBe('@acme/defaults');
      expect(seen.payload.uuid).toBe(
        deriveBuildUuid([ID_A], {
          packageId: '@acme/defaults',
          version: '1.0.0',
          build: '1',
          configuration: '',
        }),
      );
    });
  });
});
