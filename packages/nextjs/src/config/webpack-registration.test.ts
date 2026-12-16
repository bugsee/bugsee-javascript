import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SizeCheckError } from '@bugsee/bundler-plugin-core';
import { describe, expect, it, vi } from 'vitest';
import type { BuildFiles } from './build-files';
import type { BugseeNextContext } from './context';
import {
  ensureWebpackBuildRegistered,
  markRegistered,
  REGISTERED_MARKER,
} from './webpack-registration';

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
      registerBuild: 'release',
      failOnError: false,
      ...overrides,
    } as BugseeNextContext['resolved'],
    serverSourceMaps: true,
    deleteServerMaps: false,
    say: vi.fn(),
    ...extra,
  };
}

const metadata = { projectDir: p('/app'), distDir: p('/app/.next') };

function setup(map: Record<string, BuildFiles>, marked = false) {
  return {
    upload: vi.fn(async () => undefined) as never,
    collect: vi.fn(async (dir: string) => map[dir] ?? none),
    consume: vi.fn(async () => marked),
  };
}

describe('markRegistered', () => {
  it('writes the marker, carrying the build\u2019s nonce, into the distDir, creating it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bugsee-mark-'));
    try {
      const dist = join(root, 'nested', '.next');
      await markRegistered(dist, 'abc');
      expect(existsSync(join(dist, REGISTERED_MARKER))).toBe(true);
      expect(readFileSync(join(dist, REGISTERED_MARKER), 'utf8')).toBe('abc');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'replaces a read-only marker an earlier build kept (cleanDistDir: false), so this build is not registered twice',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'bugsee-mark-'));
      const dist = join(root, '.next');
      try {
        await markRegistered(dist, 'earlier-build');
        chmodSync(join(dist, REGISTERED_MARKER), 0o444);
        await markRegistered(dist, 'this-build');
        expect(readFileSync(join(dist, REGISTERED_MARKER), 'utf8')).toBe('this-build');
        expect(readdirSync(dist)).toEqual([REGISTERED_MARKER]); // no staging file left behind
        const { consume: _mock, ...real } = setup({ [join(dist, 'server')]: files('s') });
        await ensureWebpackBuildRegistered(
          context(),
          { projectDir: root, distDir: dist },
          { ...real, nonce: 'this-build' },
        );
        expect((real.upload as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('leaves no staging file behind when the marker cannot be put in place', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bugsee-mark-'));
    const dist = join(root, '.next');
    try {
      // a non-empty directory where the marker should go: the staging file is written, the rename is refused
      mkdirSync(join(dist, REGISTERED_MARKER), { recursive: true });
      writeFileSync(join(dist, REGISTERED_MARKER, 'occupied'), '');
      await expect(markRegistered(dist, 'n')).resolves.toBeUndefined();
      expect(readdirSync(dist)).toEqual([REGISTERED_MARKER]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'does not throw when not even the staging file can be written (a read-only distDir)',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'bugsee-mark-'));
      const dist = join(root, '.next');
      try {
        mkdirSync(dist);
        chmodSync(dist, 0o500);
        await expect(markRegistered(dist, 'n')).resolves.toBeUndefined();
        expect(readdirSync(dist)).toEqual([]);
      } finally {
        chmodSync(dist, 0o700);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('never throws (a missing marker costs a second registration, not the build)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bugsee-mark-'));
    try {
      writeFileSync(join(root, 'file'), '');
      await expect(markRegistered(join(root, 'file', 'under-a-file'))).resolves.toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ensureWebpackBuildRegistered', () => {
  it('does nothing when disabled', async () => {
    const d = setup({});
    await ensureWebpackBuildRegistered(context({ enabled: false }), metadata, d);
    expect(d.consume).not.toHaveBeenCalled();
    expect(d.upload).not.toHaveBeenCalled();
  });

  it('does nothing when a compilation already registered (the marker was there)', async () => {
    const d = setup({ [p('/app/.next/server')]: files('s') }, true);
    await ensureWebpackBuildRegistered(context(), metadata, d);
    expect(d.consume).toHaveBeenCalledWith(p('/app/.next'), '');
    expect(d.collect).not.toHaveBeenCalled();
    expect(d.upload).not.toHaveBeenCalled();
  });

  it('consumes the real marker: present once, so the build is not registered twice', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bugsee-mark-'));
    try {
      const dist = join(root, '.next');
      await markRegistered(dist);
      const d = setup({ [join(dist, 'server')]: files('s') });
      const real = { upload: d.upload, collect: d.collect };
      await ensureWebpackBuildRegistered(context(), { projectDir: root, distDir: dist }, real);
      expect(d.upload).not.toHaveBeenCalled();
      expect(existsSync(join(dist, REGISTERED_MARKER))).toBe(false);
      // No marker left: the next call registers.
      await ensureWebpackBuildRegistered(context(), { projectDir: root, distDir: dist }, real);
      expect(d.upload).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('hands over this build\u2019s identity, so another build\u2019s marker can be told apart', async () => {
    const d = { ...setup({}), nonce: 'n-1' };
    await ensureWebpackBuildRegistered(context(), metadata, d);
    expect(d.consume).toHaveBeenCalledWith(p('/app/.next'), 'n-1');
  });

  describe('a marker left by ANOTHER build (`cleanDistDir: false`, or a build that died after compiling)', () => {
    const attempt = async (written: string, current: string): Promise<boolean> => {
      const root = mkdtempSync(join(tmpdir(), 'bugsee-mark-'));
      try {
        const dist = join(root, '.next');
        await markRegistered(dist, written);
        const { consume: _mock, ...real } = setup({ [join(dist, 'server')]: files('s') });
        await ensureWebpackBuildRegistered(
          context(),
          { projectDir: root, distDir: dist },
          { ...real, nonce: current },
        );
        expect(existsSync(join(dist, REGISTERED_MARKER)), 'always removed').toBe(false);
        return (real.upload as unknown as ReturnType<typeof vi.fn>).mock.calls.length > 0;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };

    it('does not vouch for this build: the fallback registers (even when the builds started at once)', async () => {
      expect(await attempt('previous-build', 'this-build')).toBe(true);
    });

    it('vouches for the build that wrote it: no second registration', async () => {
      expect(await attempt('this-build', 'this-build')).toBe(false);
    });
  });

  it('does not even look when the registration is switched off (no marker is ever written then)', async () => {
    const d = setup({ [p('/app/.next/server')]: files('s') });
    await ensureWebpackBuildRegistered(context({ registerBuild: false }), metadata, d);
    expect(d.consume).not.toHaveBeenCalled();
    expect(d.collect).not.toHaveBeenCalled();
    expect(d.upload).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'still takes its own marker it could not remove as the build\u2019s word (no second registration)',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'bugsee-mark-'));
      const dist = join(root, '.next');
      try {
        await markRegistered(dist, 'n');
        chmodSync(dist, 0o500); // readable, but its entries cannot be unlinked
        const { consume: _mock, ...real } = setup({ [join(dist, 'server')]: files('s') });
        await ensureWebpackBuildRegistered(
          context(),
          { projectDir: root, distDir: dist },
          { ...real, nonce: 'n' },
        );
        expect((real.upload as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
      } finally {
        chmodSync(dist, 0o700);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('registers over the server output, without uploading or deleting anything', async () => {
    const server = files('server');
    const d = setup({ [p('/app/.next/server')]: server, [p('/app/.next/static')]: files('c') });
    const ctx = context();
    await ensureWebpackBuildRegistered(ctx, metadata, d);
    expect(d.upload).toHaveBeenCalledTimes(1);
    expect(d.upload).toHaveBeenCalledWith(ctx.resolved, p('/app/.next/server'), {
      bundler: {
        isProduction: true,
        configuration: 'production',
        buildSystem: { name: 'webpack', version: undefined, via: 'next' },
      },
      files: server,
      registerOnly: true,
      artifactDir: p('/app/.next/static'),
    });
  });

  it('names the build system after the Next version (webpack ships inside Next)', async () => {
    const d = setup({ [p('/app/.next/server')]: files('s') });
    await ensureWebpackBuildRegistered(context({}, { nextVersion: '15.5.29' }), metadata, d);
    const [, , options] = (d.upload as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      unknown,
      unknown,
      { bundler: { buildSystem: unknown } },
    ];
    expect(options.bundler.buildSystem).toEqual({
      name: 'webpack',
      version: '15.5.29',
      via: 'next',
    });
  });

  it('registers over the browser output when there is no server output to register from', async () => {
    const client = files('client');
    for (const serverSourceMaps of [true, false]) {
      const d = setup({ [p('/app/.next/static')]: client });
      await ensureWebpackBuildRegistered(context({}, { serverSourceMaps }), metadata, d);
      expect(d.upload).toHaveBeenCalledWith(
        expect.anything(),
        p('/app/.next/static'),
        expect.objectContaining({ files: client, registerOnly: true }),
      );
    }
  });

  it('browserMaps:false + deleteServerMaps:true: registers over the surviving server scripts although their maps are gone (#439)', async () => {
    const scriptsOnly: BuildFiles = { scripts: ['/d/s.js'], maps: [], stylesheetMaps: [] };
    const d = setup({ [p('/app/.next/server')]: scriptsOnly });
    const ctx = context({}, { browserMaps: false, deleteServerMaps: true });
    await ensureWebpackBuildRegistered(ctx, metadata, d);
    expect(d.upload).toHaveBeenCalledTimes(1);
    expect(d.upload).toHaveBeenCalledWith(
      expect.anything(),
      p('/app/.next/server'),
      expect.objectContaining({
        files: scriptsOnly,
        registerOnly: true,
        artifactDir: p('/app/.next/static'),
      }),
    );
  });

  it('registers over the browser scripts only when the app has browser maps (as Turbopack does)', async () => {
    const client = files('client');
    for (const browserMaps of [false, undefined, true]) {
      const d = setup({ [p('/app/.next/static')]: client });
      await ensureWebpackBuildRegistered(
        context(
          {},
          { serverSourceMaps: false, ...(browserMaps === undefined ? {} : { browserMaps }) },
        ),
        metadata,
        d,
      );
      expect(d.upload, String(browserMaps)).toHaveBeenCalledTimes(browserMaps === false ? 0 : 1);
    }
  });

  it('does not even look at the server output when server maps are off', async () => {
    const d = setup({ [p('/app/.next/server')]: files('s') });
    await ensureWebpackBuildRegistered(context({}, { serverSourceMaps: false }), metadata, d);
    expect(d.collect).not.toHaveBeenCalledWith(p('/app/.next/server'));
    expect(d.upload).not.toHaveBeenCalled();
  });

  it('has nothing to register from when neither output emitted a script', async () => {
    const d = setup({});
    await ensureWebpackBuildRegistered(context(), metadata, d);
    expect(d.upload).not.toHaveBeenCalled();
  });

  it('resolves a relative distDir against the project directory', async () => {
    const d = setup({});
    await ensureWebpackBuildRegistered(context(), { projectDir: p('/app'), distDir: '.next' }, d);
    expect(d.consume).toHaveBeenCalledWith(p('/app/.next'), '');
  });

  it('contains a failure (reported through onError, else a console warning)', async () => {
    const boom = new Error('cli down');
    const d = setup({ [p('/app/.next/server')]: files('s') });
    d.upload = vi.fn(async () => {
      throw boom;
    }) as never;
    const onError = vi.fn();
    await ensureWebpackBuildRegistered(context({ onError }), metadata, d);
    expect(onError).toHaveBeenCalledWith(boom);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await ensureWebpackBuildRegistered(context(), metadata, d);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('cli down'));
    } finally {
      warn.mockRestore();
    }
  });

  it('a size-check FAIL fails the build even without failOnError, and is not reported as a skip', async () => {
    const d = setup({ [p('/app/.next/server')]: files('s') });
    const verdict = new SizeCheckError('too big', {} as never);
    d.upload = vi.fn(async () => {
      throw verdict;
    }) as never;
    const onError = vi.fn();
    await expect(ensureWebpackBuildRegistered(context({ onError }), metadata, d)).rejects.toBe(
      verdict,
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it('measures the browser output (.next/static) when registering from the browser scripts too', async () => {
    const d = setup({ [p('/app/.next/static')]: files('c') });
    await ensureWebpackBuildRegistered(context({}, { serverSourceMaps: false }), metadata, d);
    expect(d.upload).toHaveBeenCalledWith(
      expect.anything(),
      p('/app/.next/static'),
      expect.objectContaining({ artifactDir: p('/app/.next/static') }),
    );
  });

  it('lets failOnError stop the build', async () => {
    const d = setup({ [p('/app/.next/server')]: files('s') });
    d.upload = vi.fn(async () => {
      throw new Error('cli down');
    }) as never;
    await expect(
      ensureWebpackBuildRegistered(context({ failOnError: true }), metadata, d),
    ).rejects.toThrow('cli down');
  });
});
