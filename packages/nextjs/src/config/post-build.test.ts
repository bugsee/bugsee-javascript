import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BuildTimer, SizeCheckError } from '@bugsee/bundler-plugin-core';
import { describe, expect, it, vi } from 'vitest';
import type { BuildFiles } from './build-files';
import type { BugseeNextContext } from './context';
import { runPostBuild } from './post-build';

// Native absolute paths: `runPostBuild` resolves and joins with the host's path API (win32: `C:\\app\\.next`).
const p = (path: string): string => resolve(path);

const files = (name: string): BuildFiles => ({
  scripts: [`/d/${name}.js`],
  maps: [`/d/${name}.js.map`],
  stylesheetMaps: [],
});
const none: BuildFiles = { scripts: [], maps: [], stylesheetMaps: [] };

function context(
  overrides: Partial<BugseeNextContext['resolved']> = {},
  extra: Partial<BugseeNextContext> = {},
): BugseeNextContext {
  return {
    resolved: {
      enabled: true,
      appToken: 't',
      deleteMaps: true,
      registerBuild: 'release',
      ...overrides,
    } as BugseeNextContext['resolved'],
    serverSourceMaps: true,
    deleteServerMaps: false,
    say: vi.fn(),
    ...extra,
  };
}

const metadata = { projectDir: p('/app'), distDir: p('/app/.next') };

function deps(map: Record<string, BuildFiles>, sri = false) {
  return {
    // the browser run registered the build (see `registerBuild` below)
    upload: vi.fn(async () => ({ build: { registered: true } }) as never),
    collect: vi.fn(async (dir: string) => map[dir] ?? none),
    exists: vi.fn(async () => sri),
  };
}

describe('runPostBuild', () => {
  it('does nothing when disabled', async () => {
    const d = deps({});
    await runPostBuild(context({ enabled: false }), metadata, d);
    expect(d.collect).not.toHaveBeenCalled();
    expect(d.upload).not.toHaveBeenCalled();
  });

  it('uploads the browser output, then the server output, each over its own explicit files', async () => {
    const client = files('client');
    const server = files('server');
    const d = deps({ [p('/app/.next/static')]: client, [p('/app/.next/server')]: server });
    await runPostBuild(context({}, { nextVersion: '16.0.1' }), metadata, d);
    expect(d.upload).toHaveBeenCalledTimes(2);
    type Call = [
      Record<string, unknown>,
      string,
      { files: BuildFiles; preStamped?: boolean; bundler: unknown },
    ];
    const [first, second] = (d.upload as ReturnType<typeof vi.fn>).mock.calls as [Call, Call];
    expect(first[1]).toBe(p('/app/.next/static'));
    expect(first[2].files).toBe(client);
    expect(first[0]).toMatchObject({ deleteMaps: true, registerBuild: 'release' });
    expect(second[1]).toBe(p('/app/.next/server'));
    expect(second[2].files).toBe(server);
    // Server output: the server deletion policy, and the build is registered once (by the browser run).
    expect(second[0]).toMatchObject({ deleteMaps: false, registerBuild: false });
    // Stamped AFTER emit: not pre-stamped.
    expect(first[2].preStamped).toBeUndefined();
    // Turbopack has no version of its own: it is named by the Next it ships in.
    expect(first[2].bundler).toEqual({
      isProduction: true,
      configuration: 'production',
      buildSystem: { name: 'turbopack', version: '16.0.1', via: 'next' },
    });
  });

  it("hands every upload a timer of its own seeded with the build's phases, none when there is none", async () => {
    const base = new BuildTimer(() => 7);
    base.record('next:build', 'bundle', 1, 5);
    const d = deps({
      [p('/app/.next/static')]: files('client'),
      [p('/app/.next/server')]: files('server'),
    });
    await runPostBuild(context(), metadata, { ...d, timer: base });
    const timers = (
      (d.upload as ReturnType<typeof vi.fn>).mock.calls as Array<
        [unknown, string, { timer: BuildTimer }]
      >
    ).map((call) => call[2].timer);
    expect(timers).toHaveLength(2);
    expect(timers[0]).not.toBe(timers[1]);
    expect(timers[0]).not.toBe(base);
    for (const t of timers) {
      expect(t.tasks()).toEqual([{ path: 'next:build', category: 'bundle', startMs: 1, endMs: 5 }]);
    }
    // one run's own phase never reaches the other
    timers[0]?.record('bugsee:sourcemaps', 'bugsee', 5, 9, true);
    expect(timers[1]?.tasks()).toHaveLength(1);
    expect(base.tasks()).toHaveLength(1);
    const bare = deps({ [p('/app/.next/static')]: files('client') });
    await runPostBuild(context(), metadata, bare);
    expect(
      ((bare.upload as ReturnType<typeof vi.fn>).mock.calls[0] as [unknown, string, object])[2],
    ).not.toHaveProperty('timer');
  });

  it('keeps the registration for the server run when the browser run did NOT register the build', async () => {
    for (const browserResult of [
      { build: { registered: false, reason: 'failed' } },
      { build: undefined },
      undefined,
    ]) {
      const d = deps({
        [p('/app/.next/static')]: files('client'),
        [p('/app/.next/server')]: files('server'),
      });
      d.upload = vi.fn(async (_r: unknown, dir: string) =>
        dir === p('/app/.next/static') ? browserResult : undefined,
      ) as never;
      await runPostBuild(context(), metadata, d);
      const [, second] = (d.upload as ReturnType<typeof vi.fn>).mock.calls as [
        [unknown],
        [Record<string, unknown>],
      ];
      expect(second[0]).toMatchObject({ registerBuild: 'release' });
    }
  });

  it('resolves a relative distDir against the project directory', async () => {
    const d = deps({ [p('/app/.next/static')]: files('c') });
    await runPostBuild(context(), { projectDir: p('/app'), distDir: '.next' }, d);
    expect(d.collect).toHaveBeenCalledWith(p('/app/.next/static'));
  });

  it('honours deleteServerMaps', async () => {
    const d = deps({ [p('/app/.next/server')]: files('s') });
    await runPostBuild(context({}, { deleteServerMaps: true }), metadata, d);
    const [resolved] = (d.upload as ReturnType<typeof vi.fn>).mock.calls[0] as [
      Record<string, unknown>,
    ];
    expect(resolved).toMatchObject({ deleteMaps: true });
  });

  it('skips the server output entirely when server maps are off', async () => {
    const d = deps({ [p('/app/.next/static')]: files('c'), [p('/app/.next/server')]: files('s') });
    await runPostBuild(context({}, { serverSourceMaps: false }), metadata, d);
    expect(d.collect).not.toHaveBeenCalledWith(p('/app/.next/server'));
    expect(d.upload).toHaveBeenCalledTimes(1);
  });

  it('says so, and uploads nothing for the browser, when it emitted no maps', async () => {
    const ctx = context();
    const d = deps({ [p('/app/.next/server')]: files('s') });
    await runPostBuild(ctx, metadata, d);
    expect(ctx.say).toHaveBeenCalledWith(expect.stringContaining('productionBrowserSourceMaps'));
    expect(d.upload).toHaveBeenCalledTimes(1);
  });

  it('says how many bundles were left unstamped because they share a map', async () => {
    const ctx = context();
    const d = deps({
      [p('/app/.next/static')]: { ...files('c'), shared: ['/d/x.js'] },
      [p('/app/.next/server')]: { ...files('s'), shared: ['/d/y.js', '/d/z.js'] },
    });
    await runPostBuild(ctx, metadata, d);
    expect(ctx.say).toHaveBeenCalledWith(
      expect.stringContaining('3 bundle(s) share one source map'),
    );
    expect(d.upload).toHaveBeenCalledTimes(2);
  });

  it('only says the browser emitted no maps when maps were expected', async () => {
    const off = context({}, { browserMaps: false });
    await runPostBuild(off, metadata, deps({ [p('/app/.next/server')]: files('s') }));
    expect(off.say).not.toHaveBeenCalled();
    const expected = context({}, { browserMaps: true });
    await runPostBuild(expected, metadata, deps({ [p('/app/.next/server')]: files('s') }));
    expect(expected.say).toHaveBeenCalledWith(expect.stringContaining('emitted no source maps'));
  });

  describe('the shared-map notice says what really happens to the map', () => {
    const said = async (
      overrides: Record<string, unknown>,
      extra: Partial<BugseeNextContext>,
      shared: { client?: string[]; server?: string[] },
    ): Promise<string> => {
      const ctx = context(overrides, extra);
      await runPostBuild(
        ctx,
        metadata,
        deps({
          [p('/app/.next/static')]: { ...files('c'), shared: shared.client ?? [] },
          [p('/app/.next/server')]: { ...files('s'), shared: shared.server ?? [] },
        }),
      );
      return (ctx.say as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join('\n');
    };

    it('a client map is public unless Bugsee forced maps on and may delete them', async () => {
      const client = { client: ['/d/x.js'] };
      for (const [overrides, extra] of [
        [{}, {}],
        [{}, { forcedMaps: true }],
      ] as const) {
        const text = await said(overrides, extra, client);
        expect(text).toContain('never uploaded');
        if ('forcedMaps' in extra) {
          expect(text).toContain('removed with the other');
          expect(text).not.toContain('publicly served');
        } else {
          expect(text).toContain('publicly served');
          expect(text).not.toContain('removed with the other');
        }
      }
    });

    it('forced maps with deleteMaps: false or a dry run are NOT removed, and the notice says so', async () => {
      for (const overrides of [{ deleteMaps: false }, { dryRun: true }]) {
        const text = await said(overrides, { forcedMaps: true }, { client: ['/d/x.js'] });
        expect(text).toContain('publicly served');
        expect(text).not.toContain('removed with the other');
      }
    });

    it('a shared client map that was not recognised (so not swept) is not said to be removed', async () => {
      const ctx = context({}, { forcedMaps: true });
      const d = deps({
        [p('/app/.next/static')]: {
          ...files('c'),
          shared: ['/d/x.js'],
          sharedMaps: ['/d/s.js.map'],
          strayMaps: [],
        },
      });
      await runPostBuild(ctx, metadata, d);
      const text = (ctx.say as ReturnType<typeof vi.fn>).mock.calls
        .map((c) => String(c[0]))
        .join('\n');
      expect(text).toContain('publicly served');
      expect(text).not.toContain('removed with the other');
      const ok = context({}, { forcedMaps: true });
      await runPostBuild(
        ok,
        metadata,
        deps({
          [p('/app/.next/static')]: {
            ...files('c'),
            shared: ['/d/x.js'],
            sharedMaps: ['/d/s.js.map'],
            strayMaps: ['/d/s.js.map'],
          },
        }),
      );
      expect(ok.say).toHaveBeenCalledWith(expect.stringContaining('removed with the other'));
    });

    it('a shared SERVER map is never swept: it is not said to be removed', async () => {
      const text = await said({}, { forcedMaps: true }, { server: ['/d/y.js'] });
      expect(text).toContain('`.next/server`');
      expect(text).not.toContain('removed with the other');
      expect(text).not.toContain('publicly served');
    });

    it('names both when client and server each share one', async () => {
      const text = await said(
        {},
        { forcedMaps: true },
        { client: ['/d/x.js'], server: ['/d/y.js'] },
      );
      expect(text).toContain('removed with the other');
      expect(text).toContain('`.next/server`');
      expect(text).toContain('2 bundle(s)');
    });
  });

  it('registers the build from the server run when the browser had nothing to upload', async () => {
    const d = deps({ [p('/app/.next/server')]: files('s') });
    await runPostBuild(context(), metadata, d);
    const [resolved] = (d.upload as ReturnType<typeof vi.fn>).mock.calls[0] as [
      Record<string, unknown>,
    ];
    expect(resolved.registerBuild).toBe('release');
  });

  it('measures the BROWSER output for artifact_size, whichever run registers the build', async () => {
    type Call = [unknown, string, { artifactDir?: string }];
    const both = deps({
      [p('/app/.next/static')]: files('client'),
      [p('/app/.next/server')]: files('server'),
    });
    await runPostBuild(context(), metadata, both);
    const [first, second] = (both.upload as ReturnType<typeof vi.fn>).mock.calls as [Call, Call];
    // The browser run measures its own directory; the server run is pointed at the browser's, never its own.
    expect(first[2].artifactDir).toBeUndefined();
    expect(second[2].artifactDir).toBe(p('/app/.next/static'));
    const fallback = deps({ [p('/app/.next/server')]: files('s') });
    await runPostBuild(context(), metadata, fallback);
    const [call] = (fallback.upload as ReturnType<typeof vi.fn>).mock.calls as [Call];
    expect(call[2].artifactDir).toBe(p('/app/.next/static'));
  });

  it('stays quiet about shared maps when there are none', async () => {
    const ctx = context();
    await runPostBuild(ctx, metadata, deps({ [p('/app/.next/static')]: files('c') }));
    expect(ctx.say).not.toHaveBeenCalled();
  });

  it('leaves an SRI build exactly as Next wrote it, and says why', async () => {
    const ctx = context();
    const d = deps(
      { [p('/app/.next/static')]: files('c'), [p('/app/.next/server')]: files('s') },
      true,
    );
    await runPostBuild(ctx, metadata, d);
    expect(d.exists).toHaveBeenCalledWith(
      p('/app/.next/server/subresource-integrity-manifest.json'),
    );
    expect(d.collect).not.toHaveBeenCalled();
    expect(d.upload).not.toHaveBeenCalled();
    expect(ctx.say).toHaveBeenCalledWith(expect.stringContaining('Subresource Integrity'));
  });

  it('leaves the build alone, without looking at the disk, when the config says SRI', async () => {
    const ctx = context({}, { sri: true });
    const d = deps({ [p('/app/.next/static')]: files('c') });
    await runPostBuild(ctx, metadata, d);
    expect(d.exists).not.toHaveBeenCalled();
    expect(d.upload).not.toHaveBeenCalled();
    expect(ctx.say).toHaveBeenCalledWith(expect.stringContaining('publicly served'));
  });

  it('uses the real upload, collector and filesystem when none are injected', async () => {
    const ctx = context();
    // Nothing exists under this directory: no SRI manifest, no files, so no upload, only the notice.
    await expect(
      runPostBuild(ctx, { projectDir: '/definitely/not/here', distDir: '.next' }),
    ).resolves.toBeUndefined();
    expect(ctx.say).toHaveBeenCalledTimes(1);
  });
});

describe('runPostBuild: containment', () => {
  const boom = (): never => {
    throw new Error('disk on fire');
  };

  it('a failure in collecting files never fails the build by default, and goes to onError', async () => {
    const onError = vi.fn();
    const d = { ...deps({}), collect: vi.fn(async () => boom()) };
    await expect(runPostBuild(context({ onError }), metadata, d)).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'disk on fire' }));
  });

  it('warns on the console when there is no onError', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const d = { ...deps({}), collect: vi.fn(async () => boom()) };
    await runPostBuild(context(), metadata, d);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk on fire'));
    warn.mockRestore();
  });

  it('a failure in the upload is contained the same way', async () => {
    const onError = vi.fn();
    const d = {
      ...deps({ [p('/app/.next/static')]: files('c') }),
      upload: vi.fn(async () => boom()),
    };
    await expect(runPostBuild(context({ onError }), metadata, d)).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('rethrows under failOnError', async () => {
    const d = { ...deps({}), collect: vi.fn(async () => boom()) };
    await expect(runPostBuild(context({ failOnError: true }), metadata, d)).rejects.toThrow(
      'disk on fire',
    );
  });

  it('rethrows a size-check FAIL even without failOnError, and reports nothing as skipped', async () => {
    const fail = new SizeCheckError('Bugsee size check: grew', {
      outcome: 'fail',
      deltaBytes: 1,
      deltaPercent: 1,
    });
    const onError = vi.fn();
    const d = {
      ...deps({ [p('/app/.next/static')]: files('client') }),
      upload: vi.fn(async () => Promise.reject(fail)),
    };
    await expect(runPostBuild(context({ onError }), metadata, d)).rejects.toBe(fail);
    expect(onError).not.toHaveBeenCalled();
  });

  it('a size-check FAIL after the upload is no "not uploaded" warning, even when forced maps are swept', async () => {
    const fail = new SizeCheckError('Bugsee size check: grew', {
      outcome: 'fail',
      deltaBytes: 1,
      deltaPercent: 1,
    });
    fail.uploaded = true;
    const ctx = context({}, { forcedMaps: true });
    const d = {
      ...deps({ [p('/app/.next/static')]: files('client') }),
      upload: vi.fn(async () => Promise.reject(fail)),
      remove: vi.fn(async () => true),
    };
    await expect(runPostBuild(ctx, metadata, d)).rejects.toBe(fail);
    expect(d.remove).toHaveBeenCalled();
    expect(ctx.say).not.toHaveBeenCalledWith(expect.stringContaining('symbolicated'));
  });

  it('a size-check FAIL from the browser run still lets the server run finish, then rethrows it', async () => {
    const fail = new SizeCheckError('Bugsee size check: grew', {
      outcome: 'fail',
      deltaBytes: 1,
      deltaPercent: 1,
    });
    const upload = vi.fn(async (_r: unknown, dir: string) =>
      dir === p('/app/.next/static')
        ? Promise.reject(fail)
        : ({ build: { registered: false } } as never),
    );
    const d = {
      ...deps({
        [p('/app/.next/static')]: files('client'),
        [p('/app/.next/server')]: files('server'),
      }),
      upload,
    };
    await expect(runPostBuild(context(), metadata, d)).rejects.toBe(fail);
    expect(upload).toHaveBeenCalledTimes(2);
    // The build was registered by the browser run: the server run must not register it again.
    expect((upload.mock.calls[1] as unknown as [{ registerBuild: unknown }])[0].registerBuild).toBe(
      false,
    );
  });

  it('a size-check FAIL wins over an ordinary failure of the server run, and carries whether the build registered', async () => {
    const fail = new SizeCheckError(
      'Bugsee size check: grew',
      { outcome: 'fail', deltaBytes: 1, deltaPercent: 1 },
      false,
    );
    const upload = vi.fn(async (_r: unknown, dir: string) =>
      dir === p('/app/.next/static') ? Promise.reject(fail) : Promise.reject(new Error('disk')),
    );
    const d = {
      ...deps({
        [p('/app/.next/static')]: files('client'),
        [p('/app/.next/server')]: files('server'),
      }),
      upload,
    };
    const onError = vi.fn();
    await expect(runPostBuild(context({ onError }), metadata, d)).rejects.toBe(fail);
    // The server failure is not lost behind the verdict.
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'disk' }));
    // The browser registration failed, so the server run registers the build instead, without judging the size again.
    expect((upload.mock.calls[1] as unknown as [{ sizeCheck?: unknown }])[0].sizeCheck).toEqual({
      enabled: false,
    });
    expect(
      (upload.mock.calls[1] as unknown as [{ registerBuild?: unknown }])[0].registerBuild,
    ).toBe('release');
  });

  it('a server-run failure without a size-check FAIL is contained as before', async () => {
    const onError = vi.fn();
    const d = {
      ...deps({
        [p('/app/.next/static')]: files('client'),
        [p('/app/.next/server')]: files('server'),
      }),
      upload: vi.fn(async (_r: unknown, dir: string) =>
        dir === p('/app/.next/server')
          ? Promise.reject(new Error('disk'))
          : ({ build: { registered: true } } as never),
      ),
    };
    await expect(runPostBuild(context({ onError }), metadata, d)).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'disk' }));
  });

  it('a throwing onError cannot replace the held size-check FAIL', async () => {
    const fail = new SizeCheckError('Bugsee size check: grew', {
      outcome: 'fail',
      deltaBytes: 1,
      deltaPercent: 1,
    });
    const onError = vi.fn(() => {
      throw new Error('reporter broke');
    });
    const d = {
      ...deps({
        [p('/app/.next/static')]: files('client'),
        [p('/app/.next/server')]: files('server'),
      }),
      upload: vi.fn(async (_r: unknown, dir: string) =>
        dir === p('/app/.next/static') ? Promise.reject(fail) : Promise.reject(new Error('disk')),
      ),
    };
    await expect(runPostBuild(context({ onError }), metadata, d)).rejects.toBe(fail);
    expect(onError).toHaveBeenCalledOnce();
  });

  it('warns on the console about a server failure behind a size-check FAIL when there is no onError', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fail = new SizeCheckError('Bugsee size check: grew', {
      outcome: 'fail',
      deltaBytes: 1,
      deltaPercent: 1,
    });
    const d = {
      ...deps({
        [p('/app/.next/static')]: files('client'),
        [p('/app/.next/server')]: files('server'),
      }),
      upload: vi.fn(async (_r: unknown, dir: string) =>
        dir === p('/app/.next/static') ? Promise.reject(fail) : Promise.reject(new Error('disk')),
      ),
    };
    try {
      await expect(runPostBuild(context(), metadata, d)).rejects.toBe(fail);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('disk'));
    } finally {
      warn.mockRestore();
    }
  });

  it('an unreadable bundle on disk does not fail the build', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-pb-'));
    try {
      mkdirSync(join(dir, '.next', 'static'), { recursive: true });
      const bundle = join(dir, '.next', 'static', 'a.js');
      writeFileSync(bundle, 'x');
      chmodSync(bundle, 0o000);
      const onError = vi.fn();
      await expect(
        runPostBuild(context({ onError }), { projectDir: dir, distDir: '.next' }),
      ).resolves.toBeUndefined();
      // Root can read it anyway; everyone else must see the failure reported, not thrown.
      expect(onError).toHaveBeenCalledTimes(process.getuid?.() === 0 ? 0 : 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('the browser maps Bugsee forced on', () => {
    const client = {
      scripts: ['/d/c.js'],
      maps: ['/d/c.js.map'],
      stylesheetMaps: ['/d/c.css.map'],
    };
    const setup = (
      upload: () => Promise<unknown>,
      overrides = {},
      extra: Partial<BugseeNextContext> = {},
    ) => {
      const remove = vi.fn(async (_path: string): Promise<boolean | undefined> => undefined);
      const d = {
        upload: vi.fn(upload) as never,
        collect: vi.fn(async (dir: string) => (dir === p('/app/.next/static') ? client : none)),
        exists: vi.fn(async () => false),
        remove,
      };
      return { d, remove, ctx: context(overrides, { forcedMaps: true, ...extra }) };
    };

    it('are removed when the upload is not confirmed', async () => {
      const { d, remove, ctx } = setup(async () => ({ uploaded: false }));
      await runPostBuild(ctx, metadata, d);
      expect(remove).toHaveBeenCalledWith('/d/c.js.map');
      expect(remove).toHaveBeenCalledWith('/d/c.css.map');
      expect(ctx.say).toHaveBeenCalledWith(expect.stringContaining("won't be symbolicated"));
    });

    it('no symbolication warning after a confirmed upload, or when the maps were already gone', async () => {
      const confirmed = setup(async () => ({ uploaded: true }));
      await runPostBuild(confirmed.ctx, metadata, confirmed.d);
      expect(confirmed.ctx.say).not.toHaveBeenCalledWith(expect.stringContaining('symbolicated'));
      const gone = setup(async () => ({ uploaded: false }));
      gone.remove.mockImplementation(async () => false);
      await runPostBuild(gone.ctx, metadata, gone.d);
      expect(gone.ctx.say).not.toHaveBeenCalledWith(expect.stringContaining('symbolicated'));
    });

    it('no warning when a registration error follows the confirmed upload (core marks it on the error)', async () => {
      const boom = setup(
        async () => {
          throw Object.assign(new Error('registration broke'), { uploaded: true });
        },
        { onError: vi.fn() },
      );
      await runPostBuild(boom.ctx, metadata, boom.d); // contained: reported through onError
      expect(boom.remove).toHaveBeenCalled();
      expect(boom.ctx.say).not.toHaveBeenCalledWith(expect.stringContaining('symbolicated'));
    });

    it('removing only a stylesheet map is no reason to warn about symbolication', async () => {
      const failing = setup(async () => ({ uploaded: false }));
      failing.remove.mockImplementation(async (path: string) => {
        if (path.endsWith('c.js.map')) throw new Error('EACCES');
        return undefined;
      });
      await runPostBuild(failing.ctx, metadata, failing.d);
      expect(failing.ctx.say).not.toHaveBeenCalledWith(expect.stringContaining('symbolicated'));
    });

    it('warns when the upload throws (the maps are removed, nothing reached Bugsee)', async () => {
      const boom = setup(
        async () => {
          throw new Error('upload broke');
        },
        { onError: vi.fn() },
      );
      await runPostBuild(boom.ctx, metadata, boom.d);
      expect(boom.ctx.say).toHaveBeenCalledWith(expect.stringContaining("won't be symbolicated"));
    });

    it('are removed when the upload throws (reported, or rethrown under failOnError)', async () => {
      const boom = async () => {
        throw new Error('upload broke');
      };
      const lenient = setup(boom, { onError: vi.fn() });
      await runPostBuild(lenient.ctx, metadata, lenient.d);
      expect(lenient.remove).toHaveBeenCalledTimes(2);
      const strict = setup(boom, { failOnError: true });
      await expect(runPostBuild(strict.ctx, metadata, strict.d)).rejects.toThrow('upload broke');
      expect(strict.remove).toHaveBeenCalledTimes(2);
    });

    it('a confirmed upload still sweeps a forced map that was kept (unkeyed), and a failing SERVER collect cannot skip the sweep', async () => {
      const confirmed = setup(async () => ({ uploaded: true }));
      await runPostBuild(confirmed.ctx, metadata, confirmed.d);
      expect(confirmed.remove).toHaveBeenCalledWith('/d/c.js.map');

      const lenient = setup(async () => undefined, { onError: vi.fn() });
      lenient.d.collect = vi.fn(async (dir: string) => {
        if (dir === p('/app/.next/server')) throw new Error('EACCES');
        return client;
      });
      await runPostBuild(lenient.ctx, metadata, lenient.d);
      expect(lenient.d.upload).not.toHaveBeenCalled();
      expect(lenient.remove).toHaveBeenCalledTimes(2);
    });

    it('are removed even when no bundle owns them alone (an orphan map, a map two bundles share)', async () => {
      const { d, remove, ctx } = setup(async () => ({ uploaded: true }));
      d.collect = vi.fn(async (dir: string) =>
        dir === p('/app/.next/static')
          ? { ...client, strayMaps: ['/d/orphan.js.map', '/d/shared.js.map'] }
          : none,
      );
      await runPostBuild(ctx, metadata, d);
      expect(remove).toHaveBeenCalledWith('/d/orphan.js.map');
      expect(remove).toHaveBeenCalledWith('/d/shared.js.map');
    });

    it('stray maps stay when the app asked for its maps, on a dry run, or with deleteMaps: false', async () => {
      for (const [overrides, extra] of [
        [{}, { forcedMaps: false }],
        [{ dryRun: true }, {}],
        [{ deleteMaps: false }, {}],
      ] as const) {
        const { d, remove, ctx } = setup(async () => undefined, overrides, extra);
        d.collect = vi.fn(async (dir: string) =>
          dir === p('/app/.next/static') ? { ...none, strayMaps: ['/d/orphan.js.map'] } : none,
        );
        await runPostBuild(ctx, metadata, d);
        expect(remove).not.toHaveBeenCalled();
      }
    });

    it('stay on a dry run, with deleteMaps: false, or when the app asked for them', async () => {
      for (const [upload, overrides, extra] of [
        [async () => undefined, { dryRun: true }, {}],
        [async () => undefined, { deleteMaps: false }, {}],
        [async () => undefined, {}, { forcedMaps: false }],
      ] as const) {
        const { d, remove, ctx } = setup(upload, overrides, extra);
        await runPostBuild(ctx, metadata, d);
        expect(remove).not.toHaveBeenCalled();
      }
    });

    it('a removal that fails with no onError is a console warning', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const { d, ctx } = setup(async () => undefined);
        d.remove = vi.fn(async () => {
          throw new Error('EPERM');
        });
        await runPostBuild(ctx, metadata, d);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not remove'));
      } finally {
        warn.mockRestore();
      }
    });

    it('a removal that fails is reported and does not stop the others', async () => {
      const onError = vi.fn();
      const { d, ctx } = setup(async () => undefined, { onError });
      d.remove = vi.fn(async (path: string) => {
        if (path.endsWith('.js.map')) throw new Error('EPERM');
      });
      await runPostBuild(ctx, metadata, d);
      expect(d.remove).toHaveBeenCalledTimes(2);
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'EPERM' }));
    });
  });
});
