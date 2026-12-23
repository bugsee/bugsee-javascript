import { describe, expect, it } from 'vitest';
import { LockfileError, type WorkspacePackage } from './model';
import {
  catalogNeedsEnvironment,
  parseYarnBerryLockfile,
  parseYarnCatalogs,
  yarnrcInjectsFiles,
} from './yarn-berry';

const META = '__metadata:\n  version: 8\n  cacheKey: 10c0\n';

describe('parseYarnBerryLockfile', () => {
  it('rejects what is not a Berry lockfile', () => {
    expect(() => parseYarnBerryLockfile('key: [')).toThrow(LockfileError);
    expect(() => parseYarnBerryLockfile('- a')).toThrow(/__metadata/);
    expect(() => parseYarnBerryLockfile('a: 1\n')).toThrow(/__metadata/);
    expect(() => parseYarnBerryLockfile('__metadata: 3\n')).toThrow(/__metadata/);
  });

  const text = `${META}
"a@npm:^1.0.0, a@npm:^1.2.0":
  version: 1.2.3
  resolution: "a@npm:1.2.3"
  dependencies:
    b: "npm:^2.0.0"
    missing: "npm:^9"
    self: "npm:1"
    opt: "npm:1"
  dependenciesMeta:
    opt:
      optional: true
    plain:
      built: false
  checksum: abc
  linkType: hard

"b@npm:^2.0.0":
  version: 2.0.0
  resolution: "b@npm:2.0.0"
  dependencies:
    a: "npm:^1.0.0"
  linkType: hard

"opt@npm:1":
  version: 1.0.0
  resolution: "opt@npm:1.0.0"

"my-ms@npm:ms@2.1.3":
  version: 2.1.3
  resolution: "ms@npm:2.1.3"

"@s/pkg@npm:1":
  version: 1.0.0
  resolution: "@s/pkg@npm:1.0.0"

"gp@patch:gp@https%3A//github.com/o/r.git%23commit=abc1234#~/.yarn/patches/gp.patch":
  version: 1.0.0
  resolution: "gp@patch:gp@https%3A//github.com/o/r.git%23commit=abc1234#~/.yarn/patches/gp.patch::version=1.0.0&hash=ff"

"ms@patch:ms@npm%3A2.1.2#~/.yarn/patches/ms.patch":
  version: 2.1.2
  resolution: "ms@patch:ms@npm%3A2.1.2#~/.yarn/patches/ms.patch::version=2.1.2&hash=8c1111"

"gitdep@github:o/r#1.0.2":
  version: 1.0.2
  resolution: "gitdep@https://tok:en@github.com/o/r.git#commit=abc123"

"tarball@https://example.com/t/tarball-1.0.0.tgz":
  version: 1.0.0
  resolution: "tarball@https://example.com/t/tarball-1.0.0.tgz"

"filedep@file:./vendor/f.tgz::locator=app%40workspace%3A.":
  version: 1.0.0
  resolution: "filedep@file:./vendor/f.tgz#./vendor/f.tgz::hash=1&locator=app%40workspace%3A."

"execdep@exec:./gen.js::locator=app%40workspace%3A.":
  version: 1.0.0
  resolution: "execdep@exec:./gen.js#./gen.js::hash=1&locator=app%40workspace%3A."

"linked@link:./x::locator=app%40workspace%3A.":
  version: 0.0.0-use.local
  resolution: "linked@link:./x::locator=app%40workspace%3A."

"portaled@portal:./x::locator=app%40workspace%3A.":
  version: 0.0.0-use.local
  resolution: "portaled@portal:./x::locator=app%40workspace%3A."

"@w/lib@workspace:*, @w/lib@workspace:packages/lib":
  version: 0.0.0-use.local
  resolution: "@w/lib@workspace:packages/lib"
  dependencies:
    b: "npm:^2.0.0"
    dev: "npm:1"
    both: "npm:1"
    optdep: "npm:1"
  dependenciesMeta:
    optdep:
      optional: true

"dev@npm:1":
  version: 1.0.0
  resolution: "dev@npm:1.0.0"

"both@npm:1":
  version: 1.0.0
  resolution: "both@npm:1.0.0"

"optdep@npm:1":
  version: 1.0.0
  resolution: "optdep@npm:1.0.0"

"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
  dependencies:
    a: "npm:^1.0.0"
    "@w/lib": "workspace:*"
    ms: "patch:ms@npm%3A2.1.2#~/.yarn/patches/ms.patch"

"no-resolution@npm:1":
  version: 1.0.0

"not-a-mapping@npm:1": nope
`;
  const parsed = parseYarnBerryLockfile(text);
  const at = (name: string, range: string, dir = '') =>
    parsed.nodes.get(parsed.resolveDirect(dir, name, range) as string);

  it('a block is keyed by every descriptor it satisfies; protocol-less ranges find their `npm:` entry', () => {
    expect(at('a', 'npm:^1.0.0')).toMatchObject({ name: 'a', version: '1.2.3', kind: 'registry' });
    expect(at('a', 'npm:^1.2.0')).toBe(at('a', '^1.0.0'));
    expect(at('a', '^7', 'packages/unknown')).toBeUndefined();
    expect(at('no-resolution', 'npm:1', 'packages/unknown')).toBeUndefined();
    expect(at('not-a-mapping', 'npm:1', 'packages/unknown')).toBeUndefined();
  });

  it('edges come from `dependencies`; a self edge and an unresolvable range are skipped; optional is read from dependenciesMeta', () => {
    expect(at('a', '^1.0.0')?.edges.map((e) => [e.kind, parsed.nodes.get(e.target)?.name])).toEqual(
      [
        ['prod', 'b'],
        ['optional', 'opt'],
      ],
    );
  });

  it('an alias reports the real package, a patch the base version, git a redacted URL', () => {
    expect(at('my-ms', 'npm:ms@2.1.3')).toMatchObject({
      name: 'ms',
      version: '2.1.3',
      kind: 'registry',
    });
    // a patch of a git source is a git source, not an npm package the vulnerability scan would look up
    expect(
      at('gp', 'patch:gp@https%3A//github.com/o/r.git%23commit=abc1234#~/.yarn/patches/gp.patch'),
    ).toMatchObject({ kind: 'git' });
    expect(at('ms', 'patch:ms@npm%3A2.1.2#~/.yarn/patches/ms.patch')).toMatchObject({
      name: 'ms',
      version: '2.1.2',
      kind: 'registry',
    });
    expect(at('gitdep', 'github:o/r#1.0.2')).toMatchObject({
      name: 'gitdep',
      version: '1.0.2',
      kind: 'git',
      url: 'https://tok:en@github.com/o/r.git#commit=abc123',
    });
    expect(at('tarball', 'https://example.com/t/tarball-1.0.0.tgz')).toMatchObject({
      kind: 'file',
      url: 'https://example.com/t/tarball-1.0.0.tgz',
    });
    expect(at('@s/pkg', 'npm:1')).toMatchObject({ name: '@s/pkg', version: '1.0.0' });
  });

  it('`::locator` qualifiers are not part of a descriptor; file/exec are files, link/portal projects without a version', () => {
    expect(at('filedep', 'file:./vendor/f.tgz')).toMatchObject({ kind: 'file', version: '1.0.0' });
    expect(at('execdep', 'exec:./gen.js')).toMatchObject({ kind: 'file', version: '1.0.0' });
    for (const [name, range] of [
      ['linked', 'link:./x'],
      ['portaled', 'portal:./x'],
    ] as const) {
      expect(at(name, range)).toMatchObject({ kind: 'link' });
      expect(at(name, range)).not.toHaveProperty('version');
    }
  });

  it('the importer is the workspace entry for its directory, and its own list wins over the manifest range', () => {
    expect(parsed.resolveDirect('', 'a', 'whatever-the-manifest-says')).toBe(
      parsed.resolveDirect('', 'a', 'npm:^1.0.0'),
    );
    expect(parsed.resolveDirect('.', 'a', '')).toBeDefined();
    expect(at('@w/lib', 'workspace:*', '')).toMatchObject({ kind: 'workspace', name: '@w/lib' });
    expect(at('@w/lib', 'workspace:*', '')).not.toHaveProperty('version');
    // the manifest range is the fallback for a directory the lockfile has no workspace for
    expect(at('a', 'npm:^1.0.0', 'packages/unknown')).toMatchObject({ name: 'a' });
  });

  describe('path-scoped `resolutions` pick the locator of the dependent they apply to', () => {
    const lock = `__metadata:
  version: 8

"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
  dependencies:
    express: "npm:4.19.2"
    send: "npm:0.18.0"
  languageName: unknown
  linkType: soft

"debug@npm:2.6.9":
  version: 2.6.9
  resolution: "debug@npm:2.6.9"
  languageName: node
  linkType: hard

"debug@npm:4.3.4":
  version: 4.3.4
  resolution: "debug@npm:4.3.4"
  dependencies:
    ms: "npm:2.1.2"
  languageName: node
  linkType: hard

"express@npm:4.19.2":
  version: 4.19.2
  resolution: "express@npm:4.19.2"
  dependencies:
    debug: "npm:2.6.9"
  languageName: node
  linkType: hard

"ms@npm:2.1.2":
  version: 2.1.2
  resolution: "ms@npm:2.1.2"
  languageName: node
  linkType: hard

"ms@npm:2.1.3":
  version: 2.1.3
  resolution: "ms@npm:2.1.3"
  languageName: node
  linkType: hard

"humanize-ms@npm:1.2.1":
  version: 1.2.1
  resolution: "humanize-ms@npm:1.2.1"
  languageName: node
  linkType: hard

"send@npm:0.18.0":
  version: 0.18.0
  resolution: "send@npm:0.18.0"
  dependencies:
    debug: "npm:2.6.9"
  languageName: node
  linkType: hard
`;
    const versionsOf = (
      parsed: ReturnType<typeof parseYarnBerryLockfile>,
      from: string,
      range: string,
    ) =>
      (parsed.nodes.get(parsed.resolveDirect('', from, range) as string)?.edges ?? []).map(
        (e) => parsed.nodes.get(e.target)?.version,
      );

    it('send/debug moves only send; express keeps the descriptor it asked for', () => {
      const parsed = parseYarnBerryLockfile(lock, [], undefined, { 'send/debug': '4.3.4' });
      expect(versionsOf(parsed, 'send', 'npm:0.18.0')).toEqual(['4.3.4']);
      expect(versionsOf(parsed, 'express', 'npm:4.19.2')).toEqual(['2.6.9']);
    });

    it('a resolution scoped to the workspace applies to resolveDirect as it does to its edges', () => {
      const parsed = parseYarnBerryLockfile(lock, [], undefined, { 'app/debug': '4.3.4' });
      const direct = parsed.resolveDirect('', 'send', 'npm:0.18.0');
      expect(direct).toBeDefined();
      const withDebug = lock.replace(
        '    send: "npm:0.18.0"\n  languageName: unknown',
        '    debug: "npm:2.6.9"\n    send: "npm:0.18.0"\n  languageName: unknown',
      );
      const p2 = parseYarnBerryLockfile(withDebug, [], undefined, { 'app/debug': '4.3.4' });
      expect(p2.nodes.get(p2.resolveDirect('', 'debug', 'npm:2.6.9') as string)?.version).toBe(
        '4.3.4',
      );
    });

    it('a range the importer does not declare is not rewritten by a scoped resolution', () => {
      const parsed = parseYarnBerryLockfile(lock, [], undefined, { 'app/debug': '4.3.4' });
      expect(
        parsed.nodes.get(parsed.resolveDirect('', 'debug', 'npm:2.6.9') as string)?.version,
      ).toBe('2.6.9');
    });

    it("a relative file: resolution value is the root workspace's own, not another workspace's same spec", () => {
      const text = `__metadata:
  version: 8

"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
  dependencies:
    send: "npm:0.18.0"
  languageName: unknown
  linkType: soft

"other@workspace:packages/other":
  version: 0.0.0-use.local
  resolution: "other@workspace:packages/other"
  languageName: unknown
  linkType: soft

"send@npm:0.18.0":
  version: 0.18.0
  resolution: "send@npm:0.18.0"
  dependencies:
    debug: "npm:2.6.9"
  languageName: node
  linkType: hard

"debug@npm:2.6.9":
  version: 2.6.9
  resolution: "debug@npm:2.6.9"
  languageName: node
  linkType: hard

"debug@file:./vendor/debug::locator=app%40workspace%3A.":
  version: 9.0.0
  resolution: "debug@file:./vendor/debug::locator=app%40workspace%3A."
  languageName: node
  linkType: hard

"debug@file:./vendor/debug::locator=other%40workspace%3Apackages%2Fother":
  version: 9.0.1
  resolution: "debug@file:./vendor/debug::locator=other%40workspace%3Apackages%2Fother"
  languageName: node
  linkType: hard
`;
      const parsed = parseYarnBerryLockfile(text, [], undefined, {
        'send/debug': 'file:./vendor/debug',
      });
      expect(versionsOf(parsed, 'send', 'npm:0.18.0')).toEqual(['9.0.0']);
    });

    it('the FIRST matching entry in manifest order wins, bare-name rules included', () => {
      const first = parseYarnBerryLockfile(lock, [], undefined, {
        debug: '2.6.9',
        'send/debug': '4.3.4',
      });
      expect(versionsOf(first, 'send', 'npm:0.18.0')).toEqual(['2.6.9']);
      const later = parseYarnBerryLockfile(lock, [], undefined, {
        'send/debug': '4.3.4',
        debug: '2.6.9',
      });
      expect(versionsOf(later, 'send', 'npm:0.18.0')).toEqual(['4.3.4']);
      expect(versionsOf(later, 'express', 'npm:4.19.2')).toEqual(['2.6.9']);
    });

    it('without the resolution the same lockfile links send to what it recorded', () => {
      expect(versionsOf(parseYarnBerryLockfile(lock), 'send', 'npm:0.18.0')).toEqual(['2.6.9']);
    });

    it('`**/send/debug` is the same scope; an entry of another parent or a deeper chain is not matched', () => {
      expect(
        versionsOf(
          parseYarnBerryLockfile(lock, [], undefined, { '**/send/debug': '4.3.4' }),
          'send',
          'npm:0.18.0',
        ),
      ).toEqual(['4.3.4']);
      expect(
        versionsOf(
          parseYarnBerryLockfile(lock, [], undefined, { 'a/send/debug': '4.3.4' }),
          'send',
          'npm:0.18.0',
        ),
      ).toEqual(['2.6.9']);
      expect(
        versionsOf(
          parseYarnBerryLockfile(lock, [], undefined, { 'other/debug': '4.3.4' }),
          'send',
          'npm:0.18.0',
        ),
      ).toEqual(['2.6.9']);
    });

    it('an alias target resolves by the descriptor name, not by the real package name', () => {
      // Berry keys an alias by the descriptor (`debug@npm:humanize-ms@1.2.1`) and locates it by the real package
      const aliased = lock.replace('"humanize-ms@npm:1.2.1":', '"debug@npm:humanize-ms@1.2.1":');
      const parsed = parseYarnBerryLockfile(aliased, [], undefined, {
        'send/debug': 'npm:humanize-ms@1.2.1',
      });
      const send = parsed.nodes.get(parsed.resolveDirect('', 'send', 'npm:0.18.0') as string);
      expect(send?.edges.map((e) => parsed.nodes.get(e.target)?.name)).toEqual(['humanize-ms']);
    });

    it('a scope whose range is in no descriptor falls back to the ordinary lookup', () => {
      const parsed = parseYarnBerryLockfile(lock, [], undefined, { 'send/debug': '9.9.9' });
      expect(versionsOf(parsed, 'send', 'npm:0.18.0')).toEqual(['2.6.9']);
    });

    it('a non-string resolution value is ignored', () => {
      const parsed = parseYarnBerryLockfile(lock, [], undefined, { 'send/debug': 4 as never });
      expect(versionsOf(parsed, 'send', 'npm:0.18.0')).toEqual(['2.6.9']);
    });
  });

  it('a `resolutions` override still links the dependents that asked for another range', () => {
    const parsed = parseYarnBerryLockfile(`__metadata:
  version: 8

"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
  dependencies:
    debug: "npm:^4.3.1"
    send: "npm:0.18.0"
  languageName: unknown
  linkType: soft

"debug@npm:4.3.4":
  version: 4.3.4
  resolution: "debug@npm:4.3.4"
  dependencies:
    ms: "npm:2.1.2"
  languageName: node
  linkType: hard

"ms@npm:2.1.2":
  version: 2.1.2
  resolution: "ms@npm:2.1.2"
  languageName: node
  linkType: hard

"send@npm:0.18.0":
  version: 0.18.0
  resolution: "send@npm:0.18.0"
  dependencies:
    debug: "npm:2.6.9"
    ms: "npm:2.1.3"
  languageName: node
  linkType: hard
`);
    const name = (key: string | undefined) =>
      key === undefined ? undefined : parsed.nodes.get(key);
    expect(name(parsed.resolveDirect('', 'debug', 'npm:^4.3.1'))).toMatchObject({
      version: '4.3.4',
    });
    const send = name(parsed.resolveDirect('', 'send', 'npm:0.18.0'));
    expect(send?.edges.map((e) => parsed.nodes.get(e.target)?.version)).toEqual(['4.3.4', '2.1.2']);
    // two locators of one name: no guessing which one a dependent got
    const ambiguous = parseYarnBerryLockfile(`__metadata:
  version: 8

"a@workspace:.":
  version: 0.0.0-use.local
  resolution: "a@workspace:."
  dependencies:
    x: "npm:^3"
  languageName: unknown
  linkType: soft

"x@npm:1.0.0":
  version: 1.0.0
  resolution: "x@npm:1.0.0"
  languageName: node
  linkType: hard

"x@npm:2.0.0":
  version: 2.0.0
  resolution: "x@npm:2.0.0"
  languageName: node
  linkType: hard
`);
    expect(ambiguous.resolveDirect('', 'x', 'npm:^3')).toBeUndefined();
  });

  it('a patched package is locked beside its base and counts as one package for an overridden range', () => {
    const parsed = parseYarnBerryLockfile(`__metadata:
  version: 8

"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
  dependencies:
    hm: "npm:1.2.1"
  languageName: unknown
  linkType: soft

"hm@npm:1.2.1":
  version: 1.2.1
  resolution: "hm@npm:1.2.1"
  dependencies:
    ms: "npm:^2.0.0"
  languageName: node
  linkType: hard

"ms@npm:2.1.3":
  version: 2.1.3
  resolution: "ms@npm:2.1.3"
  languageName: node
  linkType: hard

"ms@patch:ms@npm%3A2.1.3#~/.yarn/patches/ms.patch::version=2.1.3&hash=aa":
  version: 2.1.3
  resolution: "ms@patch:ms@npm%3A2.1.3#~/.yarn/patches/ms.patch::version=2.1.3&hash=aa"
  languageName: node
  linkType: hard
`);
    const hm = parsed.nodes.get(parsed.resolveDirect('', 'hm', 'npm:1.2.1') as string);
    expect(hm?.edges.map((e) => parsed.nodes.get(e.target)?.name)).toEqual(['ms']);
    expect(hm?.edges[0]?.target).toContain('@patch:');
  });

  it('a patch only merges with ITS base: another version of the package keeps the range ambiguous', () => {
    const parsed = parseYarnBerryLockfile(`__metadata:
  version: 8

"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
  dependencies:
    ms: "npm:^9"
  languageName: unknown
  linkType: soft

"ms@npm:1.0.0":
  version: 1.0.0
  resolution: "ms@npm:1.0.0"
  languageName: node
  linkType: hard

"ms@npm:2.1.3":
  version: 2.1.3
  resolution: "ms@npm:2.1.3"
  languageName: node
  linkType: hard

"ms@patch:ms@npm%3A2.1.3#~/p.patch::version=2.1.3&hash=aa":
  version: 2.1.3
  resolution: "ms@patch:ms@npm%3A2.1.3#~/p.patch::version=2.1.3&hash=aa"
  languageName: node
  linkType: hard
`);
    expect(parsed.resolveDirect('', 'ms', 'npm:^9')).toBeUndefined();
  });

  describe('catalogs (Yarn 4.10+)', () => {
    it('reads the default and the named catalogs of .yarnrc.yml, ignoring what is not a mapping of strings', () => {
      expect(
        parseYarnCatalogs(
          'catalog:\n  debug: 4.3.4\n  bad: [1]\ncatalogs:\n  r:\n    react: 18.2.0\n  s: nope\n',
          null,
        ),
      ).toEqual({ default: { debug: '4.3.4' }, named: { r: { react: '18.2.0' }, s: {} } });
      // number-, boolean- and null-looking values are strings to Yarn (FAILSAFE schema): the range "2", not 2
      expect(
        parseYarnCatalogs(
          'catalog:\n  ms: 2\n  debug: 4.3\n  flag: true\n  nil: null\ncatalogs:\n  r:\n    react: 18\n',
          null,
        ),
      ).toEqual({
        default: { ms: '2', debug: '4.3', flag: 'true', nil: 'null' },
        named: { r: { react: '18' } },
      });
      expect(parseYarnCatalogs('nodeLinker: pnp\n', null)).toEqual({ default: {}, named: {} });
      expect(parseYarnCatalogs('- not\n- a mapping\n', null)).toEqual({ default: {}, named: {} });
    });

    it('a duplicate key does not empty the catalog: the last one wins, as Yarn reads it (#432 item 12)', () => {
      expect(
        parseYarnCatalogs('catalog:\n  debug: 2.6.9\n  ms: 2.1.2\n  debug: 4.3.4\n', null),
      ).toEqual({
        default: { debug: '4.3.4', ms: '2.1.2' },
        named: {},
      });
    });

    it('expands the three Yarn interpolation forms in a range; an unset one with no default is dropped (#432 item 10)', () => {
      // _X, 1A and A.B are SET: only the name rule (a leading letter, word characters) can drop them
      const env = { V: '4.3.4', EMPTY: '', _X: 'x', '1A': 'x', 'A.B': 'x' };
      expect(
        parseYarnCatalogs(
          // biome-ignore lint/suspicious/noTemplateCurlyInString: Yarn rc interpolation, not a template
          'catalog:\n  a: ${V}\n  b: ^${V}\n  c: ${NOPE:-1.0.0}\n  d: ${EMPTY:-2.0.0}\n  e: ${EMPTY-3.0.0}\n  f: ${NOPE}\n  g: ${NOPE-}\n  h: plain\n  i: \\${V}\n  j: ${A.B}\n  k: ${V:}\n  o: ${EMPTY:}\n  p: ${_X}\n  r: ${1A}\n  q: ${V-${NOPE}}\n  l: ${NOPE:-${V}}\n  m: ${constructor}\n  n: ${V}\\}\n  s: file:..\\pkg\n',
          env,
        ).default,
      ).toEqual({
        a: '4.3.4',
        b: '^4.3.4',
        c: '1.0.0',
        d: '2.0.0',
        e: '',
        g: '',
        h: 'plain',
        s: 'file:..\\pkg', // no interpolation: a backslash is just text
      });
    });

    it('without a reliable environment (null) only values that need none are kept', () => {
      expect(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Yarn rc interpolation, not a template
        parseYarnCatalogs('catalog:\n  a: ${V}\n  b: 1.0.0\n  c: ${V:-2.0.0}\n', null).default,
      ).toEqual({ b: '1.0.0' });
    });

    it('the environment is a required argument: an unchecked one is null, never an implicit empty one (#645)', () => {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Yarn rc interpolation, not a template
      const rc = 'catalog:\n  a: ${V:-x}\n';
      // @ts-expect-error `env` has no default: omitting it must not typecheck
      const omitted = parseYarnCatalogs(rc);
      // omitted at runtime (an untyped caller) it still behaves as unknown, not as `{}`, so no fallback is guessed
      expect(omitted.default).toEqual({});
      expect(parseYarnCatalogs(rc, {}).default).toEqual({ a: 'x' });
    });

    it('a file that is not YAML is an empty catalog, never an error', () => {
      expect(parseYarnCatalogs('a: [unclosed', null)).toEqual({ default: {}, named: {} });
    });

    const lockOf = (declared: string) => `__metadata:
  version: 8

"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
  dependencies:
    ${declared}
  languageName: unknown
  linkType: soft

"debug@npm:2.6.9":
  version: 2.6.9
  resolution: "debug@npm:2.6.9"
  languageName: node
  linkType: hard

"debug@npm:4.3.4":
  version: 4.3.4
  resolution: "debug@npm:4.3.4"
  languageName: node
  linkType: hard

"react@npm:18.2.0":
  version: 18.2.0
  resolution: "react@npm:18.2.0"
  languageName: node
  linkType: hard

"react@npm:17.0.2":
  version: 17.0.2
  resolution: "react@npm:17.0.2"
  languageName: node
  linkType: hard
`;
    const catalogs = {
      default: { debug: '4.3.4' },
      named: { r: { react: '18.2.0' } },
    };
    const version = (name: string, declared: string, withCatalogs = true) => {
      const parsed = parseYarnBerryLockfile(
        lockOf(`${name}: "${declared}"`),
        [],
        withCatalogs ? catalogs : undefined,
      );
      const key = parsed.resolveDirect('', name, declared);
      return key === undefined ? undefined : parsed.nodes.get(key)?.version;
    };

    it('`catalog:` and `catalog:<name>` resolve to the range the catalog pins', () => {
      expect(version('debug', 'catalog:')).toBe('4.3.4');
      expect(version('react', 'catalog:r')).toBe('18.2.0');
    });

    it('without that catalog entry (or without catalogs at all) the dependency stays unresolved', () => {
      expect(version('ms', 'catalog:')).toBeUndefined(); // not in the default catalog
      expect(version('react', 'catalog:')).toBeUndefined(); // only in the named one
      expect(version('react', 'catalog:unknown')).toBeUndefined();
      expect(version('toString', 'catalog:')).toBeUndefined(); // a prototype name is not an entry
      expect(version('debug', 'catalog:', false)).toBeUndefined(); // two locators, no catalog to say which
    });
  });

  describe("with the workspaces' manifests, a workspace's dependencies are told apart from its devDependencies", () => {
    const workspaces: WorkspacePackage[] = [
      {
        name: '@w/lib',
        dir: 'packages/lib',
        manifest: {
          dependencies: { b: '^2.0.0' },
          devDependencies: { dev: '1', both: '1', optdep: '1' },
          optionalDependencies: { optdep: '1' },
        },
      },
      { name: 'app', dir: '', manifest: {} },
    ];
    const withManifests = parseYarnBerryLockfile(text, workspaces);
    it('marks dev edges `dev`, a dev dependency that is also a dependency `prod`, and optional ones `optional`', () => {
      const lib = withManifests.nodes.get(
        withManifests.resolveDirect('', '@w/lib', 'workspace:*') as string,
      );
      expect(lib?.edges.map((e) => [e.kind, withManifests.nodes.get(e.target)?.name])).toEqual([
        ['prod', 'b'],
        ['dev', 'dev'],
        ['dev', 'both'],
        ['optional', 'optdep'],
      ]);
    });
    it('a workspace with a manifest that declares a name in both sections is a prod edge', () => {
      const both = parseYarnBerryLockfile(text, [
        {
          name: '@w/lib',
          dir: 'packages/lib',
          manifest: { dependencies: { both: '1' }, devDependencies: { both: '1' } },
        },
      ]);
      const lib = both.nodes.get(both.resolveDirect('', '@w/lib', 'workspace:*') as string);
      expect(lib?.edges.find((e) => both.nodes.get(e.target)?.name === 'both')?.kind).toBe('prod');
    });
    it('a workspace with no supplied manifest keeps every edge `prod`, optional only from dependenciesMeta', () => {
      const lib = at('@w/lib', 'workspace:*');
      expect(lib?.edges.map((e) => e.kind)).toEqual(['prod', 'prod', 'prod', 'optional']);
    });
  });
});

describe('parseYarnBerryLockfile missing required edges', () => {
  it('a required dependency with no entry is missing; one marked optional in dependenciesMeta is not', () => {
    const parsed = parseYarnBerryLockfile(`${META}
"a@npm:1":
  version: 1.0.0
  resolution: "a@npm:1.0.0"
  dependencies:
    b: "npm:1"
    ghost: "npm:1"
    opt-gone: "npm:1"
  dependenciesMeta:
    opt-gone:
      optional: true

"b@npm:1":
  version: 1.0.0
  resolution: "b@npm:1.0.0"
`);
    expect(parsed.nodes.get('a@npm:1.0.0')?.missing).toEqual(['ghost']);
    expect(parsed.nodes.get('b@npm:1.0.0')?.missing).toBeUndefined();
  });
});

describe('parseYarnBerryLockfile missing edges: ambiguity and workspace records', () => {
  it('a name locked at several versions is ambiguous, not missing; a dev dependency of a workspace is never missing', () => {
    const parsed = parseYarnBerryLockfile(
      `${META}
"a@npm:1":
  version: 1.0.0
  resolution: "a@npm:1.0.0"
  dependencies:
    a: "npm:1"
    lodash: "npm:^9"
    lonely: "npm:^1"

"lodash@npm:3":
  version: 3.0.0
  resolution: "lodash@npm:3.0.0"

"lodash@npm:4":
  version: 4.0.0
  resolution: "lodash@npm:4.0.0"

"root@workspace:.":
  version: 0.0.0-use.local
  resolution: "root@workspace:."
  dependencies:
    a: "npm:1"
    dev-ghost: "npm:1"
    prod-ghost: "npm:1"
  languageName: unknown
  linkType: soft
`,
      [
        {
          name: 'root',
          dir: '',
          manifest: {
            dependencies: { a: '1', 'prod-ghost': '1' },
            devDependencies: { 'dev-ghost': '1' },
          },
        },
      ],
    );
    expect(parsed.nodes.get('a@npm:1.0.0')?.missing).toEqual(['lonely']);
    const root = [...parsed.nodes.values()].find((n) => n.kind === 'workspace');
    expect(root?.missing).toEqual(['prod-ghost']);
  });
});

describe('parseYarnBerryLockfile keeps the declaring locator of a relative descriptor', () => {
  const ws = (dir: string, extra = '') => `"${dir}@workspace:packages/${dir}":
  version: 0.0.0-use.local
  resolution: "${dir}@workspace:packages/${dir}"
  dependencies:
    shared: "file:./vendor/shared.tgz"${extra}
  languageName: unknown
  linkType: soft

`;
  const shared = (owner: string, version: string) =>
    `"shared@file:./vendor/shared.tgz::locator=${owner}":
  version: ${version}
  resolution: "shared@file:./vendor/shared.tgz#./vendor/shared.tgz::hash=h${version}&locator=${owner}"
  languageName: node
  linkType: hard

`;
  const text = `${META}\n${ws('app')}${ws('lib')}${shared('app%40workspace%3Apackages%2Fapp', '1.0.0')}${shared('lib%40workspace%3Apackages%2Flib', '2.0.0')}`;

  it('two workspaces declaring the same relative file: spec each get their own package', () => {
    const parsed = parseYarnBerryLockfile(text);
    const versionOf = (dir: string) =>
      parsed.nodes.get(
        parsed.resolveDirect(`packages/${dir}`, 'shared', 'file:./vendor/shared.tgz') as string,
      )?.version;
    expect(versionOf('app')).toBe('1.0.0');
    expect(versionOf('lib')).toBe('2.0.0');
    // the workspaces' own edges (workspace entries list their dependencies too) follow the same rule
    const edge = (key: string) =>
      parsed.nodes.get(key)?.edges.map((e) => parsed.nodes.get(e.target)?.version);
    expect(edge('app@workspace:packages/app')).toEqual(['1.0.0']);
    expect(edge('lib@workspace:packages/lib')).toEqual(['2.0.0']);
  });

  it('a relative descriptor declared by a package that is not a workspace follows that package', () => {
    const owner = (v: string) =>
      encodeURIComponent(
        `holder@file:./h${v}.tgz#./h${v}.tgz::hash=a${v}&locator=app%40workspace%3A.`,
      );
    const holder = (v: string) => `"holder@file:./h${v}.tgz::locator=app%40workspace%3A.":
  version: ${v}.0.0
  resolution: "holder@file:./h${v}.tgz#./h${v}.tgz::hash=a${v}&locator=app%40workspace%3A."
  dependencies:
    shared: "file:./vendor/shared.tgz"
  languageName: node
  linkType: hard

`;
    const parsed = parseYarnBerryLockfile(`${META}
"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
  dependencies:
    holder: "file:./h1.tgz"
  languageName: unknown
  linkType: soft

${holder('1')}${holder('2')}${shared(owner('1'), '1.0.0')}${shared(owner('2'), '2.0.0')}`);
    const target = (holderKey: string) => {
      const [edge] = parsed.nodes.get(holderKey)?.edges ?? [];
      return parsed.nodes.get(edge?.target as string)?.version;
    };
    const keys = [...parsed.nodes.keys()].filter((k) => k.startsWith('holder@'));
    expect(keys.map(target).sort()).toEqual(['1.0.0', '2.0.0']);
    // each holder's own tarball is the one that owns the shared package it resolved
    expect(keys.map((k) => `${k.includes('h1.tgz')}:${target(k)}`).sort()).toEqual([
      'false:2.0.0',
      'true:1.0.0',
    ]);
  });

  it('falls back to the unqualified descriptor when the declaring package is unknown', () => {
    const parsed = parseYarnBerryLockfile(text);
    // no importer: the last entry for the spec (the former behaviour), not nothing
    expect(
      parsed.nodes.get(
        parsed.resolveDirect('packages/elsewhere', 'shared', 'file:./vendor/shared.tgz') as string,
      )?.version,
    ).toBe('2.0.0');
  });

  it('an undecodable locator qualifier is kept as written, so it still tells its declaring package apart', () => {
    const w = (n: string) => `"${n}@workspace:.":
  version: 0.0.0-use.local
  resolution: "${n}@workspace:."
  dependencies:
    shared: "file:./s.tgz"
  languageName: unknown
  linkType: soft

`;
    const s = (n: string, v: string) => `"shared@file:./s.tgz::locator=${n}@workspace:.":
  version: ${v}
  resolution: "shared@file:./s.tgz#./s.tgz::hash=${v}"
  languageName: node
  linkType: hard

`;
    // `%E0@` is not valid percent-encoding: decoding fails and the qualifier stays as written
    const parsed = parseYarnBerryLockfile(
      `${META}\n${w('a%E0')}${w('b%E0')}${s('a%E0', '1.0.0')}${s('b%E0', '2.0.0')}`,
    );
    const edge = (n: string) => {
      const [e] = parsed.nodes.get(`${n}@workspace:.`)?.edges ?? [];
      return parsed.nodes.get(e?.target as string)?.version;
    };
    expect([edge('a%E0'), edge('b%E0')]).toEqual(['1.0.0', '2.0.0']);
  });
});

// #432 items 5-7 (hand-written lockfiles in the shape Berry 4 writes: a resolution rewrites the descriptor key, an
// alias is keyed by its DESCRIPTOR name and located by the real package)
describe('parseYarnBerryLockfile resolutions that are aliases, coexist with aliases, or are portal:/link:/workspace:', () => {
  const entry = (key: string, resolution: string, version: string, deps = '') =>
    `"${key}":\n  version: ${version}\n  resolution: "${resolution}"\n${deps}  languageName: node\n  linkType: hard\n\n`;
  const app = (deps: string) =>
    `"app@workspace:.":\n  version: 0.0.0-use.local\n  resolution: "app@workspace:."\n  dependencies:\n${deps}  languageName: unknown\n  linkType: soft\n\n`;
  const dep = (name: string, range: string) => `    ${name}: "${range}"\n`;
  const edgesOf = (parsed: ReturnType<typeof parseYarnBerryLockfile>, key: string) =>
    (parsed.nodes.get(key)?.edges ?? []).map((e) => {
      const n = parsed.nodes.get(e.target);
      return `${n?.name}@${n?.version ?? ''}`;
    });

  it('item 5: `debug/ms` -> an alias target links debug to the alias target, not to the one real ms', () => {
    const text = `${META}\n${app(dep('debug', 'npm:4.3.4'))}${entry('debug@npm:4.3.4', 'debug@npm:4.3.4', '4.3.4', `  dependencies:\n${dep('ms', 'npm:2.1.2')}`)}${entry('ms@npm:2.1.2', 'ms@npm:2.1.2', '2.1.2')}${entry('ms@npm:humanize-ms@1.2.1', 'humanize-ms@npm:1.2.1', '1.2.1')}`;
    const parsed = parseYarnBerryLockfile(text, [], undefined, {
      'debug/ms': 'npm:humanize-ms@1.2.1',
    });
    expect(edgesOf(parsed, 'debug@npm:4.3.4')).toEqual(['humanize-ms@1.2.1']);
  });

  it('item 6: a global resolution of a package that is also locked through an alias keeps its edge', () => {
    const text = `${META}\n${app(dep('wrap', 'npm:1.0.0'))}${entry('wrap@npm:1.0.0', 'wrap@npm:1.0.0', '1.0.0', `  dependencies:\n${dep('strip-ansi', 'npm:^6.0.0')}${dep('strip-ansi-cjs', 'npm:strip-ansi@^6.0.1')}`)}${entry('strip-ansi@npm:7.1.0', 'strip-ansi@npm:7.1.0', '7.1.0')}${entry('strip-ansi-cjs@npm:strip-ansi@^6.0.1', 'strip-ansi@npm:6.0.1', '6.0.1')}`;
    const parsed = parseYarnBerryLockfile(text, [], undefined, { 'strip-ansi': '7.1.0' });
    expect(edgesOf(parsed, 'wrap@npm:1.0.0').sort()).toEqual([
      'strip-ansi@6.0.1',
      'strip-ansi@7.1.0',
    ]);
  });

  it.each([
    'portal:../some-lib',
    'link:../some-lib',
    'workspace:packages/some-lib',
  ])('item 7: a resolution to %s keeps the edge', (target) => {
    const text = `${META}\n${app(dep('host', 'npm:1.0.0'))}${entry('host@npm:1.0.0', 'host@npm:1.0.0', '1.0.0', `  dependencies:\n${dep('some-lib', 'npm:^1.0.0')}`)}${entry(`some-lib@${target}::locator=app%40workspace%3A.`, `some-lib@${target}::locator=app%40workspace%3A.`, '0.0.0')}${entry('some-lib@npm:2.0.0', 'some-lib@npm:2.0.0', '2.0.0')}`;
    const parsed = parseYarnBerryLockfile(text, [], undefined, { 'some-lib': target });
    expect(edgesOf(parsed, 'host@npm:1.0.0')).toEqual(['some-lib@']);
  });
});

describe('reading .yarnrc.yml as YAML (#432 review)', () => {
  it('yarnrcInjectsFiles looks at the parsed keys, escaped or not, and cannot rule out a file that is not YAML', () => {
    expect(yarnrcInjectsFiles('injectEnvironmentFiles: [.env.custom]\n')).toBe(true);
    expect(yarnrcInjectsFiles('"\\u0069njectEnvironmentFiles": []\n')).toBe(true);
    expect(yarnrcInjectsFiles('a: [unclosed\n')).toBe(true);
    expect(yarnrcInjectsFiles('nodeLinker: pnp\n')).toBe(false);
    expect(yarnrcInjectsFiles('')).toBe(false);
    // the name in a VALUE or a comment is not the setting
    expect(yarnrcInjectsFiles('note: injectEnvironmentFiles\n# injectEnvironmentFiles: x\n')).toBe(
      false,
    );
    // a nested key of that name is not the top-level setting
    expect(yarnrcInjectsFiles('catalog:\n  injectEnvironmentFiles: 1\n')).toBe(false);
    expect(yarnrcInjectsFiles('- a list\n')).toBe(false);
  });

  it('catalogNeedsEnvironment is true only when a parsed catalog value refers to the environment', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Yarn rc interpolation, not a template
    expect(catalogNeedsEnvironment('catalog:\n  a: ${V}\n')).toBe(true);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Yarn rc interpolation, not a template
    expect(catalogNeedsEnvironment('catalogs:\n  r:\n    a: ^${V}\n')).toBe(true);
    expect(catalogNeedsEnvironment('catalog:\n  a: "\\u0024{V:-1}"\n')).toBe(true);
    expect(catalogNeedsEnvironment('catalog:\n  a: 1.0.0\ncatalogs:\n  r:\n    b: 2.0.0\n')).toBe(
      false,
    );
    // a reference outside the catalogs, or one that is not a string, is no catalog value
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Yarn rc interpolation, not a template
    expect(catalogNeedsEnvironment('npmRegistryServer: ${V}\ncatalog:\n  a: [1]\n  b: 1\n')).toBe(
      false,
    );
    // a sequence is not a string value, even when it holds one that refers to the environment
    expect(catalogNeedsEnvironment('catalog:\n  a: ["${"]\n')).toBe(false);
    expect(catalogNeedsEnvironment('a: [unclosed\n')).toBe(false);
    expect(catalogNeedsEnvironment('catalogs: nope\ncatalog: nope\n')).toBe(false);
  });
});
