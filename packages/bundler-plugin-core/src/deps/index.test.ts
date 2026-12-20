import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  collectBuildDependencies,
  DEFAULT_DEPENDENCIES_MAX_COUNT,
  DEFAULT_DEPENDENCIES_SCOPE,
} from './index';

const FIXTURES = join(__dirname, '../../test/fixtures/lockfiles');
const base = { scope: 'runtime', maxCount: 5000, env: {} } as const;

let scratch: string;
beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'bugsee-deps-'));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function copyFixture(name: string, as: string): Promise<string> {
  const dir = join(scratch, as);
  await cp(join(FIXTURES, name), dir, { recursive: true });
  await mkdir(join(dir, '.git'), { recursive: true }); // a repository root: nothing above is searched
  return dir;
}

describe('collectBuildDependencies', () => {
  it('exports the defaults the plugin options use', () => {
    expect(DEFAULT_DEPENDENCIES_SCOPE).toBe('runtime');
    expect(DEFAULT_DEPENDENCIES_MAX_COUNT).toBe(5000);
  });

  it('starts from a build OUTPUT directory: the package is the nearest package.json above it', async () => {
    const dir = await copyFixture('npm11-single', 'from-output');
    await mkdir(join(dir, 'dist/assets'), { recursive: true });
    const result = await collectBuildDependencies({ ...base, from: join(dir, 'dist/assets') });
    expect(result).toMatchObject({ collected: true, lockfile: join(dir, 'package-lock.json') });
  });

  describe('a bundler-reported start against the build output (#420)', () => {
    const lock = { lockfileVersion: 3, packages: {} };
    const setup = async (name: string) => {
      const ws = join(scratch, name);
      await mkdir(join(ws, '.git'), { recursive: true });
      await mkdir(join(ws, 'apps/web/dist'), { recursive: true });
      await writeFile(join(ws, 'package.json'), '{"name":"ws","dependencies":{}}');
      await writeFile(join(ws, 'apps/web/package.json'), '{"name":"web","dependencies":{}}');
      await writeFile(join(ws, 'package-lock.json'), JSON.stringify(lock));
      return ws;
    };

    it('uses a bundler directory inside the old start (an app below the repository root)', async () => {
      const ws = await setup('fallback-inside');
      const result = await collectBuildDependencies({
        ...base,
        from: join(ws, 'apps/web'),
        fallbackFrom: ws,
      });
      expect(result).toMatchObject({ collected: true, packageDir: join(ws, 'apps/web') });
    });

    it('keeps the old start when the bundler only reports an ancestor (the cwd, a workspace root)', async () => {
      const ws = await setup('fallback-ancestor');
      const result = await collectBuildDependencies({
        ...base,
        from: ws,
        fallbackFrom: join(ws, 'apps/web/dist'),
      });
      expect(result).toMatchObject({ collected: true, packageDir: join(ws, 'apps/web') });
    });

    it('treats the same package as the bundler directory, and falls back when it has no package', async () => {
      const ws = await setup('fallback-same');
      expect(
        await collectBuildDependencies({
          ...base,
          from: join(ws, 'apps/web'),
          fallbackFrom: join(ws, 'apps/web/dist'),
        }),
      ).toMatchObject({ collected: true, packageDir: join(ws, 'apps/web') });
      const none = await mkdtemp(join(scratch, 'nopkg-fb-'));
      await mkdir(join(none, '.git'));
      expect(
        await collectBuildDependencies({ ...base, from: none, fallbackFrom: join(ws, 'apps/web') }),
      ).toMatchObject({ collected: true, packageDir: join(ws, 'apps/web') });
    });
  });

  it('uses the injected clock for collected_at, and the real one by default', async () => {
    const dir = join(FIXTURES, 'npm11-single');
    const fixed = await collectBuildDependencies({ ...base, from: dir, now: () => new Date(0) });
    expect(fixed.collected && fixed.payload.summary.collected_at).toBe('1970-01-01T00:00:00.000Z');
    const live = await collectBuildDependencies({ ...base, from: dir });
    expect(
      live.collected && Date.now() - Date.parse(live.payload.summary.collected_at),
    ).toBeLessThan(60_000);
  });

  it('skips with a reason when there is no package.json', async () => {
    const dir = await mkdtemp(join(scratch, 'nopkg-'));
    await mkdir(join(dir, '.git'));
    const result = await collectBuildDependencies({ ...base, from: dir });
    // Nothing above the temp dir has a package.json on a clean machine; if one does, the next check still skips
    expect(result.collected).toBe(false);
  });

  it('skips with a reason when there is no lockfile', async () => {
    const dir = await mkdtemp(join(scratch, 'nolock-'));
    await mkdir(join(dir, '.git'));
    await writeFile(join(dir, 'package.json'), '{"name":"x"}');
    expect(await collectBuildDependencies({ ...base, from: dir })).toEqual({
      collected: false,
      reason: 'no lockfile (package-lock.json, pnpm-lock.yaml, yarn.lock, bun.lock) found',
    });
  });

  it('skips with a reason when the lockfile is broken — one per format, never a throw', async () => {
    const cases: Array<[string, string]> = [
      ['package-lock.json', '{ not json'],
      ['package-lock.json', '[]'],
      ['package-lock.json', '{"nothing":1}'],
      ['pnpm-lock.yaml', ': : :\n\t- ['],
      ['pnpm-lock.yaml', '- a\n- b\n'],
      ['pnpm-lock.yaml', 'foo: bar\n'],
      ['yarn.lock', 'garbage line without colon\n'],
      ['yarn.lock', '  indented first\n'],
      ['yarn.lock', '__metadata:\n  version: [\n'],
      ['bun.lock', '{ "oops": '],
      ['bun.lock', '{}'],
    ];
    for (const [file, content] of cases) {
      const dir = await mkdtemp(join(scratch, 'broken-'));
      await mkdir(join(dir, '.git'));
      await writeFile(join(dir, 'package.json'), '{"name":"x","dependencies":{"a":"1"}}');
      await writeFile(join(dir, file), content);
      const result = await collectBuildDependencies({ ...base, from: dir });
      expect(result, `${file}: ${content}`).toMatchObject({ collected: false });
      expect(!result.collected && result.reason, `${file}: ${content}`).toContain(join(dir, file));
    }
  });

  it.each([
    ['package-lock.json', '{"resolved":"https://u:SECRET@h/x.tgz","y":}'],
    ['pnpm-lock.yaml', 'a: "https://u:SECRET@h/x\n\t- ['],
    ['yarn.lock', '__metadata:\n  version: "https://u:SECRET@h/x\n  [\n'],
    ['bun.lock', '{ "resolved": "https://u:SECRET@h/x.tgz", "oops": '],
  ])('no parser error quotes the file (%s)', async (file, content) => {
    const dir = await mkdtemp(join(scratch, 'quote-'));
    await mkdir(join(dir, '.git'));
    await writeFile(join(dir, 'package.json'), '{"name":"x","dependencies":{"a":"1"}}');
    await writeFile(join(dir, file), content);
    const result = await collectBuildDependencies({ ...base, from: dir });
    expect(result.collected).toBe(false);
    expect(!result.collected && result.reason).toMatch(/is not readable: not valid \w+ \(\w+\)$/);
    expect(!result.collected && result.reason).not.toContain('SECRET');
  });

  it('a Berry lockfile whose YAML warns does not print the offending line', async () => {
    const dir = await mkdtemp(join(scratch, 'warn-'));
    await mkdir(join(dir, '.git'));
    await writeFile(join(dir, 'package.json'), '{"name":"x","dependencies":{"a":"1"}}');
    await writeFile(
      join(dir, 'yarn.lock'),
      '__metadata:\n  version: 8\n\n"a@npm:1":\n  version: 1.0.0\n  resolution: !weird "a@https://u:SECRET@h/x"\n',
    );
    const seen: string[] = [];
    const onWarning = (warning: Error) => seen.push(String(warning.message));
    process.on('warning', onWarning);
    try {
      await collectBuildDependencies({ ...base, from: dir });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('warning', onWarning);
    }
    expect(seen.join('\n')).not.toContain('SECRET');
  });

  it('a pnpm lockfile whose YAML warns does not print the offending text', async () => {
    const dir = await mkdtemp(join(scratch, 'warn-pnpm-'));
    await mkdir(join(dir, '.git'));
    await writeFile(join(dir, 'package.json'), '{"name":"x","dependencies":{"a":"1"}}');
    await writeFile(
      join(dir, 'pnpm-lock.yaml'),
      "lockfileVersion: '9.0'\n? [https://u:SECRET@h/x.tgz]\n: 1\nimporters:\n  .: {}\n",
    );
    const seen: string[] = [];
    const onWarning = (warning: Error) => seen.push(String(warning.message));
    process.on('warning', onWarning);
    try {
      await collectBuildDependencies({ ...base, from: dir });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('warning', onWarning);
    }
    expect(seen.join('\n')).not.toContain('SECRET');
  });

  it('a parser message that quotes the file (and so maybe a credentialed URL) is not forwarded', async () => {
    const dir = await mkdtemp(join(scratch, 'secret-'));
    await mkdir(join(dir, '.git'));
    await writeFile(join(dir, 'package.json'), '{"name":"x","dependencies":{"a":"1"}}');
    await writeFile(join(dir, 'package-lock.json'), '{"resolved":"https://u:s3cret@h/x.tgz","y":}');
    const result = await collectBuildDependencies({ ...base, from: dir });
    expect(!result.collected && result.reason).not.toContain('s3cret');
  });

  it('warns about a declared dependency the lockfile lacks, and about runtime scope over devDependencies only', async () => {
    const dir = await copyFixture('npm11-single', 'unresolved');
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ ...pkg, dependencies: { ...pkg.dependencies, 'not-locked': '1.0.0' } }),
    );
    const result = await collectBuildDependencies({ ...base, from: dir });
    expect(result.collected && result.warnings).toEqual([
      expect.stringMatching(/1 declared dependency is not in .*package-lock\.json \(not-locked\)/),
    ]);

    const transitive = await copyFixture('npm11-single', 'transitive-gap');
    const lockPath = join(transitive, 'package-lock.json');
    const lockJson = JSON.parse(await readFile(lockPath, 'utf8')) as {
      packages: Record<string, { dependencies?: Record<string, string> }>;
    };
    const direct = Object.keys(
      (
        JSON.parse(await readFile(join(transitive, 'package.json'), 'utf8')) as {
          dependencies: Record<string, string>;
        }
      ).dependencies,
    )[0] as string;
    const entry = lockJson.packages[`node_modules/${direct}`] as {
      dependencies?: Record<string, string>;
    };
    entry.dependencies = { ...entry.dependencies, 'ghost-b': '1', 'ghost-a': '1' };
    await writeFile(lockPath, JSON.stringify(lockJson));
    const gap = await collectBuildDependencies({ ...base, from: transitive });
    expect(gap.collected && gap.warnings).toEqual([
      expect.stringMatching(
        /2 required transitive dependencies are not in .*package-lock\.json \(ghost-a, ghost-b\), so the list may be incomplete\./,
      ),
    ]);

    const names = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'];
    const many = await copyFixture('npm11-single', 'transitive-many');
    const manyLock = JSON.parse(await readFile(join(many, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { dependencies?: Record<string, string> }>;
    };
    (
      manyLock.packages[`node_modules/${direct}`] as { dependencies?: Record<string, string> }
    ).dependencies = Object.fromEntries(names.map((n) => [n, '1']));
    await writeFile(join(many, 'package-lock.json'), JSON.stringify(manyLock));
    const manyResult = await collectBuildDependencies({ ...base, from: many });
    expect(manyResult.collected && manyResult.warnings).toEqual([
      expect.stringContaining('6 required transitive dependencies are not in'),
    ]);
    expect(manyResult.collected && manyResult.warnings?.[0]).toContain('(n1, n2, n3, n4, n5, …)');
    const one = await copyFixture('npm11-single', 'transitive-one');
    manyLock.packages[`node_modules/${direct}`] = { dependencies: { solo: '1' } };
    await writeFile(join(one, 'package-lock.json'), JSON.stringify(manyLock));
    const oneResult = await collectBuildDependencies({ ...base, from: one });
    expect(oneResult.collected && oneResult.warnings?.[0]).toContain(
      '1 required transitive dependency is not in',
    );

    const devOnly = await copyFixture('npm11-single', 'dev-only');
    await writeFile(
      join(devOnly, 'package.json'),
      JSON.stringify({ name: 'x', devDependencies: { 'is-number': '7.0.0' } }),
    );
    const runtime = await collectBuildDependencies({ ...base, from: devOnly });
    expect(runtime.collected && runtime.warnings).toEqual([
      expect.stringMatching(
        /no runtime dependencies are declared \(1 devDependencies are ignored\).*'all'/,
      ),
    ]);
    const all = await collectBuildDependencies({ ...base, scope: 'all', from: devOnly });
    expect(all.collected && all.warnings).toBeUndefined();
  });

  it('a packageManager that is not a string does not stop discovery', async () => {
    const dir = await copyFixture('npm11-single', 'pm-number');
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as object;
    await writeFile(join(dir, 'package.json'), JSON.stringify({ ...pkg, packageManager: 123 }));
    const result = await collectBuildDependencies({ ...base, from: dir });
    expect(result.collected).toBe(true);
  });

  it('an unreadable lockfile (here: a directory by that name) is a skip, not a throw', async () => {
    const dir = await mkdtemp(join(scratch, 'unreadable-'));
    await mkdir(join(dir, '.git'));
    await writeFile(join(dir, 'package.json'), '{"name":"x"}');
    await mkdir(join(dir, 'package-lock.json'));
    const result = await collectBuildDependencies({ ...base, from: dir });
    expect(result).toMatchObject({ collected: false });
    expect(!result.collected && result.reason).toMatch(/^could not read the lockfile: .*EISDIR/);
  });

  it('skips when the lockfile lists none of what the package declares (stale lockfile)', async () => {
    const dir = await copyFixture('npm11-single', 'stale');
    await writeFile(
      join(dir, 'package.json'),
      '{"name":"x","dependencies":{"not-in-lockfile":"1.0.0"}}',
    );
    const result = await collectBuildDependencies({ ...base, from: dir });
    expect(result.collected).toBe(false);
    expect(!result.collected && result.reason).toContain('out of date');
  });

  it('counts devDependencies as declared only in `all` scope', async () => {
    const dir = await copyFixture('npm11-single', 'dev-only');
    await writeFile(
      join(dir, 'package.json'),
      '{"name":"x","devDependencies":{"is-number":"7.0.0"}}',
    );
    // runtime: nothing declared, so an empty list is a valid result
    const runtime = await collectBuildDependencies({ ...base, from: dir });
    expect(runtime).toMatchObject({ collected: true });
    expect(runtime.collected && runtime.payload.summary.total).toBe(0);
    const all = await collectBuildDependencies({ ...base, scope: 'all', from: dir });
    expect(all.collected && all.payload.summary.total).toBe(1);
    // `all` with the dev dependency missing from the lockfile is a stale lockfile
    await writeFile(
      join(dir, 'package.json'),
      '{"name":"x","devDependencies":{"missing":"1.0.0"}}',
    );
    expect((await collectBuildDependencies({ ...base, scope: 'all', from: dir })).collected).toBe(
      false,
    );
  });

  it('a package with no dependencies yields an empty, valid list', async () => {
    const dir = await copyFixture('npm11-single', 'empty');
    await writeFile(join(dir, 'package.json'), '{"name":"x"}');
    const result = await collectBuildDependencies({ ...base, from: dir });
    expect(result.collected && result.payload.sidecar.dependencies).toEqual([]);
  });

  it('tells a Berry lockfile from a classic one by its __metadata header', async () => {
    const berry = await collectBuildDependencies({ ...base, from: join(FIXTURES, 'yarn4-single') });
    const classic = await collectBuildDependencies({
      ...base,
      from: join(FIXTURES, 'yarn1-single'),
    });
    expect(
      berry.collected &&
        berry.payload.sidecar.dependencies.find((e) => e.name === 'debug')?.ecosystem,
    ).toBe('npm');
    expect(
      classic.collected &&
        classic.payload.sidecar.dependencies.find((e) => e.name === 'debug')?.ecosystem,
    ).toBe('npm');
  });

  it('Yarn Berry: the root package.json `resolutions` scope a dependent to its own locator', async () => {
    const dir = await copyFixture('yarn4-single', 'berry-scoped');
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'app',
        dependencies: { send: '0.18.0' },
        resolutions: { 'send/debug': '4.3.4' },
      }),
    );
    const entry = (name: string, version: string, deps = '') =>
      `"${name}@npm:${version}":\n  version: ${version}\n  resolution: "${name}@npm:${version}"\n${deps}  languageName: node\n  linkType: hard\n\n`;
    await writeFile(
      join(dir, 'yarn.lock'),
      `__metadata:\n  version: 8\n\n"app@workspace:.":\n  version: 0.0.0-use.local\n  resolution: "app@workspace:."\n  dependencies:\n    send: "npm:0.18.0"\n  languageName: unknown\n  linkType: soft\n\n` +
        entry('debug', '2.6.9') +
        entry('debug', '4.3.4') +
        entry('send', '0.18.0', '  dependencies:\n    debug: "npm:2.6.9"\n'),
    );
    const result = await collectBuildDependencies({ ...base, from: dir });
    expect(
      result.collected &&
        result.payload.sidecar.dependencies.map((e) => `${e.name}@${e.version}`).sort(),
    ).toEqual(['debug@4.3.4', 'send@0.18.0']);
  });

  it('honours the packageManager field when two lockfiles are present', async () => {
    const dir = await copyFixture('npm11-single', 'two-locks');
    await cp(join(FIXTURES, 'yarn1-single/yarn.lock'), join(dir, 'yarn.lock'));
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ ...pkg, packageManager: 'yarn@1.22.22' }),
    );
    const result = await collectBuildDependencies({ ...base, from: dir });
    expect(result.collected && result.lockfile).toBe(join(dir, 'yarn.lock'));
  });

  it('warns when several lockfiles are present and nothing says which to use', async () => {
    const dir = await copyFixture('npm11-single', 'ambiguous');
    await cp(join(FIXTURES, 'yarn1-single/yarn.lock'), join(dir, 'yarn.lock'));
    const result = await collectBuildDependencies({ ...base, from: dir });
    expect(result.collected && result.warnings).toEqual([
      expect.stringContaining(`using ${join(dir, 'yarn.lock')}`),
    ]);
    const quiet = await collectBuildDependencies({
      ...base,
      from: await copyFixture('npm11-single', 'single'),
    });
    expect(quiet.collected && quiet.warnings).toBeUndefined();
  });

  it('a cap of zero is a truncated empty list, not a stale lockfile', async () => {
    const dir = await copyFixture('npm11-single', 'cap-zero');
    const result = await collectBuildDependencies({ ...base, maxCount: 0, from: dir });
    expect(result.collected && result.payload.sidecar).toMatchObject({
      truncated: true,
      dependencies: [],
    });
  });

  it('an invalid package.json is not blamed on the lockfile', async () => {
    const dir = await copyFixture('npm11-single', 'bad-manifest');
    await writeFile(join(dir, 'package.json'), '{ nope');
    const result = await collectBuildDependencies({ ...base, from: dir });
    // No manifest to read means nothing declared: an empty list, or a skip, but never a TypeError.
    expect(result.collected ? '' : result.reason).not.toMatch(/TypeError/);
  });

  describe('bun.lockb', () => {
    const lockb = join(FIXTURES, 'bun-lockb');
    it('is read through `bun bun.lockb`, which prints a Yarn v1 lockfile', async () => {
      const printed = await readFile(join(lockb, 'bun-lockb-output.txt'), 'utf8');
      const cwds: string[] = [];
      const result = await collectBuildDependencies({
        ...base,
        from: lockb,
        runBun: async (cwd) => {
          cwds.push(cwd);
          return printed;
        },
      });
      expect(cwds).toEqual([lockb]);
      if (!result.collected) {
        throw new Error(result.reason);
      }
      expect(
        result.payload.sidecar.dependencies
          .filter((e) => e.ecosystem === 'npm')
          .map((e) => `${e.id} ${e.version}`)
          .sort(),
      ).toEqual(
        [
          'library::@sindresorhus/is 4.6.0',
          'library::ansi-regex 5.0.1',
          'library::debug 4.3.4',
          'library::js-tokens 4.0.0',
          'library::loose-envify 1.4.0',
          'library::ms@2.1.2 2.1.2',
          'library::ms@2.1.3 2.1.3',
          'library::react 18.2.0',
          'library::use-sync-external-store 1.2.0',
        ].sort(),
      );
    });

    it('keeps the link: dependency, which bun prints under its target name', async () => {
      const printed = await readFile(join(lockb, 'bun-lockb-output.txt'), 'utf8');
      const result = await collectBuildDependencies({
        ...base,
        from: lockb,
        runBun: async () => printed,
      });
      expect(
        result.collected && result.payload.sidecar.dependencies.map((e) => `${e.name}:${e.type}`),
      ).toContain('local-dir:project');
    });

    it('a bun failure other than a missing binary says what failed', async () => {
      const result = await collectBuildDependencies({
        ...base,
        from: lockb,
        runBun: async () => {
          throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
        },
      });
      expect(!result.collected && result.reason).toMatch(/`bun bun.lockb` failed.*timed out/);
      expect(!result.collected && result.reason).not.toMatch(/not on PATH/);
    });

    it('without `bun` the build is not failed: the lockfile is skipped with an actionable reason', async () => {
      const result = await collectBuildDependencies({
        ...base,
        from: lockb,
        runBun: async () => {
          throw Object.assign(new Error('spawn bun ENOENT'), { code: 'ENOENT' });
        },
      });
      expect(result).toMatchObject({ collected: false });
      expect(!result.collected && result.reason).toMatch(
        /binary lockfile.*`bun` is not on PATH.*bun install --save-text-lockfile/,
      );
    });

    it.skipIf(process.platform === 'win32')(
      'the default runner executes `bun bun.lockb` from the lockfile directory',
      async () => {
        const bin = await mkdtemp(join(scratch, 'fakebin-'));
        const printed = join(FIXTURES, 'bun-lockb/bun-lockb-output.txt');
        await writeFile(
          join(bin, 'bun'),
          `#!/bin/sh\n[ "$1" = "bun.lockb" ] && [ -f bun.lockb ] && cat '${printed}'\n`,
          { mode: 0o755 },
        );
        const saved = process.env.PATH;
        process.env.PATH = `${bin}:${saved}`;
        try {
          const result = await collectBuildDependencies({ ...base, from: lockb });
          expect(
            result.collected && result.payload.sidecar.dependencies.some((e) => e.name === 'debug'),
          ).toBe(true);
        } finally {
          process.env.PATH = saved;
        }
      },
    );

    const hasBun = (() => {
      try {
        execFileSync('bun', ['--version'], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    })();
    it.skipIf(!hasBun)(
      'with the real `bun` on PATH, reads the binary lockfile for real',
      async () => {
        const result = await collectBuildDependencies({ ...base, from: lockb });
        if (!result.collected) {
          throw new Error(result.reason);
        }
        expect(result.payload.sidecar.dependencies.find((e) => e.name === 'debug')).toMatchObject({
          version: '4.3.4',
          direct: true,
        });
      },
    );
  });
});
