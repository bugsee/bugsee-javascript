import { describe, expect, it } from 'vitest';
import { LockfileError } from './model';
import { parseNpmLockfile } from './npm-lock';

const v3 = (packages: Record<string, unknown>) => JSON.stringify({ lockfileVersion: 3, packages });

describe('parseNpmLockfile', () => {
  it('rejects what is not a package-lock', () => {
    expect(() => parseNpmLockfile('{')).toThrow(LockfileError);
    expect(() => parseNpmLockfile('[]')).toThrow(/not an object/);
    expect(() => parseNpmLockfile('{"name":"x"}')).toThrow(/neither/);
  });

  describe('lockfileVersion 2/3 (packages keyed by path)', () => {
    it('resolves a dependency the way Node does: own node_modules, then each ancestor, then the root', () => {
      const parsed = parseNpmLockfile(
        v3({
          '': { name: 'root' },
          'node_modules/a': { version: '1.0.0', dependencies: { b: '^1', c: '^1' } },
          'node_modules/b': { version: '1.0.0' },
          'node_modules/c': { version: '1.0.0', dependencies: { b: '^2' } },
          'node_modules/c/node_modules/b': { version: '2.0.0' },
          'node_modules/@s/p': { version: '3.0.0', dependencies: { b: '^2' } },
          'node_modules/@s/p/node_modules/b': { version: '2.5.0' },
        }),
      );
      const a = parsed.nodes.get(parsed.resolveDirect('', 'a', '') as string);
      expect(a?.edges).toEqual([
        { kind: 'prod', target: 'node_modules/b' },
        { kind: 'prod', target: 'node_modules/c' },
      ]);
      expect(parsed.nodes.get('node_modules/c')?.edges).toEqual([
        { kind: 'prod', target: 'node_modules/c/node_modules/b' },
      ]);
      expect(parsed.resolveDirect('', '@s/p', '')).toBe('node_modules/@s/p');
      expect(parsed.nodes.get('node_modules/@s/p')?.edges).toEqual([
        { kind: 'prod', target: 'node_modules/@s/p/node_modules/b' },
      ]);
      expect(parsed.nodes.get('node_modules/@s/p')).toMatchObject({
        name: '@s/p',
        version: '3.0.0',
      });
      expect(parsed.resolveDirect('', 'absent', '')).toBeUndefined();
    });

    it("a nested package reaches its siblings' parent: a/node_modules/d finds a/node_modules/e then the root", () => {
      const parsed = parseNpmLockfile(
        v3({
          'node_modules/a': { version: '1.0.0' },
          'node_modules/a/node_modules/d': { version: '1.0.0', dependencies: { e: '1', f: '1' } },
          'node_modules/a/node_modules/e': { version: '1.0.0' },
          'node_modules/f': { version: '1.0.0' },
        }),
      );
      parsed.resolveDirect('', 'a', '');
      const d =
        parsed.nodes.get('node_modules/a/node_modules/d') ??
        parsed.nodes.get(parsed.resolveDirect('node_modules/a', 'd', '') as string);
      expect(d?.edges).toEqual([
        { kind: 'prod', target: 'node_modules/a/node_modules/e' },
        { kind: 'prod', target: 'node_modules/f' },
      ]);
    });

    it('a registry serving tarballs outside /-/ is registry; a declared URL with integrity stays a file', () => {
      const parsed = parseNpmLockfile(
        v3({
          '': {
            name: 'root',
            dependencies: { gh: '^1.2.0', url: 'https://cdn.example.com/url-1.0.0.tgz' },
          },
          'node_modules/holder': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/holder/-/holder-1.0.0.tgz',
            optionalDependencies: { opt: 'https://cdn.example.com/opt-1.0.0.tgz' },
            peerDependencies: { peer: 'https://cdn.example.com/peer-1.0.0.tgz' },
            devDependencies: { dev: 'https://cdn.example.com/dev-1.0.0.tgz' },
            dependencies: { gh: 'https://cdn.example.com/gh-1.2.0.tgz' },
          },
          'node_modules/gh': {
            version: '1.2.0',
            resolved: 'https://npm.pkg.github.com/download/@acme/gh/1.2.0/abc',
            integrity: 'sha512-x',
          },
          'node_modules/opt': {
            version: '1.0.0',
            resolved: 'https://cdn.example.com/opt-1.0.0.tgz',
            integrity: 'sha512-z',
          },
          'node_modules/peer': {
            version: '1.0.0',
            resolved: 'https://cdn.example.com/peer-1.0.0.tgz',
            integrity: 'sha512-z',
          },
          'node_modules/dev': {
            version: '1.0.0',
            resolved: 'https://cdn.example.com/dev-1.0.0.tgz',
            integrity: 'sha512-z',
          },
          'node_modules/holder/node_modules/gh': {
            version: '1.2.0',
            resolved: 'https://cdn.example.com/gh-1.2.0.tgz',
            integrity: 'sha512-n',
          },
          'node_modules/url': {
            version: '1.0.0',
            resolved: 'https://cdn.example.com/url-1.0.0.tgz',
            integrity: 'sha512-y',
          },
        }),
      );
      const at = (n: string) => parsed.nodes.get(parsed.resolveDirect('', n, '') as string);
      for (const n of ['opt', 'peer', 'dev']) {
        expect(at(n)).toMatchObject({ kind: 'file' });
      }
      expect(at('gh')).toMatchObject({ kind: 'registry', version: '1.2.0' });
      // the nested copy `holder` declared as a URL is a file; the root `gh` (a registry download) is not affected
      const nested = parsed.nodes.get(
        parsed.resolveDirect('node_modules/holder', 'gh', '') as string,
      );
      expect(nested).toMatchObject({ kind: 'file', url: 'https://cdn.example.com/gh-1.2.0.tgz' });
      expect(at('gh')).not.toHaveProperty('url');
      expect(at('url')).toMatchObject({
        kind: 'file',
        url: 'https://cdn.example.com/url-1.0.0.tgz',
      });
    });

    it('classifies registry, aliased, git, file, tarball and linked entries', () => {
      const parsed = parseNpmLockfile(
        v3({
          '': { name: 'root', workspaces: ['packages/*'] },
          'node_modules/reg': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/reg/-/reg-1.0.0.tgz',
          },
          'node_modules/alias': {
            name: 'real',
            version: '2.0.0',
            resolved: 'https://registry.npmjs.org/real/-/real-2.0.0.tgz',
          },
          'node_modules/gitdep': {
            version: '1.0.2',
            resolved: 'git+ssh://git@github.com/o/r.git#abc',
          },
          'node_modules/tarball': {
            version: '1.0.0',
            resolved: 'https://cdn.example.com/t-1.0.0.tgz',
          },
          'node_modules/localtgz': { version: '1.0.0', resolved: 'file:vendor/localtgz-1.0.0.tgz' },
          'node_modules/dirdep': { resolved: 'dirdep', link: true },
          dirdep: { version: '1.0.0' },
          'node_modules/@w/lib': { resolved: 'packages/lib', link: true },
          'packages/lib': {
            name: '@w/lib',
            version: '2.0.0',
            dependencies: { reg: '*' },
            devDependencies: { alias: '*' },
            peerDependencies: { gitdep: '*' },
            optionalDependencies: { absent: '1', tarball: '1' },
          },
          'node_modules/dangling': { resolved: 'nowhere', link: true },
        }),
      );
      const at = (n: string) => parsed.nodes.get(parsed.resolveDirect('', n, '') as string);
      expect(at('reg')).toMatchObject({ name: 'reg', version: '1.0.0', kind: 'registry' });
      expect(at('alias')).toMatchObject({ name: 'real', version: '2.0.0', kind: 'registry' });
      expect(at('gitdep')).toMatchObject({
        kind: 'git',
        url: 'git+ssh://git@github.com/o/r.git#abc',
        version: '1.0.2',
      });
      expect(at('tarball')).toMatchObject({
        kind: 'file',
        url: 'https://cdn.example.com/t-1.0.0.tgz',
      });
      expect(at('localtgz')).toMatchObject({ kind: 'file', version: '1.0.0' });
      expect(at('dirdep')).toMatchObject({ name: 'dirdep', kind: 'file', version: '1.0.0' });
      const lib = at('@w/lib');
      expect(lib).toMatchObject({ name: '@w/lib', kind: 'workspace', key: 'packages/lib' });
      expect(lib?.edges.map((e) => [e.kind, e.target])).toEqual([
        ['prod', 'node_modules/reg'],
        ['optional', 'node_modules/tarball'],
        ['peer', 'node_modules/gitdep'],
        ['dev', 'node_modules/alias'],
      ]);
      // a link whose target is not in the lockfile still names the dependency
      expect(at('dangling')).toMatchObject({ kind: 'file' });
    });

    it('workspace globs: `**`, `?`, a literal path, and the `{ packages }` form; a non-matching directory is a file link', () => {
      const entries = (workspaces: unknown) =>
        parseNpmLockfile(
          v3({
            '': { name: 'root', workspaces },
            'node_modules/w1': { resolved: 'apps/deep/w1', link: true },
            'apps/deep/w1': { name: 'w1', version: '1.0.0' },
            'node_modules/w2': { resolved: 'tool/x1', link: true },
            'tool/x1': { name: 'w2', version: '1.0.0' },
            'node_modules/w3': { resolved: 'literal', link: true },
            literal: { name: 'w3', version: '1.0.0' },
          }),
        );
      const kinds = (p: ReturnType<typeof entries>) =>
        ['w1', 'w2', 'w3'].map((n) => p.nodes.get(p.resolveDirect('', n, '') as string)?.kind);
      expect(kinds(entries(['apps/**', 'tool/x?', 'literal']))).toEqual([
        'workspace',
        'workspace',
        'workspace',
      ]);
      expect(kinds(entries({ packages: ['apps/**'] }))).toEqual(['workspace', 'file', 'file']);
      expect(kinds(entries(['!apps/**', 7]))).toEqual(['file', 'file', 'file']);
      expect(kinds(entries(undefined))).toEqual(['file', 'file', 'file']);
      expect(kinds(entries('apps/*'))).toEqual(['file', 'file', 'file']);
    });

    it('a workspace package resolves its own dependencies from its own node_modules first', () => {
      const parsed = parseNpmLockfile(
        v3({
          '': { name: 'root', workspaces: ['packages/*'] },
          'node_modules/@w/app': { resolved: 'packages/app', link: true },
          'packages/app': { name: '@w/app', dependencies: { x: '2' } },
          'packages/app/node_modules/x': { version: '2.0.0' },
          'node_modules/x': { version: '1.0.0' },
        }),
      );
      expect(parsed.resolveDirect('packages/app', 'x', '2')).toBe('packages/app/node_modules/x');
      expect(parsed.resolveDirect('packages/app', 'missing', '1')).toBeUndefined();
      expect(parsed.resolveDirect('.', 'x', '1')).toBe('node_modules/x');
    });

    it('a dependency cycle terminates, and a root-level path (no node_modules) names itself', () => {
      const parsed = parseNpmLockfile(
        v3({
          'node_modules/a': { version: '1.0.0', dependencies: { b: '1' } },
          'node_modules/b': { version: '1.0.0', dependencies: { a: '1' } },
          'vendor/pkg': { version: '1.0.0' },
        }),
      );
      const a = parsed.nodes.get(parsed.resolveDirect('', 'a', '') as string);
      expect(a?.edges).toEqual([{ kind: 'prod', target: 'node_modules/b' }]);
      expect(parsed.nodes.get('node_modules/b')?.edges).toEqual([
        { kind: 'prod', target: 'node_modules/a' },
      ]);
    });
  });

  describe('lockfileVersion 1 (nested dependencies tree)', () => {
    const v1 = (dependencies: unknown, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ lockfileVersion: 1, requires: true, ...extra, dependencies });

    it('resolves `requires` against the nested tree, hoisted entries and aliases', () => {
      const parsed = parseNpmLockfile(
        v1({
          a: {
            version: '1.0.0',
            requires: { b: '^1', c: '^1' },
            dependencies: { b: { version: '1.5.0' } },
          },
          b: { version: '1.0.0' },
          c: {
            version: '1.0.0',
            requires: { b: '^2' },
            dependencies: { b: { version: '2.0.0', requires: { d: '1' } } },
          },
          d: { version: '1.0.0' },
          'my-ms': { version: 'npm:ms@2.1.3' },
          '@s/scoped': { version: 'npm:@s/real@3.0.0' },
          gitdep: {
            version: 'git+https://github.com/o/r.git#abc',
            from: 'git+https://github.com/o/r.git#1.0.2',
          },
          local: { version: 'file:local' },
          weird: 'not-an-object',
        }),
      );
      const at = (n: string) => parsed.nodes.get(parsed.resolveDirect('', n, '') as string);
      expect(at('a')?.edges).toEqual([
        { kind: 'prod', target: 'node_modules/a/node_modules/b' },
        { kind: 'prod', target: 'node_modules/c' },
      ]);
      expect(parsed.nodes.get('node_modules/a/node_modules/b')).toMatchObject({
        name: 'b',
        version: '1.5.0',
      });
      expect(parsed.nodes.get('node_modules/c/node_modules/b')?.edges).toEqual([
        { kind: 'prod', target: 'node_modules/d' },
      ]);
      expect(at('my-ms')).toMatchObject({ name: 'ms', version: '2.1.3', kind: 'registry' });
      expect(at('@s/scoped')).toMatchObject({ name: '@s/real', version: '3.0.0' });
      expect(at('gitdep')).toMatchObject({
        kind: 'git',
        url: 'git+https://github.com/o/r.git#abc',
      });
      expect(at('gitdep')).not.toHaveProperty('version');
      expect(at('local')).toMatchObject({ kind: 'file' });
      expect(at('local')).not.toHaveProperty('version');
      expect(at('weird')).toBeUndefined();
    });

    it('a lockfile with `lockfileVersion: 1` and no tree is an empty graph', () => {
      const parsed = parseNpmLockfile(JSON.stringify({ lockfileVersion: 1 }));
      expect(parsed.resolveDirect('', 'a', '')).toBeUndefined();
      expect(
        parseNpmLockfile(JSON.stringify({ dependencies: [], lockfileVersion: 1 })).nodes.size,
      ).toBe(0);
    });
  });
});

describe('parseNpmLockfile missing required edges', () => {
  it('lists only REQUIRED dependencies with no installed node; optional, peer and dev ones are not', () => {
    const parsed = parseNpmLockfile(
      v3({
        '': { name: 'root' },
        'node_modules/a': {
          version: '1.0.0',
          dependencies: { b: '1', gone: '1', 'also-gone': '1' },
          optionalDependencies: { 'opt-gone': '1' },
          peerDependencies: { 'peer-gone': '1' },
          devDependencies: { 'dev-gone': '1' },
        },
        'node_modules/b': { version: '1.0.0' },
      }),
    );
    expect(parsed.nodes.get(parsed.resolveDirect('', 'a', '') as string)?.missing).toEqual([
      'gone',
      'also-gone',
    ]);
    expect(parsed.nodes.get('node_modules/b')?.missing).toBeUndefined();
  });

  it('a v1 `requires` entry the tree lacks is NOT reported (it cannot tell optional from required)', () => {
    const parsed = parseNpmLockfile(
      JSON.stringify({
        lockfileVersion: 1,
        dependencies: { a: { version: '1.0.0', requires: { ghost: '1' } } },
      }),
    );
    parsed.resolveDirect('', 'a', '');
    expect(parsed.nodes.get('node_modules/a')?.missing).toBeUndefined();
  });
});

describe('parseNpmLockfile missing edges: optional overrides and v1', () => {
  it('a name also listed in optionalDependencies is optional (npm 6 era packages list both)', () => {
    const parsed = parseNpmLockfile(
      v3({
        '': { name: 'root' },
        'node_modules/a': {
          version: '1.0.0',
          dependencies: { fsevents: '1', ghost: '1' },
          optionalDependencies: { fsevents: '1' },
        },
      }),
    );
    expect(parsed.nodes.get(parsed.resolveDirect('', 'a', '') as string)?.missing).toEqual([
      'ghost',
    ]);
  });
});
