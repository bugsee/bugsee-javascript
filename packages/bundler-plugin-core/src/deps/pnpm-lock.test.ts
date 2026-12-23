import { describe, expect, it } from 'vitest';
import { LockfileError } from './model';
import { parsePnpmLockfile } from './pnpm-lock';
import { redactUrl } from './spec';

describe('parsePnpmLockfile', () => {
  it('rejects what is not a pnpm lockfile', () => {
    expect(() => parsePnpmLockfile(': :\n\t[')).toThrow(LockfileError);
    expect(() => parsePnpmLockfile('- a')).toThrow(/not a mapping/);
    expect(() => parsePnpmLockfile('packages: {}')).toThrow(/no lockfileVersion/);
  });

  it('a trailing document separator does not hide the lockfile', () => {
    const parsed = parsePnpmLockfile(
      "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      ms: { specifier: 2.1.2, version: 2.1.2 }\npackages:\n  ms@2.1.2: {}\nsnapshots:\n  ms@2.1.2: {}\n---\n",
    );
    expect(parsed.resolveDirect('', 'ms', '2.1.2')).toBeDefined();
  });

  it("reads the project lockfile that follows pnpm 11's configDependencies document", () => {
    const text = `---
lockfileVersion: '9.0'

importers:

  .:
    configDependencies:
      is-odd:
        specifier: 3.0.1
        version: 3.0.1

---
lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      ms:
        specifier: 2.1.2
        version: 2.1.2

packages:

  ms@2.1.2:
    resolution: {integrity: sha512-x}

snapshots:

  ms@2.1.2: {}
`;
    const parsed = parsePnpmLockfile(text);
    const key = parsed.resolveDirect('', 'ms', '2.1.2') as string;
    expect(parsed.nodes.get(key)).toMatchObject({ name: 'ms', version: '2.1.2' });
  });

  describe('9.0', () => {
    it('a tarball the resolution marks gitHosted is a git source, whatever the host', () => {
      const sha = 'a'.repeat(40);
      const parsed = parsePnpmLockfile(`
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      hut: { specifier: 'git+https://git.sr.ht/~u/hut#${sha}', version: 'https://git.sr.ht/~u/hut/archive/${sha}.tar.gz' }
packages:
  hut@https://git.sr.ht/~u/hut/archive/${sha}.tar.gz:
    resolution: { gitHosted: true, tarball: 'https://git.sr.ht/~u/hut/archive/${sha}.tar.gz' }
    version: 1.0.0
snapshots:
  hut@https://git.sr.ht/~u/hut/archive/${sha}.tar.gz: {}
`);
      const node = parsed.nodes.get(parsed.resolveDirect('', 'hut', '') as string);
      expect(node).toMatchObject({
        kind: 'git',
        url: `https://git.sr.ht/~u/hut/archive/${sha}.tar.gz`,
      });
    });

    it('strips only TRAILING peer groups of a source ref, never a parenthesis inside its credentials', () => {
      const parsed = parsePnpmLockfile(`
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      g: { specifier: 'git+https://u:pa(ss@h/r.git#abc', version: 'git+https://u:pa(ss@h/r.git#abc(react@18.2.0)(react-dom@18.2.0(react@18.2.0))' }
snapshots:
  g@git+https://u:pa(ss@h/r.git#abc(react@18.2.0)(react-dom@18.2.0(react@18.2.0)): {}
`);
      const node = parsed.nodes.get(parsed.resolveDirect('', 'g', '') as string);
      expect(node).toMatchObject({ kind: 'git', url: 'git+https://u:pa(ss@h/r.git#abc' });
      // the password's `(` is still there for redactUrl to remove with the rest of the userinfo
    });

    it('a parenthesised part of the URL itself is never taken for a peer group (no password prefix survives as a host)', () => {
      const url = 'git+https://u:prefix(part@host/r.git)';
      const parsed = parsePnpmLockfile(`
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      g: { specifier: '${url}', version: '${url}(react@18.2.0)' }
snapshots:
  g@${url}(react@18.2.0): {}
`);
      const node = parsed.nodes.get(parsed.resolveDirect('', 'g', '') as string);
      expect(node?.url).toBe(url); // whole: `redactUrl` still sees the `@` that ends the userinfo
      expect(redactUrl(node?.url ?? '')).toBe('git+https://host/r.git)'); // no `prefix` survives
    });

    // #432 items 16/17 (hand-written in the shape pnpm 9 writes: the patch hash precedes the peer groups, and a peer
    // that resolved to a file:/tarball/git source is spelled with its whole source)
    it('a patched source package keeps its version and pinned commit: (patch_hash=…) is stripped like a peer group', () => {
      const sha = 'b'.repeat(40);
      const parsed = parsePnpmLockfile(`
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      gp: { specifier: 'git+https://h/gp.git#${sha}', version: 'git+https://h/gp.git#${sha}(patch_hash=abc123xyz)(react@18.2.0)' }
packages:
  gp@git+https://h/gp.git#${sha}:
    resolution: { integrity: sha512-x }
    version: 1.4.0
snapshots:
  gp@git+https://h/gp.git#${sha}(patch_hash=abc123xyz)(react@18.2.0): {}
`);
      expect(parsed.nodes.get(parsed.resolveDirect('', 'gp', '') as string)).toMatchObject({
        name: 'gp',
        version: '1.4.0',
        kind: 'git',
        // the source itself, with neither the patch hash nor the peer group
        url: `git+https://h/gp.git#${sha}`,
      });
    });

    it('a source package whose peer resolved to a file:/tarball/git source still finds its metadata', () => {
      const parsed = parsePnpmLockfile(`
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      pp2: { specifier: 'http://h/pp2-2.0.0.tgz', version: 'http://h/pp2-2.0.0.tgz(fp@file:fp)(is-number@https://h/is-number-7.0.0.tgz)' }
packages:
  pp2@http://h/pp2-2.0.0.tgz:
    resolution: { tarball: 'http://h/pp2-2.0.0.tgz' }
    version: 2.0.0
snapshots:
  pp2@http://h/pp2-2.0.0.tgz(fp@file:fp)(is-number@https://h/is-number-7.0.0.tgz): {}
`);
      expect(parsed.nodes.get(parsed.resolveDirect('', 'pp2', '') as string)).toMatchObject({
        name: 'pp2',
        version: '2.0.0',
        kind: 'file',
      });
    });

    it('a patched source package with a file:/tarball peer keeps its version and a clean url (patch hash first, then the peer)', () => {
      const sha = 'c'.repeat(40);
      const parsed = parsePnpmLockfile(`
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      gp: { specifier: 'git+https://h/gp.git#${sha}', version: 'git+https://h/gp.git#${sha}(patch_hash=abc123xyz)(fp@file:fp)' }
packages:
  gp@git+https://h/gp.git#${sha}:
    resolution: { type: git, repo: 'https://h/gp.git', commit: '${sha}' }
    version: 1.2.3
snapshots:
  gp@git+https://h/gp.git#${sha}(patch_hash=abc123xyz)(fp@file:fp): {}
`);
      expect(parsed.nodes.get(parsed.resolveDirect('', 'gp', '') as string)).toMatchObject({
        version: '1.2.3',
        kind: 'git',
        url: `https://h/gp.git#${sha}`,
      });
    });

    it("a literal parenthesis in a source URL is not stripped by the metadata fallback, so another key's version is not borrowed (#432 review)", () => {
      const parsed = parsePnpmLockfile(`
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      pp2: { specifier: 'http://h/archive.tgz', version: 'http://h/archive.tgz(v2)(fp@file:fp)' }
packages:
  pp2@http://h/archive.tgz:
    resolution: { tarball: 'http://h/archive.tgz' }
    version: 9.9.9
snapshots:
  pp2@http://h/archive.tgz(v2)(fp@file:fp): {}
`);
      const node = parsed.nodes.get(parsed.resolveDirect('', 'pp2', '') as string);
      expect(node?.name).toBe('pp2');
      // the shorter URL's entry is a different package: its version is not this one's
      expect(node).not.toHaveProperty('version');
    });

    it('a trailing group without a name@version (or an unbalanced one) is not a peer suffix', () => {
      const parsed = parsePnpmLockfile(`
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      a: { specifier: 'git+https://h/r.git#abc', version: 'git+https://h/r.git#abc(x)' }
      b: { specifier: 'git+https://h/s.git#abc', version: 'git+https://h/s.git#abc)' }
snapshots:
  a@git+https://h/r.git#abc(x): {}
  b@git+https://h/s.git#abc): {}
`);
      const url = (name: string) =>
        parsed.nodes.get(parsed.resolveDirect('', name, '') as string)?.url;
      expect(url('a')).toBe('git+https://h/r.git#abc(x)');
      expect(url('b')).toBe('git+https://h/s.git#abc)');
    });

    it('keeps the pinned commit of a git source (beside the repository, never in it) so two commits stay two entries', () => {
      const parsed = parsePnpmLockfile(`
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      a: { specifier: 'git+file:///r#1111', version: 'git+file:///r#1111' }
      b: { specifier: 'git+file:///r#2222', version: 'git+file:///r#2222' }
packages:
  a@git+file:///r#1111: { resolution: { commit: '1111', repo: 'file:///r', type: git }, version: 1.0.0 }
  b@git+file:///r#2222: { resolution: { commit: '2222', repo: 'file:///r', type: git }, version: 1.0.0 }
snapshots:
  a@git+file:///r#1111: {}
  b@git+file:///r#2222: {}
`);
      const at = (name: string) => parsed.nodes.get(parsed.resolveDirect('', name, '') as string);
      expect(at('a')).toMatchObject({ kind: 'git', url: 'file:///r#1111' });
      expect(at('b')).toMatchObject({ kind: 'git', url: 'file:///r#2222' });
    });

    it('a git source with a peer suffix and no metadata still reports the URL without the suffix', () => {
      const parsed = parsePnpmLockfile(`
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      g: { specifier: 'git+https://h/r.git#abc', version: 'git+https://h/r.git#abc(react@18.2.0)' }
snapshots:
  g@git+https://h/r.git#abc(react@18.2.0): {}
`);
      const node = parsed.nodes.get(parsed.resolveDirect('', 'g', '') as string);
      expect(node).toMatchObject({ kind: 'git', url: 'git+https://h/r.git#abc' });
    });

    it('a git / tarball source with a peer suffix finds its metadata and keeps a whole URL', () => {
      const parsed = parsePnpmLockfile(`
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      zustand: { specifier: 'github:o/zustand#v4', version: 'https://codeload.github.com/o/zustand/tar.gz/abc(react@18.2.0)' }
packages:
  zustand@https://codeload.github.com/o/zustand/tar.gz/abc:
    resolution: { tarball: 'https://codeload.github.com/o/zustand/tar.gz/abc' }
    version: 4.5.0
    peerDependencies: { react: '>=16' }
snapshots:
  zustand@https://codeload.github.com/o/zustand/tar.gz/abc(react@18.2.0):
    dependencies: { react: 18.2.0 }
  react@18.2.0: {}
`);
      const node = parsed.nodes.get(parsed.resolveDirect('', 'zustand', '') as string);
      expect(node).toMatchObject({
        name: 'zustand',
        version: '4.5.0',
        kind: 'git',
        url: 'https://codeload.github.com/o/zustand/tar.gz/abc',
      });
      expect(node?.edges.map((e) => [e.kind, parsed.nodes.get(e.target)?.name])).toEqual([
        ['peer', 'react'],
      ]);
    });

    const text = `
lockfileVersion: '9.0'
importers:
  .: {}
  packages/app:
    dependencies:
      '@w/lib': { specifier: 'workspace:*', version: 'link:../lib' }
      '@w/ghost': { specifier: 'workspace:*', version: 'link:../ghost' }
      aliased: { specifier: 'npm:real@1.0.0', version: 'real@1.0.0' }
      peered: { specifier: '1.0.0', version: '1.0.0(react@18.2.0)' }
      patched: { specifier: '1.0.0', version: '1.0.0(patch_hash=abc123)' }
      gone: { specifier: '1.0.0', version: '9.9.9' }
      shorthand: 'plain-string-version'
      nonsense: { specifier: '1' }
    optionalDependencies:
      opt: { specifier: '1.0.0', version: '1.0.0' }
    devDependencies:
      dev: { specifier: '1.0.0', version: '1.0.0' }
  packages/lib:
    dependencies:
      shared: { specifier: '1.0.0', version: '1.0.0' }
    devDependencies:
      app-back: { specifier: 'workspace:*', version: 'link:../app' }
packages:
  real@1.0.0: { resolution: { integrity: x } }
  peered@1.0.0: { resolution: { integrity: x }, peerDependencies: { react: '^18', other: '*' } }
  patched@1.0.0: { resolution: { integrity: x } }
  react@18.2.0: { resolution: { integrity: x } }
  opt@1.0.0: { resolution: { integrity: x } }
  dev@1.0.0: { resolution: { integrity: x } }
  shared@1.0.0: { resolution: { integrity: x } }
  git-dep@https://codeload.github.com/o/r/tar.gz/abc123:
    resolution: { tarball: 'https://codeload.github.com/o/r/tar.gz/abc123' }
    version: 2.0.0
  dir@file:vendor/dir: { resolution: { directory: vendor/dir, type: directory } }
  tgz@file:vendor/tgz-1.0.0.tgz: { resolution: { tarball: 'file:vendor/tgz-1.0.0.tgz' }, version: 1.0.0 }
  remote@https://cdn.example.com/remote-1.0.0.tgz: { resolution: { tarball: 'https://cdn.example.com/remote-1.0.0.tgz' }, version: 1.0.0 }
snapshots:
  real@1.0.0: {}
  peered@1.0.0(react@18.2.0):
    dependencies: { react: 18.2.0, missing: 1.0.0, 'bad-ref': { not: string } }
    optionalDependencies: { opt: 1.0.0 }
  patched@1.0.0(patch_hash=abc123): {}
  react@18.2.0: {}
  opt@1.0.0: {}
  dev@1.0.0: {}
  shared@1.0.0: {}
  git-dep@https://codeload.github.com/o/r/tar.gz/abc123: {}
  dir@file:vendor/dir: {}
  tgz@file:vendor/tgz-1.0.0.tgz: {}
  remote@https://cdn.example.com/remote-1.0.0.tgz: {}
  bad-entry@1.0.0: not-a-mapping
`;
    const parsed = parsePnpmLockfile(text);
    const direct = (n: string) =>
      parsed.nodes.get(parsed.resolveDirect('packages/app', n, '') as string);

    it('an alias names the real package; a peer / patch suffix leaves the version alone', () => {
      expect(direct('aliased')).toMatchObject({ name: 'real', version: '1.0.0', kind: 'registry' });
      expect(direct('peered')).toMatchObject({ name: 'peered', version: '1.0.0' });
      expect(direct('patched')).toMatchObject({ name: 'patched', version: '1.0.0' });
      expect(direct('gone')).toBeUndefined();
      expect(direct('shorthand')).toBeUndefined();
      expect(direct('nonsense')).toBeUndefined();
    });

    it('a resolved peer is a peer edge, other dependencies are prod / optional, and missing ones are skipped', () => {
      expect(direct('peered')?.edges.map((e) => [e.kind, e.target])).toEqual([
        ['peer', 'react@18.2.0'],
        ['optional', 'opt@1.0.0'],
      ]);
    });

    it('`link:` to another importer is a workspace (its own deps, dev ones marked), to anything else a link', () => {
      const lib = direct('@w/lib');
      expect(lib).toMatchObject({ name: '@w/lib', kind: 'workspace' });
      expect(lib?.edges.map((e) => [e.kind, e.target])).toEqual([
        ['prod', 'shared@1.0.0'],
        ['dev', 'importer:packages/app'],
      ]);
      // the workspace graph may point back (a cycle): the app resolves to the same node
      expect(parsed.nodes.get('importer:packages/app')).toMatchObject({
        name: 'app-back',
        kind: 'workspace',
      });
      expect(direct('@w/ghost')).toMatchObject({ name: '@w/ghost', kind: 'link' });
    });

    it('git / file / tarball references carry their kind, URL and version', () => {
      expect(parsed.resolveDirect('', 'x', '')).toBeUndefined();
      const refs = parsePnpmLockfile(
        text.replace(
          "      gone: { specifier: '1.0.0', version: '9.9.9' }",
          `      git-dep: { specifier: 'x', version: 'https://codeload.github.com/o/r/tar.gz/abc123' }
      dir: { specifier: 'x', version: 'file:vendor/dir' }
      tgz: { specifier: 'x', version: 'file:vendor/tgz-1.0.0.tgz' }
      remote: { specifier: 'x', version: 'https://cdn.example.com/remote-1.0.0.tgz' }`,
        ),
      );
      const at = (n: string) => refs.nodes.get(refs.resolveDirect('packages/app', n, '') as string);
      expect(at('git-dep')).toMatchObject({
        name: 'git-dep',
        version: '2.0.0',
        kind: 'git',
        url: 'https://codeload.github.com/o/r/tar.gz/abc123',
      });
      expect(at('dir')).toMatchObject({ name: 'dir', kind: 'file' });
      expect(at('dir')).not.toHaveProperty('version');
      expect(at('tgz')).toMatchObject({ kind: 'file', version: '1.0.0' });
      expect(at('remote')).toMatchObject({ kind: 'file' });
    });

    it('resolves the root importer as `.` or empty, and an unknown importer to nothing', () => {
      expect(parsed.resolveDirect('.', 'anything', '')).toBeUndefined();
      expect(parsed.resolveDirect('packages/unknown', 'dev', '')).toBeUndefined();
      // the importer resolves devDependencies too; whether they count is the manifest's section and the scope
      expect(direct('dev')).toMatchObject({ name: 'dev', version: '1.0.0' });
    });
  });

  describe('5.x and 6.0', () => {
    it('a v5.4 git key that is a local path is a git source named after the dependency, never the path', () => {
      const parsed = parsePnpmLockfile(`
lockfileVersion: 5.4
specifiers: { gdep: 'git+file:///home/me/grepo#abc' }
dependencies: { gdep: /home/me/grepo/abc }
packages:
  /home/me/grepo/abc:
    resolution: { commit: abc, repo: 'file:///home/me/grepo', type: git }
`);
      const key = parsed.resolveDirect('', 'gdep', '');
      const node = key === undefined ? undefined : parsed.nodes.get(key);
      expect(node).toMatchObject({ name: 'gdep', kind: 'git', url: 'file:///home/me/grepo#abc' });
      expect(JSON.stringify([node?.name, node?.version])).not.toContain('/home/me');
    });

    it('a v6 source key with userinfo and no scheme is a source, never `name@version`', () => {
      const parsed = parsePnpmLockfile(`
lockfileVersion: '6.0'
dependencies:
  odd: { specifier: 'https://x/y.tgz', version: u:SECRET@host/foo.tgz }
packages:
  /u:SECRET@host/foo.tgz: { resolution: { tarball: 'https://u:SECRET@host/foo.tgz' } }
`);
      const key = parsed.resolveDirect('', 'odd', 'https://x/y.tgz');
      const node = key === undefined ? undefined : parsed.nodes.get(key);
      expect(node).toBeDefined();
      expect(node?.name).not.toContain('SECRET');
      expect(node?.version ?? '').not.toContain('SECRET');
    });

    it('a source key with no name in its metadata never becomes a name with its credentials', () => {
      const parsed = parsePnpmLockfile(`
lockfileVersion: 5.4
specifiers: { odd: 'github:o/r#1' }
dependencies:
  odd: https://u:SECRET@codeload.github.com/o/r/tar.gz/abc?k=SECRET
packages:
  https://u:SECRET@codeload.github.com/o/r/tar.gz/abc?k=SECRET: { resolution: { tarball: 'https://u:SECRET@codeload.github.com/o/r/tar.gz/abc?k=SECRET' } }
`);
      const key = parsed.resolveDirect('', 'odd', 'github:o/r#1');
      const node = parsed.nodes.get(key as string);
      expect(node?.name).toBeDefined();
      expect(node?.name).not.toContain('SECRET');
    });

    it('5.x: keys are /name/version_peers, aliases /name/version, specifiers listed apart; a top-level project is the root importer', () => {
      const parsed = parsePnpmLockfile(`
lockfileVersion: 5.4
specifiers: { a: 1.0.0, '@s/b': 2.0.0, alias: 'npm:real@3.0.0', peered: 1.0.0, git: 'github:o/r#1' }
dependencies:
  a: 1.0.0
  '@s/b': 2.0.0
  alias: /real/3.0.0
  peered: 1.0.0_react@18.2.0
  git: github.com/o/r/abc
  linked: link:../elsewhere
devDependencies:
  dev: 1.0.0
packages:
  /a/1.0.0: { dev: false }
  /@s/b/2.0.0: { dev: false }
  /real/3.0.0: { dev: false }
  /react/18.2.0: { dev: false }
  /peered/1.0.0_react@18.2.0:
    peerDependencies: { react: '*' }
    dependencies: { react: 18.2.0 }
  github.com/o/r/abc: { name: git, version: 1.0.1, resolution: { tarball: 'https://codeload.github.com/o/r/tar.gz/abc' } }
  /dev/1.0.0: { dev: true }
`);
      const at = (n: string) => parsed.nodes.get(parsed.resolveDirect('', n, '') as string);
      expect(at('a')).toMatchObject({ name: 'a', version: '1.0.0' });
      expect(at('@s/b')).toMatchObject({ name: '@s/b', version: '2.0.0' });
      expect(at('alias')).toMatchObject({ name: 'real', version: '3.0.0' });
      expect(at('peered')).toMatchObject({ name: 'peered', version: '1.0.0' });
      expect(at('peered')?.edges).toEqual([{ kind: 'peer', target: '/react/18.2.0' }]);
      expect(at('git')).toMatchObject({ name: 'git', kind: 'git', version: '1.0.1' });
      expect(at('linked')).toMatchObject({ name: 'linked', kind: 'link' });
      expect(at('dev')).toMatchObject({ name: 'dev', version: '1.0.0' });
    });

    it('6.0: keys are /name@version(peers), `importers` may be absent, aliases are /name@version', () => {
      const parsed = parsePnpmLockfile(`
lockfileVersion: '6.0'
dependencies:
  alias: { specifier: 'npm:real@1.0.0', version: /real@1.0.0 }
  scoped: { specifier: 1.0.0, version: 1.0.0(@s/peer@1.0.0) }
packages:
  /real@1.0.0: { resolution: { integrity: x } }
  /scoped@1.0.0(@s/peer@1.0.0): { resolution: { integrity: x } }
`);
      const at = (n: string) => parsed.nodes.get(parsed.resolveDirect('', n, '') as string);
      expect(at('alias')).toMatchObject({ name: 'real', version: '1.0.0' });
      expect(at('scoped')).toMatchObject({ name: 'scoped', version: '1.0.0' });
    });

    it('a lockfile with no packages and no importers is an empty graph', () => {
      const parsed = parsePnpmLockfile("lockfileVersion: '9.0'\nimporters: { .: {} }\n");
      expect(parsed.resolveDirect('', 'a', '')).toBeUndefined();
      const bare = parsePnpmLockfile('lockfileVersion: 5.4\n');
      expect(bare.resolveDirect('', 'a', '')).toBeUndefined();
    });

    it('a package key with no @ or / separator and an importer that is not a mapping are tolerated', () => {
      const parsed = parsePnpmLockfile(`
lockfileVersion: '9.0'
importers:
  .: not-a-mapping
  app:
    dependencies: { weird: { specifier: x, version: weird } }
snapshots:
  weird: {}
`);
      expect(parsed.resolveDirect('app', 'weird', '')).toBeUndefined();
    });
  });
});

describe('parsePnpmLockfile missing required edges', () => {
  it('a required snapshot dependency with no snapshot is missing; optional and peer ones are not', () => {
    const parsed = parsePnpmLockfile(`
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      a: { specifier: '1', version: 1.0.0 }
packages:
  a@1.0.0:
    resolution: { integrity: sha512-x }
    peerDependencies: { peer-gone: '1' }
  b@1.0.0:
    resolution: { integrity: sha512-y }
snapshots:
  a@1.0.0:
    dependencies:
      b: 1.0.0
      ghost: 9.9.9
      peer-gone: 1.0.0
    optionalDependencies:
      opt-gone: 1.0.0
  b@1.0.0: {}
`);
    const a = parsed.nodes.get(parsed.resolveDirect('', 'a', '1') as string);
    expect(a?.missing).toEqual(['ghost']);
  });

  it('a workspace importer lists its unresolved prod dependencies, not dev ones', () => {
    const parsed = parsePnpmLockfile(`
lockfileVersion: '9.0'
importers:
  .: {}
  packages/w:
    dependencies:
      ghost: { specifier: '1', version: 1.0.0 }
    devDependencies:
      dev-ghost: { specifier: '1', version: 1.0.0 }
  packages/x:
    dependencies:
      w: { specifier: 'workspace:*', version: link:../w }
`);
    const x = parsed.nodes.get(parsed.resolveDirect('packages/x', 'w', 'workspace:*') as string);
    expect(x).toBeDefined();
    const w = parsed.nodes.get('importer:packages/w');
    expect(w?.missing).toEqual(['ghost']);
  });
});
