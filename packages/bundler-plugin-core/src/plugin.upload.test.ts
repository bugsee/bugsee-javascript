import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UnpluginOptions } from 'unplugin';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BugseePluginOptions, ResolvedPluginOptions } from './resolve';

// The upload call itself is stubbed — everything else (option resolution, output-dir resolution, the hook
// wiring) is the real code. This file is separate from plugin.test.ts precisely so that file keeps running
// against the unmocked module.
const { uploadSpy } = vi.hoisted(() => ({
  uploadSpy: vi.fn(async (_resolved: unknown, _outDir: string, _deps?: unknown) => undefined),
}));
vi.mock('./resolve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./resolve')>()),
  runPluginUpload: uploadSpy,
}));
// The in-build stamp is stubbed here: this file tests the HOOK wiring. stamp-assets.test.ts runs the
// real CLI, and the SRI e2e runs the whole thing through a real webpack build.
const { stampSpy } = vi.hoisted(() => ({
  stampSpy: vi.fn(async (_store: unknown, _options?: unknown) => ({ stamped: [] as string[] })),
}));
vi.mock('./stamp-assets', () => ({ stampAssets: stampSpy }));

const { bugseeUnpluginFactory } = await import('./plugin');

const makePlugin = (options?: BugseePluginOptions): UnpluginOptions =>
  bugseeUnpluginFactory(options, { framework: 'rollup' }) as UnpluginOptions;

type WriteBundle = (output: { dir?: string; file?: string }) => Promise<void>;
const viteWriteBundle = (p: UnpluginOptions): WriteBundle =>
  (p.vite as unknown as { writeBundle: WriteBundle }).writeBundle;
const rollupWriteBundle = (p: UnpluginOptions): WriteBundle =>
  (p.rollup as unknown as { writeBundle: WriteBundle }).writeBundle;

/** The slice of a webpack compiler the plugin taps, with the registered hook captured. */
function fakeCompiler(outputPath: string | undefined, mode?: string) {
  const taps: Array<{ name: string; fn: () => Promise<void> }> = [];
  const compiler = {
    options: {
      output: outputPath === undefined ? undefined : { path: outputPath },
      ...(mode !== undefined ? { mode } : {}),
    },
    hooks: {
      afterEmit: {
        tapPromise: (name: string, fn: () => Promise<void>) => {
          taps.push({ name, fn });
        },
      },
    },
  };
  return { compiler, taps };
}

describe('the output hooks actually drive the upload', () => {
  beforeEach(() => {
    uploadSpy.mockClear();
  });

  it('vite writeBundle uploads for the resolved output directory', async () => {
    // The whole point of the plugin. Nothing asserted that the hook reached the upload at all — the
    // existing hook tests all ran with `disabled: true`, where a no-op is the correct behaviour.
    await viteWriteBundle(makePlugin({ appToken: 'tok', appVersion: '2.1.0' }))({ dir: '/out' });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    const [resolved, outDir] = uploadSpy.mock.calls[0] as [ResolvedPluginOptions, string];
    expect(outDir).toBe('/out');
    expect(resolved).toMatchObject({ enabled: true, appToken: 'tok', appVersion: '2.1.0' });
  });

  it('rollup writeBundle uploads for the DIRECTORY of a single-file output', async () => {
    await rollupWriteBundle(makePlugin({ appToken: 'tok' }))({ file: '/out/legacy/app.js' });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy.mock.calls[0]?.[1]).toBe('/out/legacy');
  });

  it('does NOT upload when the output has no resolvable directory', async () => {
    // The enabled plugin is what makes this discriminating: with a disabled one the no-op is free.
    await viteWriteBundle(makePlugin({ appToken: 'tok' }))({});
    await viteWriteBundle(makePlugin({ appToken: 'tok' }))({ dir: '', file: '' });
    expect(uploadSpy).not.toHaveBeenCalled();
  });

  it('webpack taps afterEmit under the plugin name and uploads the compiler output path', async () => {
    const { compiler, taps } = fakeCompiler('/build/webpack-out');
    (makePlugin({ appToken: 'tok' }).webpack as (c: unknown) => void)(compiler);
    expect(taps).toHaveLength(1);
    expect(taps[0]?.name).toBe('bugsee');
    await taps[0]?.fn();
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy.mock.calls[0]?.[1]).toBe('/build/webpack-out');
  });

  it('webpack afterEmit is a no-op when the compiler has no usable output path', async () => {
    for (const path of [undefined, '']) {
      const { compiler, taps } = fakeCompiler(path);
      (makePlugin({ appToken: 'tok' }).webpack as (c: unknown) => void)(compiler);
      await taps[0]?.fn();
    }
    expect(uploadSpy).not.toHaveBeenCalled();
  });

  // What the BUNDLER says about the build is what decides whether it registers — the analog of
  // AGP's `isDebuggable`. Each bundler says it differently, so each hook has to pass it on.
  describe('hands the bundler’s own production signal to the run', () => {
    type ConfigResolved = (config: {
      isProduction: boolean;
      mode: string;
      root?: string;
      plugins?: Array<{ name: string }>;
    }) => void;
    const viteConfigResolved = (p: UnpluginOptions): ConfigResolved =>
      (p.vite as unknown as { configResolved: ConfigResolved }).configResolved;
    const bundlerOf = (call: number) =>
      (uploadSpy.mock.calls[call]?.[2] as { bundler?: unknown } | undefined)?.bundler;

    it('vite: its resolved isProduction and mode', async () => {
      // `isProduction`, not `mode === 'production'`: `vite build --mode staging` is a production
      // build, and a mode-name check would skip registering every staging release.
      const plugin = makePlugin({ appToken: 'tok' });
      viteConfigResolved(plugin)({ isProduction: true, mode: 'staging' });
      await viteWriteBundle(plugin)({ dir: '/out' });
      expect(bundlerOf(0)).toMatchObject({ isProduction: true, configuration: 'staging' });
    });

    it('vite: a dev-mode build says so', async () => {
      const plugin = makePlugin({ appToken: 'tok' });
      viteConfigResolved(plugin)({ isProduction: false, mode: 'development' });
      await viteWriteBundle(plugin)({ dir: '/out' });
      expect(bundlerOf(0)).toMatchObject({ isProduction: false, configuration: 'development' });
    });

    it('vite: the framework its resolved plugin list names, with the version installed at its root', async () => {
      const root = mkdtempSync(join(tmpdir(), 'bugsee-vite-fw-'));
      mkdirSync(join(root, 'node_modules', '@sveltejs', 'kit'), { recursive: true });
      writeFileSync(
        join(root, 'node_modules', '@sveltejs', 'kit', 'package.json'),
        JSON.stringify({ version: '2.5.0' }),
      );
      try {
        const plugin = makePlugin({ appToken: 'tok' });
        const config = { isProduction: true, mode: 'production', root };
        viteConfigResolved(plugin)({
          ...config,
          plugins: [{ name: 'vite-plugin-sveltekit-setup' }],
        });
        await viteWriteBundle(plugin)({ dir: '/out' });
        expect(bundlerOf(0)).toMatchObject({ framework: { name: 'sveltekit', version: '2.5.0' } });
        // Named by a plugin but not installed (never guessed), and a config with no plugin list.
        viteConfigResolved(plugin)({ ...config, plugins: [{ name: 'astro:build' }] });
        await viteWriteBundle(plugin)({ dir: '/out' });
        expect(bundlerOf(1)).not.toHaveProperty('framework');
        viteConfigResolved(plugin)({ isProduction: true, mode: 'production' });
        await viteWriteBundle(plugin)({ dir: '/out' });
        expect(bundlerOf(2)).not.toHaveProperty('framework');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('rollup: nothing, so the run falls back to NODE_ENV', async () => {
      await rollupWriteBundle(makePlugin({ appToken: 'tok' }))({ dir: '/out' });
      expect(bundlerOf(0)).not.toHaveProperty('isProduction');
    });

    it('webpack: its mode, read when the build is emitted', async () => {
      const { compiler, taps } = fakeCompiler('/build/out', 'production');
      (makePlugin({ appToken: 'tok' }).webpack as (c: unknown) => void)(compiler);
      await taps[0]?.fn();
      expect(bundlerOf(0)).toMatchObject({ isProduction: true, configuration: 'production' });
    });

    it("webpack: 'development' and 'none' are not production", async () => {
      for (const mode of ['development', 'none']) {
        uploadSpy.mockClear();
        const { compiler, taps } = fakeCompiler('/build/out', mode);
        (makePlugin({ appToken: 'tok' }).webpack as (c: unknown) => void)(compiler);
        await taps[0]?.fn();
        expect(bundlerOf(0)).toMatchObject({ isProduction: false, configuration: mode });
      }
    });

    it('webpack: an UNSET mode is a production build, because webpack says so', async () => {
      // webpack never writes the default back — `compiler.options.mode` stays undefined — but it
      // BUILDS as production: `const production = mode === "production" || !mode`
      // (lib/config/defaults.js). Reading the field alone would skip registering exactly the builds
      // of a config that never set a mode, which webpack only warns about.
      const { compiler, taps } = fakeCompiler('/build/out');
      (makePlugin({ appToken: 'tok' }).webpack as (c: unknown) => void)(compiler);
      await taps[0]?.fn();
      expect(bundlerOf(0)).toMatchObject({ isProduction: true, configuration: 'production' });
    });
  });

  // `build_metadata.build_system_version`: each bundler states its own version in its own place.
  describe('hands the bundler’s own name and version to the run', () => {
    const bundlerOf = (call: number) =>
      (uploadSpy.mock.calls[call]?.[2] as { bundler?: { buildSystem?: unknown } } | undefined)
        ?.bundler?.buildSystem;
    type BuildStart = (this: unknown) => void;
    const buildStart = (hooks: unknown): BuildStart =>
      (hooks as { buildStart: BuildStart }).buildStart;

    it('vite: `this.meta.viteVersion`, read at buildStart', async () => {
      const plugin = makePlugin({ appToken: 'tok' });
      buildStart(plugin.vite).call({ meta: { viteVersion: '7.1.3', rollupVersion: '4.0.0' } });
      await viteWriteBundle(plugin)({ dir: '/out' });
      expect(bundlerOf(0)).toEqual({ name: 'vite', version: '7.1.3' });
    });

    it('vite: unknown when the plugin context carries no meta', async () => {
      const plugin = makePlugin({ appToken: 'tok' });
      buildStart(plugin.vite).call(undefined);
      await viteWriteBundle(plugin)({ dir: '/out' });
      expect(bundlerOf(0)).toEqual({ name: 'vite', version: undefined });
    });

    it('rollup: `this.meta.rollupVersion`', async () => {
      const plugin = makePlugin({ appToken: 'tok' });
      buildStart(plugin.rollup).call({ meta: { rollupVersion: '4.50.0' } });
      await rollupWriteBundle(plugin)({ dir: '/out' });
      expect(bundlerOf(0)).toEqual({ name: 'rollup', version: '4.50.0' });
    });

    it('rollup: unknown without a context', async () => {
      const plugin = makePlugin({ appToken: 'tok' });
      buildStart(plugin.rollup).call(undefined);
      await rollupWriteBundle(plugin)({ dir: '/out' });
      expect(bundlerOf(0)).toEqual({ name: 'rollup', version: undefined });
    });

    it('webpack: `compiler.webpack.version`', async () => {
      const { compiler, taps } = fakeCompiler('/build/out', 'production');
      (makePlugin({ appToken: 'tok' }).webpack as (c: unknown) => void)({
        ...compiler,
        webpack: { version: '5.101.0' },
      });
      await taps[0]?.fn();
      expect(bundlerOf(0)).toEqual({ name: 'webpack', version: '5.101.0' });
    });

    it('the webpack plugin loaded into Rspack reports rspack, not the webpack it mirrors', async () => {
      const { compiler, taps } = fakeCompiler('/build/out', 'production');
      (makePlugin({ appToken: 'tok' }).webpack as (c: unknown) => void)({
        ...compiler,
        webpack: { version: '5.75.0' },
        rspack: { rspackVersion: '1.5.0' },
      });
      await taps[0]?.fn();
      expect(bundlerOf(0)).toEqual({ name: 'rspack', version: '1.5.0' });
    });

    it('Rspack that states no rspackVersion is rspack of unknown version, never the mirrored webpack', async () => {
      const { compiler, taps } = fakeCompiler('/build/out', 'production');
      (makePlugin({ appToken: 'tok' }).webpack as (c: unknown) => void)({
        ...compiler,
        webpack: { version: '5.75.0' },
        rspack: {},
      });
      await taps[0]?.fn();
      expect(bundlerOf(0)).toEqual({ name: 'rspack', version: undefined });
    });

    it('webpack: unknown when the compiler does not state it', async () => {
      const { compiler, taps } = fakeCompiler('/build/out', 'production');
      (makePlugin({ appToken: 'tok' }).webpack as (c: unknown) => void)(compiler);
      await taps[0]?.fn();
      expect(bundlerOf(0)).toEqual({ name: 'webpack', version: undefined });
    });
  });

  // The real SRI fix (stamp-assets.ts): on webpack 5 the bundles are stamped INSIDE the compilation,
  // at a stage after the maps exist and before webpack-subresource-integrity takes its hashes.
  describe('webpack 5: stamps inside the compilation', () => {
    const DEV_TOOLING = 500;

    // Faithful: a Buffer source is NOT rewritten by RealContentHashPlugin, so the fake refuses one.
    class RawSource {
      constructor(readonly value: string) {
        if (typeof value !== 'string') {
          throw new TypeError('a Buffer source would keep stale content-hash references');
        }
      }
    }

    function webpack5Compiler(options: { mode?: string } = {}) {
      const base = fakeCompiler('/build/out', options.mode);
      const processAssets: Array<{ name: string; stage: number; fn: () => Promise<void> }> = [];
      const updated: Array<{ name: string; source: unknown }> = [];
      const compilation = {
        hooks: {
          processAssets: {
            tapPromise: (opts: { name: string; stage: number }, fn: () => Promise<void>) => {
              processAssets.push({ ...opts, fn });
            },
          },
        },
        getAssets: () => [{ name: 'main.js' }, { name: 'main.js.map' }],
        getAsset: (name: string) => ({
          source: { buffer: () => Buffer.from(`content of ${name}`) },
        }),
        updateAsset: (name: string, source: unknown) => {
          updated.push({ name, source });
        },
      };
      const compilations: Array<(c: unknown) => void> = [];
      const compiler = {
        ...base.compiler,
        webpack: {
          Compilation: { PROCESS_ASSETS_STAGE_DEV_TOOLING: DEV_TOOLING },
          sources: { RawSource },
          // Every real webpack 5 has one; without it the plugin treats the build as webpack 4 and warns
          // that the app identity cannot be baked.
          DefinePlugin: class {
            apply() {}
          },
        },
        hooks: {
          ...base.compiler.hooks,
          thisCompilation: {
            tap: (_name: string, fn: (c: unknown) => void) => {
              compilations.push(fn);
            },
          },
        },
      };
      const compile = async (): Promise<void> => {
        for (const fn of compilations) {
          fn(compilation);
        }
        for (const tap of processAssets) {
          await tap.fn();
        }
      };
      return { compiler, taps: base.taps, processAssets, updated, compile };
    }

    const apply = (options: BugseePluginOptions, compiler: unknown): void =>
      (makePlugin(options).webpack as (c: unknown) => void)(compiler);

    beforeEach(() => {
      stampSpy.mockReset();
      stampSpy.mockImplementation(async () => ({ stamped: [] }));
    });

    it('stamps after the maps are emitted and before SRI hashes', async () => {
      const w = webpack5Compiler();
      apply({ appToken: 'tok' }, w.compiler);
      await w.compile();

      expect(w.processAssets).toHaveLength(1);
      // Maps are emitted AT 500 (SourceMapDevToolPlugin); webpack-subresource-integrity hashes at 700
      // (PROCESS_ASSETS_STAGE_OPTIMIZE_INLINE). Anything in between sees the final bytes AND is hashed.
      expect(w.processAssets[0]?.stage).toBe(DEV_TOOLING + 1);
      expect(w.processAssets[0]?.name).toBe('bugsee');
      expect(stampSpy).toHaveBeenCalledOnce();
    });

    it('stamps in every mode, development included, and uploads after emit as already stamped', async () => {
      // webpack has no development gate on its afterEmit upload (unlike Rspack), so skipping the in-build
      // stamp there would only move the CLI to afterEmit and lose the SRI protection.
      for (const mode of ['development', 'production', 'none', undefined]) {
        stampSpy.mockClear();
        uploadSpy.mockClear();
        const w = webpack5Compiler(mode === undefined ? {} : { mode });
        apply({ appToken: 'tok' }, w.compiler);
        await w.compile();
        expect(w.processAssets).toHaveLength(1);
        expect(stampSpy).toHaveBeenCalledOnce();
        await w.taps[0]?.fn();
        expect(uploadSpy).toHaveBeenCalledOnce();
        expect((uploadSpy.mock.calls[0]?.[2] as { preStamped?: boolean }).preStamped).toBe(true);
      }
    });

    it('then uploads WITHOUT re-injecting after emit', async () => {
      const w = webpack5Compiler({ mode: 'production' });
      apply({ appToken: 'tok' }, w.compiler);
      await w.compile();
      await w.taps[0]?.fn();

      const deps = uploadSpy.mock.calls[0]?.[2] as { preStamped?: boolean };
      expect(deps.preStamped).toBe(true);
    });

    it('reads and writes the compilation’s own asset table', async () => {
      stampSpy.mockImplementation(async (store) => {
        const s = store as {
          names(): string[];
          read(n: string): Buffer;
          update(n: string, c: Buffer): void;
        };
        expect(s.names()).toEqual(['main.js', 'main.js.map']);
        expect(s.read('main.js').toString()).toBe('content of main.js');
        s.update('main.js', Buffer.from('stamped'));
        return { stamped: ['main.js'] };
      });
      const w = webpack5Compiler();
      apply({ appToken: 'tok' }, w.compiler);
      await w.compile();

      // Replaced through webpack's API, as a RawSource from webpack's OWN `sources` — never a copy of
      // webpack-sources that could differ from the one the compilation uses.
      expect(w.updated).toHaveLength(1);
      expect(w.updated[0]?.name).toBe('main.js');
      expect(w.updated[0]?.source).toBeInstanceOf(RawSource);
      expect((w.updated[0]?.source as RawSource).value).toBe('stamped');
    });

    it('passes the dry-run flag to the stamp', async () => {
      const w = webpack5Compiler();
      apply({ appToken: 'tok', dryRun: true }, w.compiler);
      await w.compile();
      expect(stampSpy.mock.calls[0]?.[1]).toEqual({ dryRun: true });
    });

    it('falls back to the post-emit path when the in-build stamp fails', async () => {
      // The post-emit path still carries the SRI refusal, so a failed in-build stamp degrades to the
      // old, safe behaviour rather than to a page nobody checked.
      stampSpy.mockImplementation(async () => {
        throw new Error('bugsee-cli exited 20');
      });
      const onError = vi.fn();
      const w = webpack5Compiler();
      apply({ appToken: 'tok', onError }, w.compiler);
      await w.compile();
      await w.taps[0]?.fn();

      expect(onError).toHaveBeenCalledOnce();
      expect((uploadSpy.mock.calls[0]?.[2] as { preStamped?: boolean }).preStamped).toBe(false);
    });

    it('says what happens next when a stamp fails and no handler is set', async () => {
      // The fallback is not silent: the build is about to take the post-emit path instead.
      stampSpy.mockImplementation(async () => {
        throw new Error('bugsee-cli exited 20');
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const w = webpack5Compiler();
        apply({ appToken: 'tok' }, w.compiler);
        await w.compile();
        expect(warn).toHaveBeenCalledOnce();
        expect(String(warn.mock.calls[0]?.[0])).toMatch(
          /\[bugsee\] in-build debug-ID stamping failed; falling back to stamping after emit: .*exited 20/,
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('fails the compilation over a failed stamp under failOnError', async () => {
      stampSpy.mockImplementation(async () => {
        throw new Error('bugsee-cli exited 20');
      });
      const w = webpack5Compiler();
      apply({ appToken: 'tok', failOnError: true }, w.compiler);
      await expect(w.compile()).rejects.toThrow(/exited 20/);
    });

    it('starts each compilation unstamped (watch mode)', async () => {
      const w = webpack5Compiler();
      apply({ appToken: 'tok', onError: () => undefined }, w.compiler);
      await w.compile();
      await w.taps[0]?.fn();
      stampSpy.mockImplementation(async () => {
        throw new Error('second build failed to stamp');
      });
      await w.compile();
      await w.taps[0]?.fn();

      // A stamp from the PREVIOUS compilation must not vouch for this one.
      expect((uploadSpy.mock.calls[1]?.[2] as { preStamped?: boolean }).preStamped).toBe(false);
    });

    it('does not stamp at all for a disabled plugin', async () => {
      const w = webpack5Compiler();
      apply({ disabled: true }, w.compiler);
      await w.compile();
      expect(w.processAssets).toHaveLength(0);
      expect(stampSpy).not.toHaveBeenCalled();
    });

    it('keeps the post-emit path on a webpack without processAssets (webpack 4)', async () => {
      const { compiler, taps } = fakeCompiler('/build/out');
      apply({ appToken: 'tok' }, compiler);
      await taps[0]?.fn();
      expect(stampSpy).not.toHaveBeenCalled();
      expect((uploadSpy.mock.calls[0]?.[2] as { preStamped?: boolean }).preStamped).toBe(false);
    });
  });
});
