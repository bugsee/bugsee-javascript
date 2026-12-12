import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  discoverLockfile,
  findPackageDir,
  findWorkspaces,
  LOCKFILES,
  readManifest,
} from './discover';

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'bugsee-discover-'));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function project(name: string, files: Record<string, string>): Promise<string> {
  const dir = join(root, name);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  await mkdir(dir, { recursive: true });
  return dir;
}

describe('readManifest', () => {
  it('reads an object, and says nothing for a missing, broken or non-object package.json', async () => {
    const dir = await project('manifests', {
      'ok/package.json': '{"name":"a"}',
      'broken/package.json': '{',
      'array/package.json': '[]',
      'null/package.json': 'null',
    });
    expect(await readManifest(join(dir, 'ok'))).toEqual({ name: 'a' });
    expect(await readManifest(join(dir, 'broken'))).toBeUndefined();
    expect(await readManifest(join(dir, 'array'))).toBeUndefined();
    expect(await readManifest(join(dir, 'null'))).toBeUndefined();
    expect(await readManifest(join(dir, 'missing'))).toBeUndefined();
  });
});

describe('findPackageDir', () => {
  it('is the nearest directory at or above the start with a package.json', async () => {
    const dir = await project('pkgdir', {
      'package.json': '{}',
      'a/b/c/x.txt': '',
      'a/package.json': '{}',
    });
    expect(await findPackageDir(join(dir, 'a/b/c'))).toBe(join(dir, 'a'));
    expect(await findPackageDir(dir)).toBe(dir);
  });
  it('skips a nameless marker package.json (dist/ often holds {"type":"module"}) for the named package', async () => {
    const dir = await project('pkgdir-marker', {
      'package.json': '{"name":"app"}',
      'dist/package.json': '{"type":"module"}',
    });
    expect(await findPackageDir(join(dir, 'dist'))).toBe(dir);
  });
  it('an unnamed manifest that declares dependencies is an application, not an output marker', async () => {
    const dir = await project('pkgdir-app', {
      'package.json': '{"name":"root"}',
      'apps/site/package.json': '{"private":true,"dependencies":{"ms":"2.1.2"}}',
    });
    expect(await findPackageDir(join(dir, 'apps/site'))).toBe(join(dir, 'apps/site'));
  });
  it('stops at the filesystem root', async () => {
    const found = await findPackageDir(parse(root).root);
    expect(found === undefined || found === parse(root).root).toBe(true);
  });
  it('is undefined when nothing above has one', async () => {
    // A fresh top-level directory under the OS temp dir: no package.json up the chain unless the machine has one at `/`.
    const dir = await project('nopkg/a', {});
    const found = await findPackageDir(dir);
    expect(found === undefined || !found.startsWith(root)).toBe(true);
  });
});

describe('discoverLockfile', () => {
  const none = {};
  it('finds the lockfile next to the package', async () => {
    const dir = await project('d-own', { 'package.json': '{}', 'yarn.lock': '' });
    expect(await discoverLockfile(dir, none)).toEqual({
      manager: 'yarn',
      file: join(dir, 'yarn.lock'),
      dir,
    });
  });

  it('walks up from a workspace package to the workspace root', async () => {
    const dir = await project('d-up', {
      'package.json': '{}',
      'pnpm-lock.yaml': '',
      'packages/app/package.json': '{}',
    });
    expect(await discoverLockfile(join(dir, 'packages/app'), none)).toMatchObject({
      manager: 'pnpm',
      dir,
    });
  });

  it('stops at a repository root: a lockfile above it belongs to something else', async () => {
    const dir = await project('d-git', {
      'package-lock.json': '',
      'repo/.git/HEAD': '',
      'repo/package.json': '{}',
    });
    expect(await discoverLockfile(join(dir, 'repo'), none)).toBeUndefined();
  });

  it('gives up at the filesystem root', async () => {
    expect(await discoverLockfile(parse(root).root, none)).toBeUndefined();
  });

  it('is undefined with no lockfile anywhere up to the filesystem root', async () => {
    const dir = await project('d-none/a', { '.git/HEAD': '' });
    expect(await discoverLockfile(dir, none)).toBeUndefined();
  });

  it('npm-shrinkwrap.json outranks package-lock.json, bun.lock outranks bun.lockb, with no ambiguity', async () => {
    const npm = await project('d-npm', { 'package-lock.json': '', 'npm-shrinkwrap.json': '' });
    expect(await discoverLockfile(npm, none)).toEqual({
      manager: 'npm',
      file: join(npm, 'npm-shrinkwrap.json'),
      dir: npm,
    });
    const bun = await project('d-bun', { 'bun.lock': '', 'bun.lockb': '' });
    expect(await discoverLockfile(bun, none)).toEqual({
      manager: 'bun',
      file: join(bun, 'bun.lock'),
      dir: bun,
    });
    const lockb = await project('d-lockb', { 'bun.lockb': '' });
    expect(await discoverLockfile(lockb, none)).toMatchObject({
      manager: 'bun',
      file: join(lockb, 'bun.lockb'),
    });
  });

  describe("several package managers' lockfiles", () => {
    const files = {
      'package.json': '{}',
      'package-lock.json': '',
      'pnpm-lock.yaml': '',
      'yarn.lock': '',
    };
    it("the package's packageManager field decides", async () => {
      const dir = await project('d-field', files);
      expect(
        await discoverLockfile(dir, { npm_config_user_agent: 'pnpm/9' }, 'yarn@4.9.2+sha512.abc'),
      ).toMatchObject({ manager: 'yarn' });
    });
    it("then the workspace root's packageManager field", async () => {
      const dir = await project('d-rootfield', {
        ...files,
        'package.json': '{"packageManager":"npm@10.1.0"}',
      });
      expect(await discoverLockfile(dir, { npm_config_user_agent: 'pnpm/9' })).toMatchObject({
        manager: 'npm',
      });
      expect((await discoverLockfile(dir, {}))?.ambiguity).toBeUndefined();
    });
    it('then the user agent of the package manager running the build', async () => {
      const dir = await project('d-agent', files);
      const choice = await discoverLockfile(dir, {
        npm_config_user_agent: 'yarn/1.22.22 npm/? node/v22.0.0 darwin arm64',
      });
      expect(choice).toMatchObject({ manager: 'yarn' });
      expect(choice?.ambiguity).toBeUndefined();
    });
    it('otherwise a fixed order (pnpm, yarn, bun, npm), reporting the ambiguity', async () => {
      const dir = await project('d-tie', files);
      const choice = await discoverLockfile(dir, {});
      expect(choice?.manager).toBe('pnpm');
      expect(choice?.ambiguity).toEqual({
        chosen: join(dir, 'pnpm-lock.yaml'),
        others: [join(dir, 'yarn.lock'), join(dir, 'package-lock.json')],
      });
    });
    it('an unknown manager name, in either place, falls through to the next signal', async () => {
      const dir = await project('d-unknown', {
        ...files,
        'package.json': '{"packageManager":"deno@2"}',
      });
      expect(
        await discoverLockfile(dir, { npm_config_user_agent: 'deno/2' }, 'weird@1'),
      ).toMatchObject({ manager: 'pnpm' });
      expect(await discoverLockfile(dir, {}, undefined)).toMatchObject({ manager: 'pnpm' });
    });
    it('a manager named by a signal but with no lockfile present does not suppress the choice', async () => {
      const dir = await project('d-absent', { 'package.json': '{}', 'yarn.lock': '' });
      const choice = await discoverLockfile(dir, { npm_config_user_agent: 'pnpm/9' });
      expect(choice).toMatchObject({ manager: 'yarn' });
    });
    it('LOCKFILES lists every lockfile kind', () => {
      expect(Object.values(LOCKFILES).flat().sort()).toEqual([
        'bun.lock',
        'bun.lockb',
        'npm-shrinkwrap.json',
        'package-lock.json',
        'pnpm-lock.yaml',
        'yarn.lock',
      ]);
    });
  });
});

describe('findWorkspaces', () => {
  const pkg = (name: string) => JSON.stringify({ name });
  it('expands `dir/*` globs, skips node_modules, dot dirs, nameless and package.json-less directories', async () => {
    const dir = await project('w-glob', {
      'packages/b/package.json': pkg('@w/b'),
      'packages/a/package.json': pkg('@w/a'),
      'packages/nameless/package.json': '{}',
      'packages/empty/readme.txt': '',
      'packages/node_modules/x/package.json': pkg('x'),
      'packages/.hidden/package.json': pkg('hidden'),
      'packages/file.txt': '',
    });
    const found = await findWorkspaces(dir, { workspaces: ['packages/*'] });
    expect(found.map((w) => [w.name, w.dir])).toEqual([
      ['@w/a', 'packages/a'],
      ['@w/b', 'packages/b'],
    ]);
    expect(found[0]?.manifest).toEqual({ name: '@w/a' });
  });
  it('expands brace patterns the way npm, pnpm and Yarn do', async () => {
    const dir = await project('w-brace', {
      'apps/web/package.json': pkg('web'),
      'libs/ui/package.json': pkg('ui'),
      'tools/x/package.json': pkg('x'),
    });
    const found = await findWorkspaces(dir, { workspaces: ['{apps,libs}/*'] });
    expect(found.map((w) => w.dir)).toEqual(['apps/web', 'libs/ui']);
  });
  it('accepts the `{ packages: [...] }` form, literals, `**`, partial wildcards, and ignores negations and junk', async () => {
    const dir = await project('w-forms', {
      'apps/web/package.json': pkg('web'),
      'libs/deep/er/package.json': pkg('deeper'),
      'libs/deep/package.json': pkg('deep'),
      'tools/x-one/package.json': pkg('x-one'),
      'tools/y-two/package.json': pkg('y-two'),
      'a.b/package.json': pkg('dotted'),
    });
    const found = await findWorkspaces(dir, {
      workspaces: {
        packages: [
          'apps/web',
          'libs/**',
          'tools/x-*',
          '!tools/x-one',
          7 as unknown as string,
          'a.b',
          'does/not/exist',
        ],
      } as unknown,
    });
    expect(found.map((w) => w.dir)).toEqual([
      'a.b',
      'apps/web',
      'libs/deep',
      'libs/deep/er',
      'tools/x-one',
    ]);
  });
  it('a glob over a directory that does not exist matches nothing', async () => {
    const dir = await project('w-missing', {});
    expect(await findWorkspaces(dir, { workspaces: ['missing/*', 'also/missing/**'] })).toEqual([]);
  });
  it('returns nothing without `workspaces`, and lists a directory once however many globs name it', async () => {
    const dir = await project('w-none', { 'p/a/package.json': pkg('a') });
    expect(await findWorkspaces(dir, {})).toEqual([]);
    expect(await findWorkspaces(dir, { workspaces: 'nope' })).toEqual([]);
    expect((await findWorkspaces(dir, { workspaces: ['p/*', 'p/a'] })).map((w) => w.dir)).toEqual([
      'p/a',
    ]);
  });
  it('a pattern naming the root itself is not a workspace', async () => {
    const dir = await project('w-root', { 'package.json': pkg('root') });
    expect(await findWorkspaces(dir, { workspaces: ['.'] })).toEqual([]);
  });
});
