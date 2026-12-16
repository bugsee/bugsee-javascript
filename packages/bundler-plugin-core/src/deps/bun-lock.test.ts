import { describe, expect, it } from 'vitest';
import { parseBunLockfile, stripJsonc } from './bun-lock';
import { LockfileError } from './model';

describe('stripJsonc', () => {
  it('removes line comments, block comments and trailing commas', () => {
    const text = `{
      // a comment
      "a": 1, /* block */
      "b": [1, 2, ], // trailing
      "c": { "d": 1, },
    }`;
    expect(JSON.parse(stripJsonc(text))).toEqual({ a: 1, b: [1, 2], c: { d: 1 } });
  });
  it('leaves comment-looking text and commas inside strings alone', () => {
    const text = '{ "url": "https://x.com/a//b", "s": "/* not */", "c": "a,}", "e": "q\\"//x", }';
    expect(JSON.parse(stripJsonc(text))).toEqual({
      url: 'https://x.com/a//b',
      s: '/* not */',
      c: 'a,}',
      e: 'q"//x',
    });
  });
  it('a comma before a comment before the closing brace is trailing', () => {
    expect(JSON.parse(stripJsonc('{ "a": 1, // why\n /* and */ }'))).toEqual({ a: 1 });
    expect(JSON.parse(stripJsonc('[1, /* x */ ]'))).toEqual([1]);
  });
  it('a comma before a value is kept, even past comments', () => {
    expect(JSON.parse(stripJsonc('[1, /* x */ 2, // y\n 3]'))).toEqual([1, 2, 3]);
  });
  it('an unterminated block comment swallows the rest, and an unterminated string is copied through', () => {
    expect(stripJsonc('{"a":1} /* never closed')).toBe('{"a":1} ');
    expect(stripJsonc('[1, /* never closed')).toBe('[1, ');
    expect(stripJsonc('"open')).toBe('"open');
  });
});

const lock = (
  packages: Record<string, unknown>,
  workspaces: Record<string, unknown> = { '': { name: 'root' } },
) => JSON.stringify({ lockfileVersion: 1, workspaces, packages });

describe('parseBunLockfile', () => {
  it('rejects what is not a bun.lock', () => {
    expect(() => parseBunLockfile('{ nope')).toThrow(LockfileError);
    expect(() => parseBunLockfile('[]')).toThrow(/no `packages` map/);
    expect(() => parseBunLockfile('{"workspaces":{}}')).toThrow(/no `packages` map/);
  });

  it('reads JSONC, with sections as edge kinds and the top-level key as the declared name', () => {
    const text = `{
      // bun.lock
      "lockfileVersion": 1,
      "workspaces": { "": { "name": "app", "dependencies": { "a": "^1" }, },  },
      "packages": {
        "a": ["a@1.0.0", "", { "dependencies": { "b": "^2" }, "optionalDependencies": { "o": "1" }, "peerDependencies": { "p": "1" } }, "sha512-x"],
        "b": ["b@2.0.0", "", {}, "sha512-y"],
        "o": ["o@1.0.0", "", {}, "sha512-z"],
        "p": ["p@1.0.0", "", {}, "sha512-w"],
      },
    }`;
    const parsed = parseBunLockfile(text);
    const key = parsed.resolveDirect('', 'a', '^1') as string;
    expect(parsed.nodes.get(key)).toMatchObject({ name: 'a', version: '1.0.0', kind: 'registry' });
    expect(parsed.nodes.get(key)?.edges).toEqual([
      { kind: 'prod', target: 'b' },
      { kind: 'optional', target: 'o' },
      { kind: 'peer', target: 'p' },
    ]);
    expect(parsed.resolveDirect('.', 'a', '^1')).toBe('a');
    expect(parsed.resolveDirect('', 'missing', '1')).toBeUndefined();
  });

  it('classifies every locator reference', () => {
    const parsed = parseBunLockfile(
      lock({
        reg: ['reg@1.2.3', '', {}, 'sha'],
        'my-alias': ['real@4.5.6', '', {}, 'sha'],
        gitdep: ['gitdep@github:o/r#abc1234', {}, 'o-r-abc1234', 'sha'],
        gitplus: ['gitplus@git+https://tok:en@host/o/r.git#abc', {}, 'k', 'sha'],
        dir: ['dir@file:local-dir', {}],
        tgz: ['tgz@../../vendor/tgz-1.0.0.tgz', {}, 'sha'],
        vendored: ['vendored@vendor/v.tgz', {}, 'sha'],
        rootTgz: ['rootTgz@t.tgz', {}, 'sha'],
        deepTgz: ['deepTgz@a/b/u.tgz', {}, 'sha'],
        remote: ['remote@https://u:p@cdn.example.com/remote-1.0.0.tgz', {}, 'sha'],
        linked: ['target@link:./target', {}],
        '@s/ws': ['@s/ws@workspace:packages/ws'],
        bare: ['bare', {}],
      }),
    );
    const at = (n: string) => parsed.nodes.get(parsed.resolveDirect('', n, '') as string);
    expect(at('reg')).toMatchObject({ name: 'reg', version: '1.2.3', kind: 'registry' });
    expect(at('my-alias')).toMatchObject({ name: 'real', version: '4.5.6' });
    expect(at('gitdep')).toMatchObject({ kind: 'git', url: 'github:o/r#abc1234' });
    expect(at('gitdep')).not.toHaveProperty('version');
    expect(at('gitplus')).toMatchObject({
      kind: 'git',
      url: 'git+https://tok:en@host/o/r.git#abc',
    });
    expect(at('dir')).toMatchObject({ name: 'dir', kind: 'file' });
    expect(at('dir')).not.toHaveProperty('url');
    expect(at('tgz')).toMatchObject({ kind: 'file' });
    // Bun drops `file:` and a leading `./` from a tarball path: none of these is a registry package or a git repo
    for (const name of ['vendored', 'rootTgz', 'deepTgz']) {
      expect(at(name), name).toMatchObject({ kind: 'file' });
      expect(at(name), name).not.toHaveProperty('version');
    }
    expect(at('remote')).toMatchObject({
      kind: 'file',
      url: 'https://u:p@cdn.example.com/remote-1.0.0.tgz',
    });
    expect(at('linked')).toMatchObject({ name: 'linked', kind: 'link' });
    expect(at('linked')).not.toHaveProperty('version');
    expect(at('@s/ws')).toMatchObject({ name: '@s/ws', kind: 'workspace' });
    expect(at('bare')).toMatchObject({ name: 'bare', kind: 'registry' });
    expect(at('bare')).not.toHaveProperty('version');
  });

  it('a dependency named like an Object.prototype member is found, and an absent one is not invented', () => {
    const parsed = parseBunLockfile(
      lock({
        top: ['top@1.0.0', '', { dependencies: { constructor: '1', toString: '1' } }, 's'],
        constructor: ['constructor@1.0.0', '', {}, 's'],
      }),
    );
    const top = parsed.nodes.get(parsed.resolveDirect('', 'top', '') as string);
    expect((top?.edges ?? []).map((e) => parsed.nodes.get(e.target)?.name)).toEqual([
      'constructor',
    ]);
  });

  it('a nested key is a conflicting version found first by the package that owns it', () => {
    const parsed = parseBunLockfile(
      lock({
        top: ['top@1.0.0', '', { dependencies: { dup: '^1', '@sc/pkg': '1' } }, 's'],
        dup: ['dup@1.0.0', '', {}, 's'],
        'top/dup': ['dup@2.0.0', '', { dependencies: { leaf: '1' } }, 's'],
        'top/dup/leaf': ['leaf@9.0.0', '', {}, 's'],
        leaf: ['leaf@1.0.0', '', {}, 's'],
        '@sc/pkg': ['@sc/pkg@3.0.0', '', { dependencies: { dup: '*' } }, 's'],
        '@sc/pkg/dup': ['dup@3.0.0', '', {}, 's'],
      }),
    );
    const top = parsed.nodes.get(parsed.resolveDirect('', 'top', '') as string);
    const dup2 = parsed.nodes.get(top?.edges.find((e) => e.target === 'top/dup')?.target as string);
    expect(dup2).toMatchObject({ version: '2.0.0' });
    expect(dup2?.edges).toEqual([{ kind: 'prod', target: 'top/dup/leaf' }]);
    const scoped = parsed.nodes.get('@sc/pkg');
    expect(scoped?.edges).toEqual([{ kind: 'prod', target: '@sc/pkg/dup' }]);
    // the scoped key is one segment, so its parent falls back to the top level for what it does not nest
    expect(top?.edges.map((e) => e.target)).toEqual(['top/dup', '@sc/pkg']);
  });

  it('a workspace package reads its dependencies from `workspaces`, and a root importer resolves from the top level', () => {
    const parsed = parseBunLockfile(
      lock(
        {
          '@w/app': ['@w/app@workspace:packages/app'],
          '@w/lib': ['@w/lib@workspace:packages/lib'],
          x: ['x@1.0.0', '', {}, 's'],
          '@w/app/x': ['x@2.0.0', '', {}, 's'],
          y: ['y@1.0.0', '', {}, 's'],
          lonely: ['lonely@workspace:nowhere'],
        },
        {
          '': { name: 'root', dependencies: { y: '1' } },
          'packages/app': {
            name: '@w/app',
            dependencies: { '@w/lib': 'workspace:*', x: '^2' },
            devDependencies: { y: '1' },
          },
          'packages/lib': { name: '@w/lib', peerDependencies: { x: '*' } },
        },
      ),
    );
    // an importer's own nested key wins over the hoisted one
    expect(parsed.resolveDirect('packages/app', 'x', '^2')).toBe('@w/app/x');
    expect(parsed.resolveDirect('packages/lib', 'x', '*')).toBe('x');
    expect(parsed.resolveDirect('', 'y', '1')).toBe('y');
    // an importer directory the lockfile does not know resolves from the top level
    expect(parsed.resolveDirect('packages/other', 'y', '1')).toBe('y');
    const app = parsed.nodes.get(parsed.resolveDirect('', '@w/app', '') as string);
    expect(app?.edges).toEqual([
      { kind: 'prod', target: '@w/lib' },
      { kind: 'prod', target: '@w/app/x' },
      { kind: 'dev', target: 'y' },
    ]);
    expect(parsed.nodes.get('@w/lib')?.edges).toEqual([{ kind: 'peer', target: 'x' }]);
    // a workspace with no entry in `workspaces` has no edges
    expect(parsed.nodes.get(parsed.resolveDirect('', 'lonely', '') as string)?.edges).toEqual([]);
  });

  it('skips a malformed tuple and an edge to a missing package', () => {
    const parsed = parseBunLockfile(
      lock({
        bad: 'not-a-tuple',
        worse: [42],
        a: ['a@1.0.0', '', { dependencies: { bad: '1', worse: '1', absent: '1' } }, 's'],
      }),
    );
    expect(parsed.resolveDirect('', 'bad', '')).toBeUndefined();
    expect(parsed.resolveDirect('', 'worse', '')).toBeUndefined();
    expect(parsed.nodes.get(parsed.resolveDirect('', 'a', '') as string)?.edges).toEqual([]);
  });

  it('a cycle terminates, and a package with no metadata object has no edges', () => {
    const parsed = parseBunLockfile(
      lock({
        a: ['a@1.0.0', '', { dependencies: { b: '1' } }, 's'],
        b: ['b@1.0.0', '', { dependencies: { a: '1' } }, 's'],
        plain: ['plain@1.0.0', 'registry-without-meta'],
      }),
    );
    const a = parsed.nodes.get(parsed.resolveDirect('', 'a', '') as string);
    expect(a?.edges).toEqual([{ kind: 'prod', target: 'b' }]);
    expect(parsed.nodes.get('b')?.edges).toEqual([{ kind: 'prod', target: 'a' }]);
    expect(parsed.nodes.get(parsed.resolveDirect('', 'plain', '') as string)?.edges).toEqual([]);
  });

  it('a lockfile with no `workspaces` map still resolves from the top level', () => {
    const parsed = parseBunLockfile(JSON.stringify({ packages: { a: ['a@1.0.0', '', {}, 's'] } }));
    expect(parsed.resolveDirect('', 'a', '')).toBe('a');
  });
});

describe('parseBunLockfile missing required edges', () => {
  it('lists required dependencies with no entry; optional and peer ones are not', () => {
    const parsed = parseBunLockfile(
      lock(
        {
          a: [
            'a@1.0.0',
            '',
            {
              dependencies: { b: '1', ghost: '1' },
              optionalDependencies: { 'opt-gone': '1' },
              peerDependencies: { 'peer-gone': '1' },
            },
            'sha512-x',
          ],
          b: ['b@1.0.0', '', {}, 'sha512-y'],
        },
        { '': { name: 'root', dependencies: { a: '1' } } },
      ),
    );
    const a = parsed.nodes.get(parsed.resolveDirect('', 'a', '1') as string);
    expect(a?.missing).toEqual(['ghost']);
    expect(parsed.nodes.get(parsed.resolveDirect('', 'b', '1') as string)?.missing).toBeUndefined();
  });
});

describe('parseBunLockfile missing edges: optional overrides and workspaces', () => {
  it('a name also in optionalDependencies is optional; a workspace entry reports its own missing deps', () => {
    const parsed = parseBunLockfile(
      lock(
        {
          a: [
            'a@1.0.0',
            '',
            { dependencies: { fsevents: '1' }, optionalDependencies: { fsevents: '1' } },
            'sha512-x',
          ],
          w: ['w@workspace:packages/w'],
        },
        {
          '': { name: 'root', dependencies: { a: '1', w: 'workspace:*' } },
          'packages/w': {
            name: 'w',
            dependencies: { ghost: '1' },
            devDependencies: { 'dev-ghost': '1' },
          },
        },
      ),
    );
    expect(parsed.nodes.get(parsed.resolveDirect('', 'a', '1') as string)?.missing).toBeUndefined();
    parsed.resolveDirect('', 'w', 'workspace:*');
    const w = [...parsed.nodes.values()].find((n) => n.kind === 'workspace');
    expect(w?.missing).toEqual(['ghost']);
  });
});
