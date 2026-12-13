import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ownPackageVersion,
  type ResolvedPluginOptions,
  SizeCheckError,
} from '@bugsee/bundler-plugin-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCompiledHandler, resolveServerSourceMaps } from './source-maps';

const NOENV = { env: {} as Record<string, string | undefined> };

describe('resolveServerSourceMaps', () => {
  it('records the Nuxt it runs under and the @bugsee/nuxt that drove it, for build_metadata', () => {
    const r = resolveServerSourceMaps(true, 'tok', '/p', NOENV, '4.1.0');
    expect(r).toMatchObject({ framework: { name: 'nuxt', version: '4.1.0' } });
    expect(r?.pluginVersion).toBe(ownPackageVersion('@bugsee/nuxt', { url: import.meta.url }));
    expect(r?.pluginVersion).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('leaves the Nuxt version unknown when it is not given, and lets the options override both', () => {
    expect(resolveServerSourceMaps(true, 'tok', '/p', NOENV)?.framework).toEqual({
      name: 'nuxt',
      version: undefined,
    });
    expect(
      resolveServerSourceMaps(
        { framework: { name: 'x', version: '1' }, pluginVersion: '7.7.7' },
        'tok',
        '/p',
        NOENV,
        '4.1.0',
      ),
    ).toMatchObject({ framework: { name: 'x', version: '1' }, pluginVersion: '7.7.7' });
  });

  it('is off unless asked (undefined / false)', () => {
    expect(resolveServerSourceMaps(undefined, 'tok', '/p', NOENV)).toBeUndefined();
    expect(resolveServerSourceMaps(false, 'tok', '/p', NOENV)).toBeUndefined();
  });

  it('`true` takes the runtime token, uploads for real and deletes maps by default', () => {
    const r = resolveServerSourceMaps(true, 'tok', '/p', NOENV);
    expect(r).toMatchObject({
      enabled: true,
      appToken: 'tok',
      deleteMaps: true,
      dryRun: false,
      projectRoot: '/p',
    });
  });

  it('plugin options override the runtime token and defaults', () => {
    const r = resolveServerSourceMaps(
      { appToken: 'build-tok', deleteMaps: false, projectRoot: '/repo', failOnError: true },
      'tok',
      '/p',
      NOENV,
    );
    expect(r).toMatchObject({
      appToken: 'build-tok',
      deleteMaps: false,
      projectRoot: '/repo',
      failOnError: true,
    });
  });

  it('`disabled: true` resolves to a disabled plugin', () => {
    expect(resolveServerSourceMaps({ disabled: true }, 'tok', '/p', NOENV)?.enabled).toBe(false);
  });

  it('an empty runtime token leaves the upload disabled (no token, no upload)', () => {
    expect(resolveServerSourceMaps(true, '', '/p', NOENV)?.enabled).toBe(false);
  });

  it('reads the build env for fields the options leave out', () => {
    const r = resolveServerSourceMaps(true, 'tok', '/p', {
      env: { BUGSEE_ENDPOINT: 'https://collector.test' },
    });
    expect(r?.endpoint).toBe('https://collector.test');
  });

  it('BUGSEE_APP_TOKEN in the env beats the runtime token', () => {
    const r = resolveServerSourceMaps(true, 'runtime', '/p', {
      env: { BUGSEE_APP_TOKEN: 'envtok' },
    });
    expect(r?.appToken).toBe('envtok');
  });

  it('an explicit sourceMaps.appToken beats both', () => {
    const r = resolveServerSourceMaps({ appToken: 'opt' }, 'runtime', '/p', {
      env: { BUGSEE_APP_TOKEN: 'envtok' },
    });
    expect(r?.appToken).toBe('opt');
  });

  it('a disabled plugin does not fall back to the runtime token', () => {
    expect(resolveServerSourceMaps({ disabled: true }, 'runtime', '/p', NOENV)?.appToken).toBe('');
  });

  it('labels the upload with the Nuxt project version, not the process cwd', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-nuxt-'));
    try {
      writeFileSync(join(dir, 'package.json'), '{"name":"app","version":"7.7.7"}');
      expect(resolveServerSourceMaps(true, 'tok', dir, NOENV)?.appVersion).toBe('7.7.7');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('process.env default', () => {
    afterEach(() => vi.unstubAllEnvs());
    it('is read when no env is injected', () => {
      vi.stubEnv('BUGSEE_ENDPOINT', 'https://proc.test');
      expect(resolveServerSourceMaps(true, 'tok', '/nonexistent-dir')?.endpoint).toBe(
        'https://proc.test',
      );
    });
  });

  describe('env file', () => {
    const dirs: string[] = [];
    const project = (content: string): string => {
      const dir = mkdtempSync(join(tmpdir(), 'bugsee-nuxt-'));
      dirs.push(dir);
      writeFileSync(join(dir, '.env.bugsee-build-plugin'), content);
      return dir;
    };
    afterEach(() => {
      for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    });

    it('reads .env.bugsee-build-plugin from the project dir', () => {
      const dir = project('BUGSEE_APP_VERSION=9.9.9\n');
      expect(resolveServerSourceMaps(true, 'tok', dir, NOENV)?.appVersion).toBe('9.9.9');
    });

    it('does not read it for a disabled plugin', () => {
      const dir = project('BUGSEE_APP_VERSION=9.9.9\n');
      expect(resolveServerSourceMaps({ disabled: true }, 'tok', dir, NOENV)?.appVersion).toBe(
        '0.0.0',
      );
    });

    it('reports an unreadable env file through onNotice, with the [bugsee] prefix', () => {
      const dir = project('not a key value line');
      const onNotice = vi.fn();
      resolveServerSourceMaps({ onNotice }, 'tok', dir, NOENV);
      expect(onNotice).toHaveBeenCalledTimes(1);
      expect(onNotice.mock.calls[0]?.[0]).toMatch(/^\[bugsee\] /);
    });

    it('contains a throwing onNotice', () => {
      const dir = project('not a key value line');
      expect(() =>
        resolveServerSourceMaps(
          {
            onNotice: () => {
              throw new Error('logger down');
            },
          },
          'tok',
          dir,
          NOENV,
        ),
      ).not.toThrow();
    });

    it('falls back to console.warn for that notice', () => {
      const dir = project('not a key value line');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      resolveServerSourceMaps(true, 'tok', dir, NOENV);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });
  });
});

function resolved(over: Partial<ResolvedPluginOptions> = {}): ResolvedPluginOptions {
  return { enabled: true, failOnError: false, ...over } as ResolvedPluginOptions;
}
const prod = { options: { output: { serverDir: '/out/.output/server' } } };

describe('createCompiledHandler', () => {
  it('uploads the finished SERVER output dir as a production build', async () => {
    const upload = vi.fn(async () => undefined);
    const r = resolved();
    await createCompiledHandler(r, { upload })(prod);
    expect(upload).toHaveBeenCalledWith(r, '/out/.output/server', {
      bundler: { isProduction: true, configuration: 'production' },
    });
  });

  it('does nothing on a dev rebuild', async () => {
    const upload = vi.fn(async () => undefined);
    await createCompiledHandler(resolved(), { upload })({
      options: { dev: true, output: { serverDir: '/x' } },
    });
    expect(upload).not.toHaveBeenCalled();
  });

  it('does nothing on a static build (no server output is written)', async () => {
    const upload = vi.fn(async () => undefined);
    await createCompiledHandler(resolved(), { upload })({
      options: { static: true, output: { serverDir: '/x' } },
    });
    expect(upload).not.toHaveBeenCalled();
  });

  it('does nothing without a server dir', async () => {
    const upload = vi.fn(async () => undefined);
    await createCompiledHandler(resolved(), { upload })({ options: {} });
    expect(upload).not.toHaveBeenCalled();
  });

  it('does nothing when the plugin is disabled', async () => {
    const upload = vi.fn(async () => undefined);
    await createCompiledHandler(resolved({ enabled: false }), { upload })(prod);
    expect(upload).not.toHaveBeenCalled();
  });

  it('contains an upload failure and reports it through onError', async () => {
    const boom = new Error('boom');
    const onError = vi.fn();
    await expect(
      createCompiledHandler(resolved({ onError }), {
        upload: async () => {
          throw boom;
        },
      })(prod),
    ).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('contains a throwing onError too (failOnError is the only way to stop the build)', async () => {
    await expect(
      createCompiledHandler(
        resolved({
          onError: () => {
            throw new Error('logger down');
          },
        }),
        {
          upload: async () => {
            throw new Error('boom');
          },
        },
      )(prod),
    ).resolves.toBeUndefined();
  });

  it('falls back to a console warning when there is no onError', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await createCompiledHandler(resolved(), {
      upload: async () => {
        throw new Error('nope');
      },
    })(prod);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('server source-map upload skipped'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('nope'));
    warn.mockRestore();
  });

  it('rethrows only with failOnError', async () => {
    const boom = new Error('boom');
    await expect(
      createCompiledHandler(resolved({ failOnError: true }), {
        upload: async () => {
          throw boom;
        },
      })(prod),
    ).rejects.toBe(boom);
  });

  it('rethrows a size-check FAIL even without failOnError', async () => {
    const fail = new SizeCheckError('Bugsee size check: grew', {
      outcome: 'fail',
      deltaBytes: 1,
      deltaPercent: 1,
    });
    const onError = vi.fn();
    await expect(
      createCompiledHandler(resolved({ onError }), {
        upload: async () => {
          throw fail;
        },
      })(prod),
    ).rejects.toBe(fail);
    expect(onError).not.toHaveBeenCalled();
  });

  it('defaults to the real runPluginUpload (a disabled plugin is a no-op)', async () => {
    await expect(
      createCompiledHandler(resolved({ enabled: false }))(prod),
    ).resolves.toBeUndefined();
  });
});
