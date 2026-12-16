import { describe, expect, it } from 'vitest';
import { LockfileError, type WorkspacePackage } from './model';
import { parseYarnClassicLockfile, splitDescriptor } from './yarn-classic';

const HEADER = '# yarn lockfile v1\n\n\n';

describe('splitDescriptor', () => {
  it('splits at the @ that is not the scope marker', () => {
    expect(splitDescriptor('a@^1.0.0')).toEqual({ name: 'a', range: '^1.0.0' });
    expect(splitDescriptor('@s/a@npm:@s/b@1')).toEqual({ name: '@s/a', range: 'npm:@s/b@1' });
    expect(splitDescriptor('bare')).toEqual({ name: 'bare', range: '' });
  });
});

describe('parseYarnClassicLockfile', () => {
  it('rejects text that is not the format', () => {
    expect(() => parseYarnClassicLockfile('no colon here\n')).toThrow(LockfileError);
    expect(() => parseYarnClassicLockfile('  indented\n')).toThrow(/before any entry/);
  });

  const text = `${HEADER}
"@s/a@^1.0.0", "@s/a@^1.2.0":
  version "1.2.3"
  resolved "https://registry.yarnpkg.com/@s/a/-/a-1.2.3.tgz#sha"
  integrity sha512-x
  dependencies:
    b "^2.0.0"
    "@s/c" "3"
    unquoted ^1
  optionalDependencies:
    opt "1"
  somethingElse:
    ignored "x"

b@^2.0.0:
  version "2.0.0"

"@s/c@3":
  version "3.0.0"

opt@1:
  version "1.0.0"

unquoted@^1:
  version "1.1.0"

"my-ms@npm:ms@2.1.3":
  version "2.1.3"
  resolved "https://registry.yarnpkg.com/ms/-/ms-2.1.3.tgz#h"

"gitdep@git+https://tok:en@github.com/o/r.git#1.0.2":
  version "1.0.2"
  resolved "git+https://tok:en@github.com/o/r.git#abc"

"tarball@https://cdn.example.com/t-1.0.0.tgz":
  version "1.0.0"
  resolved "https://cdn.example.com/t-1.0.0.tgz#h"

"filedep@file:./vendor/f.tgz":
  version "1.0.0"
  resolved "file:./vendor/f.tgz#h"

"bunfile@file:./local-dir":
  version "local-dir"
  resolved "local-dir"

"linked@link:./x":
  version "0.0.0"
  uid ""

"portal@portal:./x":
  version "0.0.0"

"@s/a@^9":
`;
  const parsed = parseYarnClassicLockfile(text);
  const at = (name: string, range: string) =>
    parsed.nodes.get(parsed.resolveDirect('', name, range) as string);

  it('a github: shorthand keeps its own URL, pinned by the commit of the codeload URL it resolved to', () => {
    const sha1 = '1111111111111111111111111111111111111111';
    const sha2 = '2222222222222222222222222222222222222222';
    const parsed = parseYarnClassicLockfile(
      `${HEADER}"r@github:o/r#main":\n  version "1.0.0"\n  resolved "https://codeload.github.com/o/r/tar.gz/${sha1}"\n\n"r@github:o/r#dev":\n  version "1.0.0"\n  resolved "https://codeload.github.com/o/r/tar.gz/${sha2}"\n`,
    );
    const url = (range: string) =>
      parsed.nodes.get(parsed.resolveDirect('', 'r', range) as string)?.url;
    expect(url('github:o/r#main')).toBe(`github:o/r#${sha1}`);
    expect(url('github:o/r#dev')).toBe(`github:o/r#${sha2}`);
  });

  it('an https repository page on a known host (no .git) is a git source pinned by its resolved commit', () => {
    const sha = '4dcfff4ed9e36ad761a1a24d3899c832382d7254';
    const parsed = parseYarnClassicLockfile(
      `${HEADER}"is-windows@https://github.com/jonschlinkert/is-windows#1.0.2":\n  version "1.0.2"\n  resolved "https://github.com/jonschlinkert/is-windows#${sha}"\n`,
    );
    const node = parsed.nodes.get(
      parsed.resolveDirect(
        '',
        'is-windows',
        'https://github.com/jonschlinkert/is-windows#1.0.2',
      ) as string,
    );
    expect(node).toMatchObject({ kind: 'git' });
    expect(node?.url).toContain(sha);
  });

  it('a block is keyed by every descriptor it satisfies, scoped or not, quoted or not', () => {
    for (const range of ['^1.0.0', '^1.2.0']) {
      expect(at('@s/a', range)).toMatchObject({ name: '@s/a', version: '1.2.3', kind: 'registry' });
    }
    expect(at('@s/a', '^1.2.0')).toBe(at('@s/a', '^1.0.0'));
    expect(at('@s/a', '^7')).toBeUndefined();
  });

  it('dependencies and optionalDependencies are edges; unread sections and unresolvable ranges are not', () => {
    expect(
      at('@s/a', '^1.0.0')?.edges.map((e) => [e.kind, parsed.nodes.get(e.target)?.name]),
    ).toEqual([
      ['prod', 'b'],
      ['prod', '@s/c'],
      ['prod', 'unquoted'],
      ['optional', 'opt'],
    ]);
  });

  it('a registry tarball outside /-/ is registry; a URL range with integrity stays a file', () => {
    const parsed = parseYarnClassicLockfile(`${HEADER}
"gh@^1.2.0":
  version "1.2.0"
  resolved "https://npm.pkg.github.com/download/@acme/gh/1.2.0/abc#0123456789abcdef0123456789abcdef01234567"
  integrity sha512-x

"url@https://cdn.example.com/url-1.0.0.tgz":
  version "1.0.0"
  resolved "https://cdn.example.com/url-1.0.0.tgz#h"
  integrity sha512-y
`);
    expect(parsed.nodes.get('yarn:gh@^1.2.0')).toMatchObject({
      kind: 'registry',
      version: '1.2.0',
    });
    expect(parsed.nodes.get('yarn:gh@^1.2.0')).not.toHaveProperty('url');
    expect(parsed.nodes.get('yarn:url@https://cdn.example.com/url-1.0.0.tgz')).toMatchObject({
      kind: 'file',
      url: 'https://cdn.example.com/url-1.0.0.tgz',
    });
  });

  it('a block merging a semver range with a URL range stays a file (the URL is not the first descriptor)', () => {
    const parsed = parseYarnClassicLockfile(`${HEADER}
"x@^1.0.0", "x@https://cdn.example.com/x-1.0.0.tgz":
  version "1.0.0"
  resolved "https://cdn.example.com/x-1.0.0.tgz#0123456789abcdef0123456789abcdef01234567"
  integrity sha512-y
`);
    expect(parsed.nodes.get('yarn:x@^1.0.0')).toMatchObject({ kind: 'file' });
  });

  it('an alias reports the real package; git keeps its URL as written (redacted where it is sent); link is a link', () => {
    expect(at('my-ms', 'npm:ms@2.1.3')).toMatchObject({
      name: 'ms',
      version: '2.1.3',
      kind: 'registry',
    });
    expect(at('gitdep', 'git+https://tok:en@github.com/o/r.git#1.0.2')).toMatchObject({
      kind: 'git',
      version: '1.0.2',
      url: 'git+https://tok:en@github.com/o/r.git#1.0.2',
    });
    expect(at('tarball', 'https://cdn.example.com/t-1.0.0.tgz')).toMatchObject({
      kind: 'file',
      url: 'https://cdn.example.com/t-1.0.0.tgz',
      version: '1.0.0',
    });
    expect(at('filedep', 'file:./vendor/f.tgz')).toMatchObject({ kind: 'file', version: '1.0.0' });
    // Bun's rendering of a file dependency puts a path where the version goes
    expect(at('bunfile', 'file:./local-dir')).toMatchObject({ kind: 'file' });
    expect(at('bunfile', 'file:./local-dir')).not.toHaveProperty('version');
    expect(at('linked', 'link:./x')).toMatchObject({ kind: 'link' });
    expect(at('linked', 'link:./x')).not.toHaveProperty('version');
    expect(at('portal', 'portal:./x')).toMatchObject({ kind: 'link' });
  });

  it('a descriptor with no block body is tolerated', () => {
    expect(at('@s/a', '^9')).toMatchObject({ name: '@s/a', kind: 'registry' });
    expect(at('@s/a', '^9')).not.toHaveProperty('version');
  });

  it('a malformed top-level line is reported without quoting it (it may hold a credentialed URL)', () => {
    expect(() => parseYarnClassicLockfile('gitdep@git+https://u:SECRET@h/r.git#main\n')).toThrow(
      /unexpected top-level line \(no trailing colon\)$/,
    );
  });

  it('a header with no descriptor is ignored', () => {
    const parsed = parseYarnClassicLockfile(
      `${HEADER}"":\n  version "1.0.0"\n\na@1:\n  version "2.0.0"\n`,
    );
    expect(parsed.nodes.size).toBe(1);
  });

  it('CRLF line endings and blank lines parse the same', () => {
    const crlf = parseYarnClassicLockfile(
      `${HEADER}a@1:\r\n  version "1.0.0"\r\n\r\n`.replace(/\n/g, '\r\n'),
    );
    expect(crlf.nodes.get(crlf.resolveDirect('', 'a', '1') as string)).toMatchObject({
      version: '1.0.0',
    });
  });

  it("a sibling workspace's file: and link: paths resolve from ITS directory, as Yarn rewrote them to the root", () => {
    const parsed = parseYarnClassicLockfile(
      `${HEADER}"local-dir@file:local-dir":\n  version "1.0.0"\n\n"linked@link:local-dir":\n  version "1.0.0"\n`,
      [
        {
          name: '@w/lib',
          dir: 'packages/lib',
          manifest: {
            dependencies: { 'local-dir': 'file:../../local-dir', linked: 'link:../../local-dir' },
          },
        },
      ],
    );
    const lib = parsed.nodes.get('workspace:@w/lib');
    const targets = (lib?.edges ?? []).map((e) => parsed.nodes.get(e.target)?.kind).sort();
    expect(targets).toEqual(['file', 'link']);
    // a path the lockfile does not list resolves to nothing rather than to something else
    expect(parsed.resolveDirect('', 'ghost', 'file:./nowhere')).toBeUndefined();
  });

  it("skips Bun's printed workspace blocks so a directory is never read as a git shorthand", () => {
    const parsed = parseYarnClassicLockfile(
      `${HEADER}"@x/lib@packages/lib", "@x/lib@workspace:*":\n  version "workspace:packages/lib"\n\n"ui@libs/ui", "ui@workspace:*":\n  version "workspace:libs/ui"\n`,
      [
        { name: '@x/lib', dir: 'packages/lib', manifest: {} },
        { name: 'ui', dir: 'libs/ui', manifest: {} },
      ],
    );
    for (const name of ['@x/lib', 'ui']) {
      const node = parsed.nodes.get(parsed.resolveDirect('', name, 'workspace:*') as string);
      expect(node).toMatchObject({ name, kind: 'workspace' });
      expect(node).not.toHaveProperty('url');
    }
  });

  describe('workspaces (absent from the lockfile, supplied from the manifests)', () => {
    const ws = (
      name: string,
      dir: string,
      manifest: WorkspacePackage['manifest'],
    ): WorkspacePackage => ({ name, dir, manifest });
    const parsedWs = parseYarnClassicLockfile(
      `${HEADER}dep@1:\n  version "1.0.0"\n\ndev@1:\n  version "1.0.0"\n\nopt@1:\n  version "1.0.0"\n`,
      [
        ws('@w/lib', 'packages/lib', {
          dependencies: { dep: '1', '@w/other': '*' },
          optionalDependencies: { opt: '1', nope: '1' },
          peerDependencies: { dep: '1' },
          devDependencies: { dev: '1' },
        }),
        ws('@w/other', 'packages/other', {}),
      ],
    );
    it('resolves a workspace dependency by name, whatever its range, and walks its own manifest', () => {
      const lib = parsedWs.nodes.get(
        parsedWs.resolveDirect('packages/app', '@w/lib', '*') as string,
      );
      expect(lib).toMatchObject({ name: '@w/lib', kind: 'workspace' });
      expect(lib).not.toHaveProperty('version');
      expect(lib?.edges.map((e) => [e.kind, parsedWs.nodes.get(e.target)?.name])).toEqual([
        ['prod', 'dep'],
        ['prod', '@w/other'],
        ['optional', 'opt'],
        ['peer', 'dep'],
        ['dev', 'dev'],
      ]);
      expect(parsedWs.resolveDirect('', 'dep', '1')).toBeDefined();
      expect(parsedWs.resolveDirect('', 'unknown', '1')).toBeUndefined();
    });
  });
});

describe('parseYarnClassicLockfile missing required edges', () => {
  it('a required dependency with no entry is missing; an optional one is not', () => {
    const parsed = parseYarnClassicLockfile(
      `${HEADER}a@^1:\n  version "1.0.0"\n  dependencies:\n    b "^1"\n    ghost "^1"\n  optionalDependencies:\n    opt-gone "1"\n\nb@^1:\n  version "1.0.0"\n`,
    );
    expect(parsed.nodes.get(parsed.resolveDirect('', 'a', '^1') as string)?.missing).toEqual([
      'ghost',
    ]);
    expect(
      parsed.nodes.get(parsed.resolveDirect('', 'b', '^1') as string)?.missing,
    ).toBeUndefined();
  });

  it('a workspace package lists its own unresolved prod dependencies, not dev, peer or optional ones', () => {
    const ws: WorkspacePackage = {
      name: 'w',
      dir: 'packages/w',
      manifest: {
        dependencies: { ghost: '1' },
        optionalDependencies: { o: '1' },
        peerDependencies: { p: '1' },
        devDependencies: { d: '1' },
      },
    };
    const parsed = parseYarnClassicLockfile(HEADER, [ws]);
    expect(parsed.nodes.get('workspace:w')?.missing).toEqual(['ghost']);
  });
});

describe('parseYarnClassicLockfile missing edges: optional overrides', () => {
  it('a name also in optionalDependencies is optional, in a block and in a workspace manifest', () => {
    const parsed = parseYarnClassicLockfile(
      `${HEADER}a@^1:\n  version "1.0.0"\n  dependencies:\n    fsevents "1"\n  optionalDependencies:\n    fsevents "1"\n`,
      [
        {
          name: 'w',
          dir: 'w',
          manifest: { dependencies: { fsevents: '1' }, optionalDependencies: { fsevents: '1' } },
        },
      ],
    );
    expect(
      parsed.nodes.get(parsed.resolveDirect('', 'a', '^1') as string)?.missing,
    ).toBeUndefined();
    expect(parsed.nodes.get('workspace:w')?.missing).toBeUndefined();
  });
});

describe('parseYarnClassicLockfile missing edges: workspace dependencies', () => {
  it('a registry block depending on a workspace package resolves it and reports nothing missing', () => {
    const parsed = parseYarnClassicLockfile(
      `${HEADER}plugin@^1:\n  version "1.0.0"\n  dependencies:\n    "@x/core" "^2.0.0"\n`,
      [{ name: '@x/core', dir: 'packages/core', manifest: {} }],
    );
    const plugin = parsed.nodes.get(parsed.resolveDirect('', 'plugin', '^1') as string);
    expect(plugin?.missing).toBeUndefined();
    expect(plugin?.edges).toEqual([{ kind: 'prod', target: 'workspace:@x/core' }]);
  });
});
