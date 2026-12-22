import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { UnpluginOptions } from 'unplugin';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BugseePluginOptions } from './resolve';

// Source maps the plugin turns on are its own temporary files (forced-maps.ts). Here: which builds the bundler
// hooks flag as `forcedMaps` (only the maps the plugin enabled, never the user's), and that an output nothing will
// upload has them removed. The upload itself is stubbed; plugin.real-build.test.ts and resolve.forced-maps.test.ts
// cover the removal through the real run.
const { uploadSpy } = vi.hoisted(() => ({
  uploadSpy: vi.fn(async (_resolved: unknown, _outDir: string, _deps?: unknown) => undefined),
}));
vi.mock('./resolve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./resolve')>()),
  runPluginUpload: uploadSpy,
}));
const { stampSpy } = vi.hoisted(() => ({
  stampSpy: vi.fn(async (_store: unknown, _options?: unknown) => ({ stamped: [] as string[] })),
}));
vi.mock('./stamp-assets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./stamp-assets')>()),
  stampAssets: stampSpy,
}));

const { bugseeUnpluginFactory } = await import('./plugin');
const make = (options?: BugseePluginOptions, framework = 'vite'): UnpluginOptions =>
  bugseeUnpluginFactory({ appToken: 'tok', ...options }, { framework } as never) as UnpluginOptions;

const forcedOf = (call = 0): unknown =>
  (uploadSpy.mock.calls[call]?.[2] as { forcedMaps?: boolean } | undefined)?.forcedMaps;

type ViteBuild = { sourcemap?: unknown; rollupOptions?: unknown; rolldownOptions?: unknown };
type ViteConfig = { build?: ViteBuild; environments?: Record<string, { build?: ViteBuild }> };
type WriteCtx = { environment?: { name?: string; config?: { consumer?: string } } };
const vite = (plugin: UnpluginOptions) =>
  plugin.vite as unknown as {
    config: (c: ViteConfig) => unknown;
    configResolved: (c: object) => void;
    writeBundle: (this: WriteCtx | undefined, o: object, b?: object) => Promise<void>;
    generateBundle: {
      handler: (o: object, b: object, w?: boolean) => Promise<void>;
    };
  };

beforeEach(() => {
  uploadSpy.mockClear();
  stampSpy.mockReset();
  stampSpy.mockImplementation(async () => ({ stamped: [] }));
});

describe('Vite: the upload is told whether the plugin turned the maps on', () => {
  const build_ = (b: ViteBuild) => build({ build: b });
  const build = async (config: ViteConfig, environment?: string) => {
    const plugin = make();
    vite(plugin).config(config);
    await vite(plugin).writeBundle.call(
      environment === undefined ? undefined : { environment: { name: environment } },
      { dir: '/out' },
    );
  };

  it('forced when build.sourcemap was unset', async () => {
    await build({});
    expect(forcedOf()).toBe(true);
  });

  it('forced when build.sourcemap was false', async () => {
    await build({ build: { sourcemap: false } });
    expect(forcedOf()).toBe(true);
  });

  it.each([
    true,
    'hidden',
    'inline',
  ])('NOT forced when the user set build.sourcemap: %s', async (value) => {
    await build({ build: { sourcemap: value } });
    expect(forcedOf()).toBeUndefined();
  });

  it('forced for an environment pinned to false (Astro client), the root being the users own', async () => {
    await build(
      { build: { sourcemap: true }, environments: { client: { build: { sourcemap: false } } } },
      'client',
    );
    expect(forcedOf()).toBe(true);
  });

  it('NOT forced for a sibling environment that inherits the user root map', async () => {
    await build(
      { build: { sourcemap: true }, environments: { client: { build: { sourcemap: false } } } },
      'ssr',
    );
    expect(forcedOf()).toBeUndefined();
  });

  it('NOT forced for an environment that sets its own map while the root was forced', async () => {
    await build({ environments: { ssr: { build: { sourcemap: 'hidden' } } } }, 'ssr');
    expect(forcedOf()).toBeUndefined();
  });

  it('forced for an environment that inherits the forced root', async () => {
    await build({ environments: { ssr: { build: { sourcemap: 'hidden' } } } }, 'client');
    expect(forcedOf()).toBe(true);
  });

  it.each([
    ['rollupOptions.output', { rollupOptions: { output: { sourcemap: 'hidden' } } }],
    ['rollupOptions.output (array)', { rollupOptions: { output: [{}, { sourcemap: true }] } }],
    ['rolldownOptions.output', { rolldownOptions: { output: { sourcemap: 'hidden' } } }],
  ])('NOT forced when the user set the map through %s', async (_n, build) => {
    await build_(build);
    expect(forcedOf()).toBeUndefined();
  });

  it('still forced when rollupOptions.output says nothing about maps (or sets false)', async () => {
    await build_({ rollupOptions: { output: { sourcemap: false } } });
    expect(forcedOf()).toBe(true);
    uploadSpy.mockClear();
    await build_({ rollupOptions: {} });
    expect(forcedOf()).toBe(true);
  });

  it('NOT forced for a pinned environment when the user set rollupOptions.output.sourcemap (root or own)', async () => {
    await build(
      {
        build: { rollupOptions: { output: { sourcemap: 'hidden' } } },
        environments: { client: { build: { sourcemap: false } } },
      },
      'client',
    );
    expect(forcedOf()).toBeUndefined();
    uploadSpy.mockClear();
    await build(
      {
        environments: {
          client: { build: { sourcemap: false, rollupOptions: { output: { sourcemap: true } } } },
        },
      },
      'client',
    );
    expect(forcedOf()).toBeUndefined();
  });

  it('NOT forced for a pinned environment with its own rollupOptions: Vite merges, the root output.sourcemap still applies', async () => {
    await build(
      {
        build: { rollupOptions: { output: { sourcemap: 'hidden' } } },
        environments: { client: { build: { sourcemap: false, rollupOptions: { input: 'a.js' } } } },
      },
      'client',
    );
    expect(forcedOf()).toBeUndefined();
  });

  it('an environment output that turns the map OFF wins over the root, so the pinned environment is forced', async () => {
    await build(
      {
        build: { rollupOptions: { output: { sourcemap: 'hidden' } } },
        environments: {
          client: { build: { sourcemap: false, rollupOptions: { output: { sourcemap: false } } } },
        },
      },
      'client',
    );
    expect(forcedOf()).toBe(true);
  });

  it('an environment output ARRAY is concatenated with the root output: the root map setting still applies', async () => {
    await build(
      {
        build: { rollupOptions: { output: { sourcemap: 'hidden' } } },
        environments: {
          client: {
            build: { sourcemap: false, rollupOptions: { output: [{ sourcemap: false }] } },
          },
        },
      },
      'client',
    );
    expect(forcedOf()).toBeUndefined();
  });

  it('a ROOT output array is concatenated with an environment output object too: the root map setting still applies', async () => {
    await build(
      {
        build: { rollupOptions: { output: [{ sourcemap: 'hidden' }] } },
        environments: {
          client: { build: { sourcemap: false, rollupOptions: { output: { sourcemap: false } } } },
        },
      },
      'client',
    );
    expect(forcedOf()).toBeUndefined();
  });

  it('NOT forced for an environment whose own rollupOptions set the map', async () => {
    await build(
      { environments: { ssr: { build: { rollupOptions: { output: { sourcemap: true } } } } } },
      'ssr',
    );
    expect(forcedOf()).toBeUndefined();
  });

  // Vite runs every plugin's `config` hook in sequence and deep-merges the results, so a plugin listed after this one
  // can still decide the maps; `configResolved` states the final config, and the verdict is re-checked against it.
  describe('a later plugin changes the maps after this one forced them on', () => {
    const resolvedAs = async (
      config: ViteConfig,
      resolved: object,
      environment?: string,
    ): Promise<void> => {
      const plugin = make();
      vite(plugin).config(config);
      vite(plugin).configResolved({ isProduction: true, mode: 'production', ...resolved });
      await vite(plugin).writeBundle.call(
        environment === undefined ? undefined : { environment: { name: environment } },
        { dir: '/out' },
      );
    };

    it('stays forced when the resolved config still has the plugin value', async () => {
      await resolvedAs({}, { build: { sourcemap: true } });
      expect(forcedOf()).toBe(true);
    });

    it.each([
      ['hidden', 'hidden'],
      ['inline', 'inline'],
      ['false', false],
    ])('NOT forced when a later plugin resolved build.sourcemap to %s', async (_n, value) => {
      await resolvedAs({}, { build: { sourcemap: value } });
      expect(forcedOf()).toBeUndefined();
    });

    it('NOT forced when a later plugin set rollupOptions.output.sourcemap', async () => {
      await resolvedAs(
        {},
        { build: { sourcemap: true, rollupOptions: { output: { sourcemap: 'hidden' } } } },
      );
      expect(forcedOf()).toBeUndefined();
    });

    it('NOT forced when a later plugin set rolldownOptions.output.sourcemap', async () => {
      await resolvedAs(
        {},
        { build: { sourcemap: true, rolldownOptions: { output: { sourcemap: true } } } },
      );
      expect(forcedOf()).toBeUndefined();
    });

    it('a pinned environment stays forced while its resolved map is the plugin value', async () => {
      await resolvedAs(
        { environments: { client: { build: { sourcemap: false } } }, build: { sourcemap: true } },
        { build: { sourcemap: true }, environments: { client: { build: { sourcemap: true } } } },
        'client',
      );
      expect(forcedOf()).toBe(true);
    });

    it('a pinned environment is NOT forced when a later plugin resolved its map to something else', async () => {
      await resolvedAs(
        { environments: { client: { build: { sourcemap: false } } }, build: { sourcemap: true } },
        {
          build: { sourcemap: true },
          environments: { client: { build: { sourcemap: 'hidden' } } },
        },
        'client',
      );
      expect(forcedOf()).toBeUndefined();
    });

    it('a pinned environment is NOT forced when a later plugin set its output.sourcemap', async () => {
      await resolvedAs(
        { environments: { client: { build: { sourcemap: false } } }, build: { sourcemap: true } },
        {
          build: { sourcemap: true },
          environments: {
            client: {
              build: { sourcemap: true, rollupOptions: { output: { sourcemap: 'hidden' } } },
            },
          },
        },
        'client',
      );
      expect(forcedOf()).toBeUndefined();
    });

    // The Astro shape: the root is forced on (unset), the client environment pinned to `false` and overridden.
    const astro: ViteConfig = { environments: { client: { build: { sourcemap: false } } } };
    const forcedFor = async (
      config: ViteConfig,
      resolvedConfigs: object[],
      environment: string,
    ): Promise<unknown> => {
      uploadSpy.mockClear();
      const plugin = make();
      vite(plugin).config(config);
      for (const resolved of resolvedConfigs) {
        vite(plugin).configResolved({ isProduction: true, mode: 'production', ...resolved });
      }
      await vite(plugin).writeBundle.call({ environment: { name: environment } }, { dir: '/out' });
      return forcedOf();
    };

    it('a pinned environment a later plugin made hidden is NOT forced, and does not fall back to the forced root', async () => {
      const resolved = {
        build: { sourcemap: true },
        environments: {
          client: { build: { sourcemap: 'hidden' } },
          ssr: { build: { sourcemap: true } },
        },
      };
      expect(await forcedFor(astro, [resolved], 'client')).toBeUndefined();
      expect(await forcedFor(astro, [resolved], 'ssr')).toBe(true);
    });

    it('judges each environment by its own resolved build, whichever one createBuilder resolved last', async () => {
      const environments = {
        client: { build: { sourcemap: true } },
        ssr: { build: { sourcemap: 'hidden' } },
      };
      const perEnvironment = [
        { build: { sourcemap: true }, environments },
        { build: { sourcemap: 'hidden' }, environments },
      ];
      expect(await forcedFor({}, perEnvironment, 'client')).toBe(true);
      expect(await forcedFor({}, perEnvironment, 'ssr')).toBeUndefined();
    });

    it('an environment whose resolved build states no sourcemap (only an outDir) keeps the verdict', async () => {
      const resolved = {
        build: { sourcemap: true },
        environments: { client: { build: { outDir: 'dist/client' } } },
      };
      expect(await forcedFor({}, [resolved], 'client')).toBe(true);
    });

    it('a resolved environment that sets output.sourcemap is NOT forced, the others are', async () => {
      const resolved = {
        build: { sourcemap: true },
        environments: {
          client: {
            build: { sourcemap: true, rollupOptions: { output: { sourcemap: 'hidden' } } },
          },
          ssr: { build: { sourcemap: true } },
        },
      };
      expect(await forcedFor({}, [resolved], 'client')).toBeUndefined();
      expect(await forcedFor({}, [resolved], 'ssr')).toBe(true);
    });

    it('an output with no environment name is not released by the build createBuilder patched in for another one', async () => {
      const resolved = {
        build: { sourcemap: 'hidden' },
        environments: { client: { build: { sourcemap: true } } },
      };
      const plugin = make();
      vite(plugin).config({});
      vite(plugin).configResolved({ isProduction: true, mode: 'production', ...resolved });
      await vite(plugin).writeBundle.call(undefined, { dir: '/out' });
      expect(forcedOf()).toBe(true);
    });

    it('a new config pass starts from a clean verdict (a release never outlives its config)', async () => {
      const plugin = make();
      vite(plugin).config({});
      vite(plugin).configResolved({
        isProduction: true,
        mode: 'production',
        build: { sourcemap: 'hidden' },
        environments: { client: { build: { sourcemap: 'hidden' } } },
      });
      vite(plugin).config({});
      await vite(plugin).writeBundle.call({ environment: { name: 'client' } }, { dir: '/out' });
      expect(forcedOf()).toBe(true);
      uploadSpy.mockClear();
      const classic = make();
      vite(classic).config({});
      vite(classic).configResolved({
        isProduction: true,
        mode: 'production',
        build: { sourcemap: 'hidden' },
      });
      vite(classic).config({});
      await vite(classic).writeBundle.call(undefined, { dir: '/out' });
      expect(forcedOf()).toBe(true);
    });

    it('a resolved config that states no build leaves the verdict alone', async () => {
      await resolvedAs({}, {});
      expect(forcedOf()).toBe(true);
    });
  });

  it('a disabled plugin forces nothing', async () => {
    const plugin = make({ disabled: true });
    vite(plugin).config({});
    await vite(plugin).writeBundle.call(undefined, { dir: '/out' });
    expect(forcedOf()).toBeUndefined();
  });
});

describe('Vite: an output nothing will upload loses the maps the plugin turned on', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bugsee-forced-plugin-'));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'assets/a.js.map'), '{}');
    writeFileSync(join(dir, 'assets/other.js.map'), '{}'); // not in the bundle: not this build's
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const abandon = async (config: ViteConfig, options?: BugseePluginOptions) => {
    stampSpy.mockImplementation(async () => {
      throw Object.assign(new Error('map is unreachable'), { unreachableMap: true });
    });
    const notices: string[] = [];
    const plugin = make({ onNotice: (m) => notices.push(m), onError: () => undefined, ...options });
    vite(plugin).config(config);
    const bundle = { 'assets/a.js': {}, 'assets/a.js.map': {} };
    const output = { dir };
    await vite(plugin).generateBundle.handler(output, bundle, true);
    await vite(plugin).writeBundle.call(undefined, output, bundle);
    return notices;
  };

  it('removes the build’s own forced map and says the build is not symbolicated', async () => {
    const notices = await abandon({});
    expect(existsSync(join(dir, 'assets/a.js.map'))).toBe(false);
    expect(existsSync(join(dir, 'assets/other.js.map'))).toBe(true);
    expect(notices.join('\n')).toContain("won't be symbolicated");
    expect(uploadSpy).not.toHaveBeenCalled();
  });

  it('keeps an application asset named *.map (a bundler-copied import, not a generated map)', async () => {
    writeFileSync(join(dir, 'assets/vendor-1.map'), '{}');
    stampSpy.mockImplementation(async () => {
      throw Object.assign(new Error('map is unreachable'), { unreachableMap: true });
    });
    const plugin = make({ onNotice: () => undefined, onError: () => undefined });
    vite(plugin).config({});
    const bundle = {
      'assets/a.js': {},
      'assets/a.js.map': {},
      'assets/vendor-1.map': { type: 'asset', originalFileNames: ['vendor.map'] },
    };
    const output = { dir };
    await vite(plugin).generateBundle.handler(output, bundle, true);
    await vite(plugin).writeBundle.call(undefined, output, bundle);
    expect(existsSync(join(dir, 'assets/vendor-1.map'))).toBe(true);
    expect(existsSync(join(dir, 'assets/a.js.map'))).toBe(false);
  });

  it('tells the upload run only the generated maps as its own files, never an application *.map asset', async () => {
    const plugin = make({ onNotice: () => undefined, onError: () => undefined });
    vite(plugin).config({});
    const bundle = {
      'assets/a.js': { type: 'chunk' },
      'assets/a.js.map': { type: 'asset' },
      'assets/vendor-1.map': { type: 'asset', originalFileNames: ['vendor.map'] },
    };
    const output = { dir };
    await vite(plugin).generateBundle.handler(output, bundle, true);
    await vite(plugin).writeBundle.call(undefined, output, bundle);
    const own = (uploadSpy.mock.calls[0]?.[2] as { ownFiles?: string[] }).ownFiles;
    expect(own).toEqual(['assets/a.js', 'assets/a.js.map']);
  });

  it('announces only generated maps to the sibling outputs', async () => {
    const plugin = make({ onNotice: () => undefined, onError: () => undefined });
    vite(plugin).config({});
    const a = { dir };
    const b = { dir };
    const bundleA = {
      'assets/a.js': { type: 'chunk' },
      'assets/a.js.map': { type: 'asset' },
      'assets/vendor-1.map': { type: 'asset', originalFileNames: ['vendor.map'] },
    };
    const bundleB = { 'assets/b.js': { type: 'chunk' }, 'assets/b.js.map': { type: 'asset' } };
    await vite(plugin).generateBundle.handler(a, bundleA, true);
    await vite(plugin).generateBundle.handler(b, bundleB, true);
    await vite(plugin).writeBundle.call(undefined, b, bundleB);
    const siblings = (uploadSpy.mock.calls[0]?.[2] as { siblingOwnFiles?: string[] })
      .siblingOwnFiles;
    expect(siblings).toEqual(['assets/a.js', 'assets/a.js.map']);
  });

  it('keeps the forced map of a Nitro v3 service output, which Nitro reads back (#623)', async () => {
    stampSpy.mockImplementation(async () => {
      throw Object.assign(new Error('map is unreachable'), { unreachableMap: true });
    });
    const notices: string[] = [];
    const plugin = make({ onNotice: (m) => notices.push(m), onError: () => undefined });
    const hooks = vite(plugin) as unknown as {
      configResolved: (c: object) => void;
    } & ReturnType<typeof vite>;
    hooks.config({});
    hooks.configResolved({
      isProduction: true,
      mode: 'production',
      environments: { client: {}, ssr: {}, nitro: {} },
    });
    const bundle = { 'assets/a.js': {}, 'assets/a.js.map': {} };
    const output = { dir };
    const ssr = { environment: { name: 'ssr', config: { consumer: 'server' } } };
    await vite(plugin).generateBundle.handler.call(ssr, output, bundle, true);
    await vite(plugin).writeBundle.call(ssr, output, bundle);
    expect(existsSync(join(dir, 'assets/a.js.map'))).toBe(true);
    expect(notices.join('\n')).toContain('a later build step reads');
  });

  it('keeps a map the user enabled', async () => {
    await abandon({ build: { sourcemap: true } });
    expect(existsSync(join(dir, 'assets/a.js.map'))).toBe(true);
  });

  it('keeps the maps with deleteMaps: false', async () => {
    await abandon({}, { deleteMaps: false });
    expect(existsSync(join(dir, 'assets/a.js.map'))).toBe(true);
  });
});

describe('esbuild: the upload is told whether the plugin turned the maps on', () => {
  const run = async (initialOptions: Record<string, unknown>, result: object) => {
    const ends: Array<(r: object) => Promise<void>> = [];
    const plugin = make({}, 'esbuild');
    const hooks = plugin.esbuild as unknown as {
      config: (o: object) => void;
      setup: (b: object) => void;
    };
    hooks.config(initialOptions);
    hooks.setup({ initialOptions, onEnd: (cb: (r: object) => Promise<void>) => ends.push(cb) });
    await ends[0]?.(result);
  };
  const outputs = (...files: string[]) => ({
    errors: [],
    metafile: { outputs: Object.fromEntries(files.map((f) => [f, {}])) },
  });

  it('forced when the plugin set sourcemap itself', async () => {
    await run({ outdir: 'dist' }, outputs('dist/a.js', 'dist/a.js.map'));
    expect(forcedOf()).toBe(true);
  });

  it.each([
    'external',
    'linked',
    true,
    false,
  ])('NOT forced when the user set sourcemap: %s', async (value) => {
    await run({ outdir: 'dist', sourcemap: value }, outputs('dist/a.js', 'dist/a.js.map'));
    expect(forcedOf()).toBeUndefined();
  });

  it('one plugin instance serving two builds decides per build', async () => {
    const plugin = make({}, 'esbuild');
    const hooks = plugin.esbuild as unknown as {
      config: (o: object) => void;
      setup: (b: object) => void;
    };
    const ends: Array<(r: object) => Promise<void>> = [];
    const first = { outdir: 'dist' };
    const second = { outdir: 'dist', sourcemap: 'linked' };
    for (const o of [first, second]) {
      hooks.config(o);
      hooks.setup({
        initialOptions: o,
        onEnd: (cb: (r: object) => Promise<void>) => ends.push(cb),
      });
    }
    await ends[0]?.(outputs('dist/a.js', 'dist/a.js.map'));
    await ends[1]?.(outputs('dist/a.js', 'dist/a.js.map'));
    expect([forcedOf(0), forcedOf(1)]).toEqual([true, undefined]);
  });

  it('removes forced maps whose bundle the CLI cannot stamp (outExtension), under their own notice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-forced-esbuild-'));
    try {
      mkdirSync(join(dir, 'dist'));
      writeFileSync(join(dir, 'dist/a.bundle.jsx.map'), '{}');
      const notices: string[] = [];
      const plugin = make({ onNotice: (m) => notices.push(m) }, 'esbuild');
      const ends: Array<(r: object) => Promise<void>> = [];
      const initialOptions = { outdir: 'dist', absWorkingDir: dir };
      const hooks = plugin.esbuild as unknown as {
        config: (o: object) => void;
        setup: (b: object) => void;
      };
      hooks.config(initialOptions);
      hooks.setup({ initialOptions, onEnd: (cb: (r: object) => Promise<void>) => ends.push(cb) });
      await ends[0]?.(outputs('dist/a.bundle.jsx', 'dist/a.bundle.jsx.map'));
      expect(existsSync(resolve(dir, 'dist/a.bundle.jsx.map'))).toBe(false);
      expect(notices.join('\n')).toContain("won't be symbolicated");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('under failOnError a failed removal of a stray map does not replace the real cause', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-forced-esbuild-'));
    try {
      mkdirSync(join(dir, 'dist/a.bundle.jsx.map'), { recursive: true }); // unlink of a directory fails
      const ends: Array<(r: object) => Promise<void>> = [];
      const initialOptions = { outdir: 'dist', absWorkingDir: dir };
      const plugin = make({ failOnError: true }, 'esbuild');
      const hooks = plugin.esbuild as unknown as {
        config: (o: object) => void;
        setup: (b: object) => void;
      };
      hooks.config(initialOptions);
      hooks.setup({ initialOptions, onEnd: (cb: (r: object) => Promise<void>) => ends.push(cb) });
      await expect(
        ends[0]?.(outputs('dist/a.bundle.jsx', 'dist/a.bundle.jsx.map')),
      ).rejects.toThrow('outExtension');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes forced maps of a stylesheet-only build, and the stylesheet maps next to stray ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-forced-esbuild-'));
    try {
      mkdirSync(join(dir, 'dist'));
      writeFileSync(join(dir, 'dist/s.css.map'), '{}');
      const ends: Array<(r: object) => Promise<void>> = [];
      const initialOptions = { outdir: 'dist', absWorkingDir: dir };
      const plugin = make({ onNotice: () => undefined }, 'esbuild');
      const hooks = plugin.esbuild as unknown as {
        config: (o: object) => void;
        setup: (b: object) => void;
      };
      hooks.config(initialOptions);
      hooks.setup({ initialOptions, onEnd: (cb: (r: object) => Promise<void>) => ends.push(cb) });
      await ends[0]?.(outputs('dist/s.css', 'dist/s.css.map'));
      expect(existsSync(join(dir, 'dist/s.css.map'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('under failOnError a failed removal of a stylesheet map is reported, not lost', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-forced-esbuild-'));
    try {
      mkdirSync(join(dir, 'dist/s.css.map'), { recursive: true }); // unlink of a directory fails
      const onError = vi.fn();
      const ends: Array<(r: object) => Promise<void>> = [];
      const initialOptions = { outdir: 'dist', absWorkingDir: dir };
      const plugin = make({ failOnError: true, onError }, 'esbuild');
      const hooks = plugin.esbuild as unknown as {
        config: (o: object) => void;
        setup: (b: object) => void;
      };
      hooks.config(initialOptions);
      hooks.setup({ initialOptions, onEnd: (cb: (r: object) => Promise<void>) => ends.push(cb) });
      await ends[0]?.(outputs('dist/s.css', 'dist/s.css.map'));
      expect(onError).toHaveBeenCalledOnce();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes forced stray maps when a copied .js asset makes the script list non-empty but the map list empty', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-forced-esbuild-'));
    try {
      mkdirSync(join(dir, 'dist'));
      writeFileSync(join(dir, 'dist/copy.js'), 'x');
      writeFileSync(join(dir, 'dist/a.bundle.jsx.map'), '{}');
      const ends: Array<(r: object) => Promise<void>> = [];
      const initialOptions = { outdir: 'dist', absWorkingDir: dir };
      const plugin = make({ onNotice: () => undefined }, 'esbuild');
      const hooks = plugin.esbuild as unknown as {
        config: (o: object) => void;
        setup: (b: object) => void;
      };
      hooks.config(initialOptions);
      hooks.setup({ initialOptions, onEnd: (cb: (r: object) => Promise<void>) => ends.push(cb) });
      await ends[0]?.(outputs('dist/copy.js', 'dist/a.bundle.jsx', 'dist/a.bundle.jsx.map'));
      expect(existsSync(join(dir, 'dist/a.bundle.jsx.map'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hands stray maps to the run (to be removed on any outcome) only when the plugin forced the maps', async () => {
    const files = (call: number) =>
      (uploadSpy.mock.calls[call]?.[2] as { files?: { strayMaps?: string[] } }).files?.strayMaps;
    await run({ outdir: 'dist' }, outputs('dist/a.js', 'dist/a.js.map', 'dist/o.txt.map'));
    await run(
      { outdir: 'dist', sourcemap: 'external' },
      outputs('dist/a.js', 'dist/a.js.map', 'dist/o.txt.map'),
    );
    expect(files(0)?.some((f) => f.endsWith('o.txt.map'))).toBe(true);
    expect(files(1)).toBeUndefined();
  });

  it('never treats a copied asset that is named like a map as a stray map (it is the application, not a map)', async () => {
    const files = () =>
      (uploadSpy.mock.calls.at(-1)?.[2] as { files?: { strayMaps?: string[] } }).files?.strayMaps;
    await run(
      { outdir: 'dist' },
      {
        errors: [],
        metafile: {
          outputs: {
            'dist/a.js': {},
            'dist/a.js.map': {},
            'dist/vendor-1.map': { inputs: { 'vendor.map': { bytesInOutput: 5 } } },
            'dist/o.txt.map': {},
          },
        },
      },
    );
    expect(files()?.some((f) => f.endsWith('vendor-1.map'))).toBe(false);
    expect(files()?.some((f) => f.endsWith('o.txt.map'))).toBe(true);
  });

  it('does not force maps on with write: false (nobody here could sweep them)', () => {
    const initialOptions: Record<string, unknown> = { outdir: 'dist', write: false };
    const hooks = make({}, 'esbuild').esbuild as unknown as { config: (o: object) => void };
    hooks.config(initialOptions);
    expect(initialOptions.sourcemap).toBeUndefined();
  });

  it('keeps stray maps the user asked for', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-forced-esbuild-'));
    try {
      mkdirSync(join(dir, 'dist'));
      writeFileSync(join(dir, 'dist/a.bundle.jsx.map'), '{}');
      const ends: Array<(r: object) => Promise<void>> = [];
      const initialOptions = { outdir: 'dist', absWorkingDir: dir, sourcemap: 'external' };
      const plugin = make({ onNotice: () => undefined }, 'esbuild');
      const hooks = plugin.esbuild as unknown as {
        config: (o: object) => void;
        setup: (b: object) => void;
      };
      hooks.config(initialOptions);
      hooks.setup({ initialOptions, onEnd: (cb: (r: object) => Promise<void>) => ends.push(cb) });
      await ends[0]?.(outputs('dist/a.bundle.jsx', 'dist/a.bundle.jsx.map'));
      expect(existsSync(resolve(dir, 'dist/a.bundle.jsx.map'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
