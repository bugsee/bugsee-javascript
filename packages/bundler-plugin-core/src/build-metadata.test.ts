import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BUILD_METADATA_LIMITS,
  detectViteFramework,
  formatBuildSdk,
  formatBuildSystem,
  installedPackageVersion,
  ownPackageVersion,
  resolveBuildMetadata,
  resolveMachineLabel,
} from './build-metadata';
import type { RunBugseeCliOptions, SpawnResult } from './run-cli';

const ok = (stdout: string): SpawnResult => ({ code: 0, stdout, stderr: '' });

describe('formatBuildSystem', () => {
  it.each([
    [{ name: 'vite', version: '7.1.3' }, 'vite 7.1.3'],
    [{ name: 'rollup', version: '4.50.0' }, 'rollup 4.50.0'],
    [{ name: 'webpack', version: '5.101.0' }, 'webpack 5.101.0'],
    [{ name: 'rspack', version: '1.5.0' }, 'rspack 1.5.0'],
    [{ name: 'esbuild', version: '0.25.9' }, 'esbuild 0.25.9'],
    [{ name: 'angular-cli', version: '21.0.0' }, 'angular-cli 21.0.0'],
    [{ name: 'turbopack', version: '16.0.1', via: 'next' }, 'turbopack (next 16.0.1)'],
  ])('%j -> %s', (component, expected) => {
    expect(formatBuildSystem(component)).toBe(expected);
  });

  it('is unknown without a version, rather than a bare name that is not a version', () => {
    expect(formatBuildSystem({ name: 'vite' })).toBeUndefined();
    expect(formatBuildSystem({ name: 'vite', version: '  ' })).toBeUndefined();
    expect(formatBuildSystem(undefined)).toBeUndefined();
  });

  it('stays inside the appserver cap: a long canary degrades the Turbopack form instead of being cut mid-version', () => {
    const out = formatBuildSystem({
      name: 'turbopack',
      version: '16.0.1-canary.123',
      via: 'next',
    });
    expect(out).toBe('turbopack/next 16.0.1-canary.123');
    expect(out?.length).toBeLessThanOrEqual(BUILD_METADATA_LIMITS.build_system_version);
  });

  it('keeps a form of exactly the cap (the boundary is inclusive)', () => {
    // `vite ` is 5 characters: a 27-character version makes exactly 32.
    const out = formatBuildSystem({ name: 'vite', version: '9'.repeat(27) });
    expect(out).toBe(`vite ${'9'.repeat(27)}`);
    expect(out).toHaveLength(32);
  });

  it('leaves the value out when no form fits, rather than cutting a version mid-way', () => {
    expect(formatBuildSystem({ name: 'vite', version: '1'.repeat(60) })).toBeUndefined();
    expect(
      formatBuildSystem({
        name: 'turbopack',
        version: `16.0.1-canary.${'9'.repeat(20)}`,
        via: 'next',
      }),
    ).toBeUndefined();
  });
});

describe('formatBuildSdk', () => {
  it('joins the framework and the runtime', () => {
    expect(formatBuildSdk({ name: 'next', version: '16.0.1' }, '22.20.0')).toBe(
      'next 16.0.1; node 22.20.0',
    );
  });
  it('is just the runtime without a framework, or with one of unknown version', () => {
    expect(formatBuildSdk(undefined, '22.20.0')).toBe('node 22.20.0');
    expect(formatBuildSdk({ name: 'next' }, '22.20.0')).toBe('node 22.20.0');
  });
  it('is the framework alone when the runtime is unknown, and unknown when neither is', () => {
    expect(formatBuildSdk({ name: 'nuxt', version: '4.1.0' }, '')).toBe('nuxt 4.1.0');
    expect(formatBuildSdk(undefined, undefined)).toBeUndefined();
  });
  it('respects the 64-character cap by dropping a framework that does not fit, never cutting it', () => {
    expect(formatBuildSdk({ name: 'next', version: '9'.repeat(80) }, '22.20.0')).toBe(
      'node 22.20.0',
    );
    expect(formatBuildSdk({ name: 'next', version: '9'.repeat(80) }, '')).toBeUndefined();
    const fits = formatBuildSdk({ name: 'next', version: '9'.repeat(40) }, '22.20.0');
    expect(fits).toBe(`next ${'9'.repeat(40)}; node 22.20.0`);
    expect(fits?.length).toBeLessThanOrEqual(BUILD_METADATA_LIMITS.build_sdk_version);
  });
});

describe('runtime in build_sdk_version', () => {
  it('names the runtime it is given', () => {
    expect(formatBuildSdk(undefined, '1.3.0', 'bun')).toBe('bun 1.3.0');
  });
  it('keeps an explicitly given Node version even on Bun', async () => {
    const versions = process.versions as Record<string, string | undefined>;
    const saved = versions.bun;
    Object.defineProperty(process.versions, 'bun', { value: '1.3.0', configurable: true });
    try {
      const metadata = await resolveBuildMetadata({
        context: {},
        nodeVersion: '22.20.0',
        run: async () => ok(''),
      });
      expect(metadata?.build_sdk_version).toBe('node 22.20.0');
    } finally {
      if (saved === undefined) delete versions.bun;
      else Object.defineProperty(process.versions, 'bun', { value: saved, configurable: true });
    }
  });

  it('names Bun, not the Node version Bun claims, when running on Bun', async () => {
    const versions = process.versions as Record<string, string | undefined>;
    const saved = versions.bun;
    Object.defineProperty(process.versions, 'bun', { value: '1.3.0', configurable: true });
    try {
      const metadata = await resolveBuildMetadata({ context: {}, run: async () => ok('') });
      expect(metadata?.build_sdk_version).toBe('bun 1.3.0');
    } finally {
      if (saved === undefined) delete versions.bun;
      else Object.defineProperty(process.versions, 'bun', { value: saved, configurable: true });
    }
  });
});

describe('resolveMachineLabel', () => {
  it('asks the CLI, whose cascade is the Android one, and trims its output', async () => {
    const seen: Array<{ args: string[]; options: RunBugseeCliOptions }> = [];
    const label = await resolveMachineLabel(async (args, options) => {
      seen.push({ args, options });
      return ok('gitlab-ci:shared-runner\n');
    }, '/proj');
    expect(label).toBe('gitlab-ci:shared-runner');
    expect(seen[0]?.args).toEqual(['build-env', 'machine-label']);
    expect(seen[0]?.options.cwd).toBe('/proj');
    expect(seen[0]?.options.timeoutMs).toBeGreaterThan(0);
  });
  it('is unknown for an empty answer or a failing CLI', async () => {
    expect(await resolveMachineLabel(async () => ok('  \n'))).toBeUndefined();
    expect(
      await resolveMachineLabel(async () => {
        throw new Error('old cli');
      }),
    ).toBeUndefined();
  });
  it('is clamped to the cap', async () => {
    const label = await resolveMachineLabel(async () => ok('h'.repeat(400)));
    expect(label).toHaveLength(BUILD_METADATA_LIMITS.machine);
  });
});

describe('resolveBuildMetadata', () => {
  const run = async (): Promise<SpawnResult> => ok('ci:box\n');

  it('assembles all four fields, an integration`s plugin version winning over the core default', async () => {
    expect(
      await resolveBuildMetadata({
        context: {
          buildSystem: { name: 'webpack', version: '5.101.0' },
          framework: { name: 'next', version: '16.0.1' },
          pluginVersion: '0.9.9',
        },
        defaultPluginVersion: '0.1.0',
        nodeVersion: '22.20.0',
        run,
      }),
    ).toEqual({
      machine: 'ci:box',
      plugin_version: '0.9.9',
      build_system_version: 'webpack 5.101.0',
      build_sdk_version: 'next 16.0.1; node 22.20.0',
    });
  });

  it('defaults the plugin version to the core`s own and the runtime to the running Node', async () => {
    const metadata = await resolveBuildMetadata({ context: {}, run: async () => ok('') });
    expect(metadata).toEqual({
      plugin_version: ownPackageVersion(),
      build_sdk_version: `node ${process.versions.node}`,
    });
  });

  it('leaves out a plugin version longer than the cap rather than cutting it', async () => {
    const metadata = await resolveBuildMetadata({
      context: { pluginVersion: '1'.repeat(65) },
      nodeVersion: '',
      run: async () => ok(''),
    });
    expect(metadata).toBeUndefined();
  });

  it('is undefined when nothing is known', async () => {
    expect(
      await resolveBuildMetadata({
        context: {},
        defaultPluginVersion: '',
        nodeVersion: '',
        run: async () => ok(''),
      }),
    ).toBeUndefined();
  });
});

describe('package version lookups', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'bugsee-meta-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('installedPackageVersion walks up to the nearest node_modules copy', async () => {
    await mkdir(join(root, 'node_modules', '@angular', 'cli'), { recursive: true });
    await writeFile(
      join(root, 'node_modules', '@angular', 'cli', 'package.json'),
      JSON.stringify({ version: '21.0.0' }),
    );
    await mkdir(join(root, 'apps', 'web'), { recursive: true });
    expect(installedPackageVersion('@angular/cli', join(root, 'apps', 'web'))).toBe('21.0.0');
  });

  it('installedPackageVersion is undefined when absent, unparseable or versionless', async () => {
    expect(installedPackageVersion('@bugsee/nonexistent-pkg-xyz', root)).toBeUndefined();
    await mkdir(join(root, 'node_modules', 'bad'), { recursive: true });
    await writeFile(join(root, 'node_modules', 'bad', 'package.json'), '{nope');
    expect(installedPackageVersion('bad', root)).toBeUndefined();
    await mkdir(join(root, 'node_modules', 'nover'), { recursive: true });
    await writeFile(join(root, 'node_modules', 'nover', 'package.json'), '{}');
    expect(installedPackageVersion('nover', root)).toBeUndefined();
  });

  it('ownPackageVersion finds the named package above the given file', async () => {
    await mkdir(join(root, 'dist'), { recursive: true });
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: '@bugsee/fake', version: '3.2.1' }),
    );
    const url = pathToFileURL(join(root, 'dist', 'index.js')).href;
    expect(ownPackageVersion('@bugsee/fake', { url })).toBe('3.2.1');
    expect(ownPackageVersion('@bugsee/other', { url })).toBeUndefined();
  });

  it('ownPackageVersion never throws without a location (the CommonJS build has no import.meta.url)', async () => {
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: '@bugsee/fake', version: '3.2.1' }),
    );
    expect(ownPackageVersion('@bugsee/fake', {})).toBeUndefined();
    // ...and falls back to the directory the CommonJS build knows instead.
    expect(ownPackageVersion('@bugsee/fake', { dir: root })).toBe('3.2.1');
    expect(ownPackageVersion('@bugsee/fake', { url: 'not a file url', dir: root })).toBe('3.2.1');
  });

  it('works from a real CommonJS bundle, where esbuild leaves import.meta.url undefined', async () => {
    const out = join(root, 'cjs');
    await mkdir(out, { recursive: true });
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: '@bugsee/bundler-plugin-core', version: '4.5.6' }),
    );
    const { build } = await import('esbuild');
    await build({
      entryPoints: [join(import.meta.dirname, 'build-metadata.ts')],
      outfile: join(out, 'bm.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      logLevel: 'silent',
      external: ['node:*'],
    });
    const { createRequire } = await import('node:module');
    const mod = createRequire(join(out, 'x.cjs'))(join(out, 'bm.cjs')) as {
      ownPackageVersion: (name?: string) => string | undefined;
    };
    expect(mod.ownPackageVersion()).toBe('4.5.6');
  });

  it('ownPackageVersion defaults to this package, read from its manifest', () => {
    expect(ownPackageVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('detectViteFramework', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'bugsee-fw-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const install = async (pkg: string, version: string) => {
    await mkdir(join(root, 'node_modules', pkg), { recursive: true });
    await writeFile(join(root, 'node_modules', pkg, 'package.json'), JSON.stringify({ version }));
  };
  const plugins = (...names: string[]) => names.map((name) => ({ name }));

  // The names are the REAL ones each framework registers: read from the installed packages (SvelteKit, Astro, Nuxt) and from
  // the published `@react-router/dev` 8.5.4 / `@remix-run/dev` 2.17.5 tarballs (no fixture of either is installed here).
  it.each([
    [
      'sveltekit',
      '@sveltejs/kit',
      ['vite-plugin-svelte', 'vite-plugin-sveltekit-setup', 'vite-plugin-sveltekit-compile'],
    ],
    ['astro', 'astro', ['astro:build', 'vite:define']],
    ['astro', 'astro', ['astro:content-imports']],
    ['react-router', '@react-router/dev', ['react-router']],
    ['react-router', '@react-router/dev', ['react-router:dot-server']],
    ['react-router', '@react-router/dev', ['react-router/rsc']],
    ['react-router', '@react-router/dev', ['react-router/rsc/typegen']],
    ['remix', '@remix-run/dev', ['remix']],
    ['remix', '@remix-run/dev', ['remix-virtual-modules']],
    ['remix', '@remix-run/dev', ['remix-dot-server']],
    ['remix', '@remix-run/dev', ['remix-route-exports']],
    ['nuxt', 'nuxt', ['vite:vue', 'nuxt:components', 'nuxt:head']],
    [
      'react-router',
      '@react-router/dev',
      ['react-router', 'react-router:dot-server', 'react-router:route-exports'],
    ],
    ['remix', '@remix-run/dev', ['remix', 'remix-dot-server', 'remix-route-exports']],
  ])('recognises %s from its plugin names and reports the installed version', async (name, pkg, names) => {
    await install(pkg, '9.8.7');
    expect(detectViteFramework(plugins(...names), root)).toEqual({ name, version: '9.8.7' });
  });

  it('never guesses: a framework without an installed version, or no evidence, is undefined', async () => {
    expect(detectViteFramework(plugins('astro:build'), root)).toBeUndefined();
    await install('astro', '5.0.0');
    await install('nuxt', '4.0.0');
    await install('@sveltejs/kit', '2.0.0');
    await install('@react-router/dev', '8.0.0');
    await install('@remix-run/dev', '2.0.0');
    expect(
      detectViteFramework(
        plugins(
          'vite:vue',
          'react-router-like',
          'astroid',
          'astro',
          'nuxt',
          'nuxtjs-other',
          'vite-plugin-sveltekit',
          'react-router-build-end',
          'remix-flat-routes',
          'remixed',
          'react-router/other',
          'react-router/rscx',
        ),
        root,
      ),
    ).toBeUndefined();
    expect(detectViteFramework([], root)).toBeUndefined();
    expect(detectViteFramework(undefined, root)).toBeUndefined();
    expect(detectViteFramework([{}, { name: 1 }, null] as never, root)).toBeUndefined();
    expect(detectViteFramework(plugins('astro:build'), undefined)).toBeUndefined();
  });

  it('is ambiguous (omitted) when two frameworks both claim the build', async () => {
    await install('astro', '5.0.0');
    await install('nuxt', '4.0.0');
    expect(detectViteFramework(plugins('astro:build', 'nuxt:head'), root)).toBeUndefined();
  });
});
