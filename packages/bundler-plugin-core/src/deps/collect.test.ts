import { describe, expect, it } from 'vitest';
import { collectDependencies } from './collect';
import type { EdgeKind, LockNode, Manifest, NodeKind, ParsedLockfile } from './model';

type Spec = {
  name: string;
  version?: string;
  kind?: NodeKind;
  url?: string;
  edges?: Array<[EdgeKind, string]>;
};

/** A lockfile built from specs keyed by node key; every manifest dependency resolves by name to the node `name@*`. */
function lock(
  specs: Record<string, Spec>,
  resolve?: (name: string) => string | undefined,
): ParsedLockfile {
  const nodes = new Map<string, LockNode>();
  for (const [key, spec] of Object.entries(specs)) {
    nodes.set(key, {
      key,
      name: spec.name,
      ...(spec.version !== undefined ? { version: spec.version } : {}),
      kind: spec.kind ?? 'registry',
      ...(spec.url !== undefined ? { url: spec.url } : {}),
      edges: (spec.edges ?? []).map(([kind, target]) => ({ kind, target })),
    });
  }
  return {
    manager: 'npm',
    nodes,
    resolveDirect: (_dir, name) => (resolve ? resolve(name) : nodes.has(name) ? name : undefined),
  };
}

const RUNTIME = { scope: 'runtime', maxCount: 5000 } as const;

describe('collectDependencies', () => {
  it('direct dependencies come from the manifest, with the section they were declared in', () => {
    const l = lock({
      a: { name: 'a', version: '1.0.0' },
      b: { name: 'b', version: '2.0.0' },
      c: { name: 'c', version: '3.0.0' },
      d: { name: 'd', version: '4.0.0' },
    });
    const manifest: Manifest = {
      dependencies: { a: '^1' },
      optionalDependencies: { b: '^2' },
      peerDependencies: { c: '^3' },
      devDependencies: { d: '^4' },
    };
    const { entries } = collectDependencies(l, '', manifest, RUNTIME);
    expect(entries.map((e) => [e.name, e.scope, e.direct])).toEqual([
      ['a', 'dependencies', true],
      ['b', 'optionalDependencies', true],
      ['c', 'peerDependencies', true],
    ]);
    const all = collectDependencies(l, '', manifest, { scope: 'all', maxCount: 10 });
    expect(all.entries.map((e) => e.name)).toEqual(['a', 'b', 'c', 'd']);
    expect(all.entries[3]).toMatchObject({ scope: 'devDependencies' });
  });

  it('a package declared in several sections keeps the most runtime one; an unresolved one is dropped', () => {
    const l = lock({ a: { name: 'a', version: '1' } });
    const { entries } = collectDependencies(
      l,
      '',
      { devDependencies: { a: '1', ghost: '1' }, peerDependencies: { a: '1' } },
      { scope: 'all', maxCount: 9 },
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ name: 'a', scope: 'peerDependencies' });
  });

  it('reports a required declared dependency the lockfile does not resolve; optional and peer ones are not reported', () => {
    const l = lock({ a: { name: 'a', version: '1' } });
    const { entries, unresolved } = collectDependencies(
      l,
      '',
      {
        dependencies: { a: '1', gone: '1' },
        optionalDependencies: { 'other-platform': '1' },
        peerDependencies: { 'absent-peer': '1' },
        devDependencies: { 'dev-gone': '1' },
      },
      RUNTIME,
    );
    expect(entries.map((e) => e.name)).toEqual(['a']);
    expect(unresolved).toEqual(['gone']);
    const all = collectDependencies(
      l,
      '',
      { dependencies: { a: '1' }, devDependencies: { 'dev-gone': '1' } },
      { scope: 'all', maxCount: 9 },
    );
    expect(all.unresolved).toEqual(['dev-gone']);
  });

  it('missingRequired is the distinct, sorted names missing from REACHED packages only', () => {
    const l = lock({
      a: { name: 'a', version: '1' },
      b: { name: 'b', version: '1' },
      off: { name: 'off', version: '1' },
    });
    (l.nodes.get('a') as LockNode).edges.push({ kind: 'prod', target: 'b' });
    (l.nodes.get('a') as LockNode).missing = ['zed', 'alpha'];
    (l.nodes.get('b') as LockNode).missing = ['alpha'];
    (l.nodes.get('off') as LockNode).missing = ['unreached'];
    const { missingRequired } = collectDependencies(l, '', { dependencies: { a: '1' } }, RUNTIME);
    expect(missingRequired).toEqual(['alpha', 'zed']);
    const none = collectDependencies(l, '', { dependencies: { off: '1' } }, RUNTIME);
    expect(none.missingRequired).toEqual(['unreached']);
    expect(
      collectDependencies(
        lock({ c: { name: 'c', version: '1' } }),
        '',
        { dependencies: { c: '1' } },
        RUNTIME,
      ).missingRequired,
    ).toEqual([]);
  });

  it('ignores malformed manifest sections and ranges', () => {
    const l = lock({ a: { name: 'a', version: '1' } });
    const manifest = {
      dependencies: { a: 1, b: '1' },
      optionalDependencies: null,
      peerDependencies: 'x',
    } as unknown as Manifest;
    expect(collectDependencies(l, '', manifest, RUNTIME).entries).toEqual([]);
  });

  it("transitives are what the direct deps reach; a reached node's dev edges are never followed; parents are collected", () => {
    const l = lock({
      app: {
        name: 'app',
        version: '1',
        edges: [
          ['prod', 'x'],
          ['dev', 'devtool'],
          ['optional', 'y'],
          ['peer', 'p'],
        ],
      },
      x: { name: 'x', version: '1', edges: [['prod', 'y']] },
      y: { name: 'y', version: '1' },
      p: { name: 'p', version: '1' },
      devtool: { name: 'devtool', version: '1' },
      unrelated: { name: 'unrelated', version: '1' },
    });
    const runtime = collectDependencies(l, '', { dependencies: { app: '1' } }, RUNTIME).entries;
    expect(runtime.map((e) => [e.name, e.direct, e.parents])).toEqual([
      ['app', true, undefined],
      ['p', false, ['library::app']],
      ['x', false, ['library::app']],
      ['y', false, ['library::app', 'library::x']],
    ]);
    const all = collectDependencies(
      l,
      '',
      { dependencies: { app: '1' } },
      { scope: 'all', maxCount: 99 },
    ).entries;
    // a sibling workspace package's tooling is not this build's, in `all` scope too
    expect(all.map((e) => e.name)).not.toContain('devtool');
    expect(all.map((e) => e.name)).not.toContain('unrelated');
    // ...whereas the built package's OWN devDependencies are directs in `all`
    const own = collectDependencies(
      l,
      '',
      { dependencies: { app: '1' }, devDependencies: { devtool: '1' } },
      { scope: 'all', maxCount: 99 },
    ).entries;
    expect(own.find((e) => e.name === 'devtool')).toMatchObject({
      direct: true,
      scope: 'devDependencies',
    });
  });

  it('survives cycles, self edges and edges to missing nodes', () => {
    const l = lock({
      a: {
        name: 'a',
        version: '1',
        edges: [
          ['prod', 'b'],
          ['prod', 'a'],
          ['prod', 'gone'],
        ],
      },
      b: { name: 'b', version: '1', edges: [['prod', 'a']] },
    });
    const { entries } = collectDependencies(l, '', { dependencies: { a: '1' } }, RUNTIME);
    expect(entries.map((e) => [e.name, e.parents])).toEqual([
      ['a', ['library::b']],
      ['b', ['library::a']],
    ]);
  });

  it('a resolved key with no node is skipped; the same node reached twice is listed once', () => {
    const l = lock({ a: { name: 'a', version: '1' } }, (name) =>
      name === 'ghost' ? 'missing-key' : 'a',
    );
    const { entries } = collectDependencies(
      l,
      '',
      { dependencies: { ghost: '1', twice: '1', again: '1' } },
      RUNTIME,
    );
    expect(entries).toHaveLength(1);
  });

  it('the same package at two versions is two entries whose ids carry the version', () => {
    const l = lock(
      {
        top: { name: 'top', version: '1', edges: [['prod', 'ms2']] },
        ms2: { name: 'ms', version: '2.1.2' },
        ms3: { name: 'ms', version: '2.1.3' },
      },
      (name) => ({ top: 'top', ms: 'ms3' })[name],
    );
    const { entries } = collectDependencies(
      l,
      '',
      { dependencies: { top: '1', ms: '1' } },
      RUNTIME,
    );
    expect(entries.map((e) => [e.id, e.version, e.direct, e.parents])).toEqual([
      ['library::ms@2.1.3', '2.1.3', true, undefined],
      ['library::top', '1', true, undefined],
      ['library::ms@2.1.2', '2.1.2', false, ['library::top']],
    ]);
  });

  it('two sources of one name that agree on the version still get distinct ids', () => {
    const l = lock(
      {
        top: {
          name: 'top',
          version: '1',
          edges: [
            ['prod', 'reg'],
            ['prod', 'git'],
          ],
        },
        reg: { name: 'foo', version: '1.0.0' },
        git: { name: 'foo', version: '1.0.0', kind: 'git', url: 'https://github.com/o/foo.git' },
      },
      (name) => (name === 'top' ? 'top' : undefined),
    );
    const { entries } = collectDependencies(l, '', { dependencies: { top: '1' } }, RUNTIME);
    const ids = entries.filter((e) => e.name === 'foo').map((e) => e.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it('nodes that differ only by lockfile detail (a pnpm peer suffix) are ONE entry with the parents of both', () => {
    const l = lock({
      a: { name: 'a', version: '1', edges: [['prod', 'x1']] },
      b: { name: 'b', version: '1', edges: [['prod', 'x2']] },
      x1: { name: 'x', version: '1.0.0' },
      x2: { name: 'x', version: '1.0.0' },
    });
    const { entries } = collectDependencies(l, '', { dependencies: { a: '1', b: '1' } }, RUNTIME);
    expect(entries.map((e) => [e.id, e.parents])).toEqual([
      ['library::a', undefined],
      ['library::b', undefined],
      ['library::x', ['library::a', 'library::b']],
    ]);
  });

  it('when merged nodes are declared in two sections the most runtime one is the scope', () => {
    const l = lock({ p1: { name: 'p', version: '1' }, p2: { name: 'p', version: '1' } });
    const { entries } = collectDependencies(
      l,
      '',
      { devDependencies: { p1: '1' }, peerDependencies: { p2: '1' } },
      { scope: 'all', maxCount: 9 },
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ scope: 'peerDependencies', direct: true });
    const reversed = collectDependencies(
      l,
      '',
      { devDependencies: { p2: '1' }, dependencies: { p1: '1' } },
      { scope: 'all', maxCount: 9 },
    );
    expect(reversed.entries[0]?.scope).toBe('dependencies');
  });

  it('sends a git URL redacted, with the pinned commit in `version`, and omits an unparseable one', () => {
    const l = lock({
      pinned: {
        name: 'pinned',
        version: '1.0.0',
        kind: 'git',
        url: 'git+https://u:p@ss@h/o/r.git?token=T#0123456789abcdef0123456789abcdef01234567',
      },
      tag: { name: 'tag', version: '2.0.0', kind: 'git', url: 'github:o/r#v2' },
      odd: { name: 'odd', version: '3.0.0', kind: 'git', url: 'https://h/x?a@b' },
    });
    const { entries } = collectDependencies(
      l,
      '',
      { dependencies: { pinned: '1', tag: '1', odd: '1' } },
      RUNTIME,
    );
    const by = Object.fromEntries(entries.map((e) => [e.name, e]));
    expect(by.pinned).toMatchObject({
      version: '0123456789abcdef0123456789abcdef01234567',
      url: 'git+https://h/o/r.git',
    });
    expect(by.tag).toMatchObject({ version: '2.0.0', url: 'github:o/r' });
    expect(by.odd).toMatchObject({ version: '3.0.0' });
    expect(by.odd).not.toHaveProperty('url');
    expect(JSON.stringify(entries)).not.toMatch(/ss@|token|u:p/);
  });

  it("never sends the url of a local-path or file: git source (it would carry the developer's user name)", () => {
    const l = lock({
      a: {
        name: 'a',
        version: '1.0.0',
        kind: 'git',
        url: 'git+file:///Users/alice/src/fork.git#0123456789abcdef0123456789abcdef01234567',
      },
      b: { name: 'b', version: '1.0.0', kind: 'git', url: 'file:///home/alice/b' },
      c: { name: 'c', version: '1.0.0', kind: 'git', url: '/Users/alice/c' },
      d: { name: 'd', version: '1.0.0', kind: 'git', url: 'C:/Users/alice/d' },
      e: { name: 'e', version: '1.0.0', kind: 'git', url: 'https://h/o/e.git' },
    });
    const { entries } = collectDependencies(
      l,
      '',
      { dependencies: { a: '1', b: '1', c: '1', d: '1', e: '1' } },
      RUNTIME,
    );
    const by = Object.fromEntries(entries.map((e) => [e.name, e]));
    for (const name of ['a', 'b', 'c', 'd']) {
      expect(by[name], name).toBeDefined();
      expect(by[name], name).not.toHaveProperty('url');
    }
    expect(by.a?.version).toBe('0123456789abcdef0123456789abcdef01234567'); // the entry and its commit are kept
    expect(by.e).toMatchObject({ url: 'https://h/o/e.git' });
    expect(JSON.stringify(entries)).not.toMatch(/alice/);
  });

  it('two git revisions of one name get distinct ids that never carry a raw lockfile key', () => {
    const l = lock(
      {
        'shared@git+https://u:SECRET@h/o/r.git#aaaaaaa': {
          name: 'shared',
          kind: 'git',
          url: 'git+https://u:SECRET@h/o/r.git#aaaaaaa1111111111111111111111111111111',
        },
        'shared@git+https://u:SECRET@h/o/r.git#bbbbbbb': {
          name: 'shared',
          kind: 'git',
          url: 'git+https://u:SECRET@h/o/r.git#bbbbbbb2222222222222222222222222222222',
        },
        'plain@x': { name: 'plain', kind: 'git', url: 'https://h/p.git' },
        'plain@y': { name: 'plain', kind: 'git', url: 'https://h/q.git' },
      },
      (name) =>
        ({ shared: 'shared@git+https://u:SECRET@h/o/r.git#aaaaaaa', plain: 'plain@x' })[name],
    );
    const withSecond = lock(
      {
        top: {
          name: 'top',
          version: '1',
          edges: [
            ['prod', 'shared@git+https://u:SECRET@h/o/r.git#bbbbbbb'],
            ['prod', 'plain@y'],
          ],
        },
        ...Object.fromEntries(l.nodes),
      },
      (name) =>
        (
          ({
            top: 'top',
            shared: 'shared@git+https://u:SECRET@h/o/r.git#aaaaaaa',
            plain: 'plain@x',
          }) as Record<string, string>
        )[name],
    );
    const { entries } = collectDependencies(
      withSecond,
      '',
      { dependencies: { top: '1', shared: '1', plain: '1' } },
      RUNTIME,
    );
    const ids = entries.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(JSON.stringify(entries)).not.toMatch(/SECRET|u:/);
    expect(
      entries
        .filter((e) => e.name === 'shared')
        .map((e) => e.version)
        .sort(),
    ).toEqual(['aaaaaaa1111111111111111111111111111111', 'bbbbbbb2222222222222222222222222222222']);
  });

  it('copies of one git source that differ only in credentials are ONE entry', () => {
    const git = (token: string) => ({
      name: 'shared',
      version: '1.0.0',
      kind: 'git' as const,
      url: `git+https://u:${token}@h/o/r.git#abc1234`,
    });
    const l = lock(
      {
        top: {
          name: 'top',
          version: '1',
          edges: [
            ['prod', 'a'],
            ['prod', 'b'],
          ],
        },
        a: git('one'),
        b: git('two'),
      },
      (name) => ({ top: 'top' })[name],
    );
    const { entries } = collectDependencies(l, '', { dependencies: { top: '1' } }, RUNTIME);
    // both copies are reached, and merge: the same repository at the same commit
    expect(entries.filter((e) => e.name === 'shared')).toHaveLength(1);
  });

  it('two git sources of one name and version whose URLs are both omitted stay two entries (#432 items 15/19)', () => {
    // protocol-relative and an `@` in the path: the spec omits both URLs, so neither is a pinned repository
    const git = (url: string) => ({ name: 'shared', version: '1.0.0', kind: 'git' as const, url });
    const l = lock(
      {
        top: {
          name: 'top',
          version: '1',
          edges: [
            ['prod', 'a'],
            ['prod', 'b'],
            ['prod', 'c'],
          ],
        },
        a: git('//h/one.git'),
        b: git('git+https://h/two.git/p@q'),
        c: git('//u:SECRET@h/one.git'), // the same source as a, only a credential differs
      },
      (name) => ({ top: 'top' })[name],
    );
    const { entries } = collectDependencies(l, '', { dependencies: { top: '1' } }, RUNTIME);
    const shared = entries.filter((e) => e.name === 'shared');
    // a and c are the same source (merge); b differs
    expect(shared).toHaveLength(2);
    expect(shared.every((e) => e.url === undefined)).toBe(true);
    expect(JSON.stringify(entries)).not.toMatch(/h\/one|h\/two/);
  });

  it('omitted git URLs that differ only in a query token are ONE entry; a ref fragment stays identity (#432 review)', () => {
    // the `@` after the first `/` makes the URL ambiguous, so redactUrl omits it; the token is not an identity
    const git = (url: string) => ({ name: 'shared', version: '1.0.0', kind: 'git' as const, url });
    const l = lock(
      {
        top: {
          name: 'top',
          version: '1',
          edges: [
            ['prod', 'a'],
            ['prod', 'b'],
            ['prod', 'c'],
            ['prod', 'd'],
            ['prod', 'e'],
            ['prod', 'f'],
          ],
        },
        d: git('git+https://h/o/r@scope.git#v1'),
        e: git('git+https://h/o/r@scope.git#v2'),
        f: git('git+https://h/o/r@scope.git?y=2#v1'), // d again, with a query token
        a: git('git+https://h/o/r@scope.git?token=one#abc1234'),
        b: git('git+https://h/o/r@scope.git?token=two#abc1234'),
        c: git('git+https://h/o/other@scope.git?token=one#abc1234'),
      },
      (name) => ({ top: 'top' })[name],
    );
    const { entries } = collectDependencies(l, '', { dependencies: { top: '1' } }, RUNTIME);
    // a and b are one repository (only the query token differs); c is another (different path); d and e name
    // different refs (`#v1`, `#v2`) of the first one, which is identity, not a token
    expect(entries.filter((e) => e.name === 'shared')).toHaveLength(4);
    expect(JSON.stringify(entries)).not.toMatch(/token|one|two/);
  });

  it('file sources that differ by a resource-selecting query stay apart, but not by credentials alone', () => {
    const file = (url: string) => ({ name: 'tool', version: '1.0.0', kind: 'file' as const, url });
    const l = lock(
      {
        top: {
          name: 'top',
          version: '1',
          edges: [
            ['prod', 'one'],
            ['prod', 'two'],
            ['prod', 'one-again'],
          ],
        },
        one: file('https://a.example/download?id=one'),
        two: file('https://a.example/download?id=two'),
        'one-again': file('https://u:SECRET@a.example/download?id=one'),
      },
      (name) => ({ top: 'top' })[name],
    );
    const { entries } = collectDependencies(l, '', { dependencies: { top: '1' } }, RUNTIME);
    expect(entries.filter((e) => e.name === 'tool')).toHaveLength(2);
    expect(JSON.stringify(entries)).not.toMatch(/SECRET|id=/);
  });

  it('maps node kinds onto wire types, ecosystem, version and url', () => {
    const l = lock({
      reg: { name: 'reg', version: '1.0.0' },
      git: { name: 'git', version: '2.0.0', kind: 'git', url: 'git+https://h/x.git#abc' },
      gitNoUrl: { name: 'gitNoUrl', kind: 'git' },
      ws: { name: '@o/ws', version: '9.9.9', kind: 'workspace' },
      link: { name: 'link', kind: 'link' },
      file: { name: 'file', version: '3.0.0', kind: 'file', url: 'https://cdn/x.tgz' },
    });
    const { entries } = collectDependencies(
      l,
      '',
      { dependencies: { reg: '1', git: '1', gitNoUrl: '1', ws: '1', link: '1', file: '1' } },
      RUNTIME,
    );
    const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
    expect(byName.reg).toEqual({
      id: 'library::reg',
      group: '',
      name: 'reg',
      version: '1.0.0',
      direct: true,
      scope: 'dependencies',
      type: 'library',
      ecosystem: 'npm',
    });
    expect(byName.git).toEqual({
      id: 'library::git',
      group: '',
      name: 'git',
      version: '2.0.0',
      direct: true,
      scope: 'dependencies',
      type: 'library',
      url: 'git+https://h/x.git',
    });
    expect(byName.gitNoUrl).toEqual({
      id: 'library::gitNoUrl',
      group: '',
      name: 'gitNoUrl',
      direct: true,
      scope: 'dependencies',
      type: 'library',
    });
    expect(byName['@o/ws']).toEqual({
      id: 'project::@o/ws',
      group: '',
      name: '@o/ws',
      direct: true,
      scope: 'dependencies',
      type: 'project',
    });
    expect(byName.link).toMatchObject({ type: 'project' });
    expect(byName.file).toEqual({
      id: 'file::file',
      group: '',
      name: 'file',
      version: '3.0.0',
      direct: true,
      scope: 'dependencies',
      type: 'file',
    });
  });

  it('two workspace/link nodes of the same name keep distinct ids', () => {
    const l = lock({
      w1: { name: 'w', kind: 'workspace' },
      w2: { name: 'w', kind: 'workspace' },
    });
    const { entries } = collectDependencies(l, '', { dependencies: { w1: '1', w2: '1' } }, RUNTIME);
    expect(entries.map((e) => e.id)).toEqual(['project::w@w1', 'project::w@w2']);
  });

  describe('maxCount', () => {
    const l = lock({
      a: { name: 'a', version: '1', edges: [['prod', 'c']] },
      b: { name: 'b', version: '1', edges: [['prod', 'c']] },
      c: { name: 'c', version: '1' },
      d: { name: 'd', version: '1', edges: [['prod', 'b']] },
    });
    const manifest = { dependencies: { a: '1', b: '1', d: '1' } };
    it('keeps the direct dependencies first, flags truncation, and never dangles a parent', () => {
      const { entries, truncated } = collectDependencies(l, '', manifest, {
        scope: 'runtime',
        maxCount: 3,
      });
      expect(truncated).toBe(true);
      expect(entries.map((e) => e.name)).toEqual(['a', 'b', 'd']);
      // `c` was dropped, and `b`'s only parent `d`... survives; `d` is not a parent of anything kept except b
      expect(entries.find((e) => e.name === 'b')?.parents).toEqual(['library::d']);
    });
    it('drops a parents list that only named dropped entries', () => {
      const small = lock({
        a: { name: 'a', version: '1', edges: [['prod', 'b']] },
        b: { name: 'b', version: '1' },
      });
      const { entries } = collectDependencies(
        small,
        '',
        { dependencies: { a: '1' }, devDependencies: {} },
        { scope: 'runtime', maxCount: 1 },
      );
      expect(entries.map((e) => e.name)).toEqual(['a']);
      const tx = lock({
        a: { name: 'a', version: '1', edges: [['prod', 'b']] },
        b: { name: 'b', version: '1', edges: [['prod', 'a']] },
      });
      const cut = collectDependencies(
        tx,
        '',
        { dependencies: { a: '1' } },
        { scope: 'runtime', maxCount: 1 },
      );
      expect(cut.entries).toHaveLength(1);
      expect(cut.entries[0]?.parents).toBeUndefined();
    });
    it('a list under the cap is not truncated; 0 or a negative cap keeps nothing', () => {
      expect(
        collectDependencies(l, '', manifest, { scope: 'runtime', maxCount: 4 }).truncated,
      ).toBe(false);
      expect(collectDependencies(l, '', manifest, { scope: 'runtime', maxCount: 0 })).toEqual({
        entries: [],
        truncated: true,
        unresolved: [],
        missingRequired: [],
      });
      expect(
        collectDependencies(l, '', manifest, { scope: 'runtime', maxCount: -5 }).entries,
      ).toEqual([]);
    });
  });
});
