import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ResolvedPluginOptions } from '@bugsee/bundler-plugin-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCompiledHandler, resolveServerSourceMaps } from './source-maps';

const NOENV = { env: {} as Record<string, string | undefined> };

describe('resolveServerSourceMaps', () => {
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

  it('defaults to process.env', () => {
    vi.stubEnv('BUGSEE_ENDPOINT', 'https://proc.test');
    expect(resolveServerSourceMaps(true, 'tok', '/nonexistent-dir')?.endpoint).toBe(
      'https://proc.test',
    );
    vi.unstubAllEnvs();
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
      expect(resolveServerSourceMaps({ disabled: true }, 'tok', dir, NOENV)?.appVersion).not.toBe(
        '9.9.9',
      );
    });

    it('reports an unreadable env file through onNotice, with the [bugsee] prefix', () => {
      const dir = project('not a key value line');
      const onNotice = vi.fn();
      resolveServerSourceMaps({ onNotice }, 'tok', dir, NOENV);
      expect(onNotice).toHaveBeenCalledTimes(1);
      expect(onNotice.mock.calls[0]?.[0]).toMatch(/^\[bugsee\] /);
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

  it('defaults to the real runPluginUpload (a disabled plugin is a no-op)', async () => {
    await expect(
      createCompiledHandler(resolved({ enabled: false }))(prod),
    ).resolves.toBeUndefined();
  });
});
