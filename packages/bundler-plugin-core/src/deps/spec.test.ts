import { describe, expect, it } from 'vitest';
import {
  classifyResolved,
  classifySource,
  expandBraces,
  gitCommit,
  isFileSpec,
  isGitSpec,
  isRemoteTarball,
  parseNpmAlias,
  posixDir,
  redactUrl,
} from './spec';

describe('expandBraces', () => {
  it('expands brace alternatives, nested ones included, and leaves other patterns alone', () => {
    expect(expandBraces('packages/{app,lib}')).toEqual(['packages/app', 'packages/lib']);
    expect(expandBraces('{a,b/{c,d}}/x')).toEqual(['a/x', 'b/c/x', 'b/d/x']);
    expect(expandBraces('packages/*')).toEqual(['packages/*']);
    expect(expandBraces('broken/{a,b')).toEqual(['broken/{a,b']);
    expect(expandBraces('one/{only}')).toEqual(['one/only']);
  });
});

// The conformance vectors of the URL-redaction rule in bugsee/specs `sdk/build-info/dependencies.md` (#94, commit
// e60dd17), verbatim: one shared table, so a differential check against the CLI (`sanitize_dep_url`) is a diff of
// two tables.
const REDACTION_VECTORS: ReadonlyArray<readonly [string, string | undefined]> = [
  ['https://tok@github.com/org/repo.git', 'https://github.com/org/repo.git'],
  ['https://user:pw@host:8443/p/r.git?x=1#f', 'https://host:8443/p/r.git'],
  ['https://host/p?x=1', 'https://host/p'],
  ['https://host/org/pkg@1.0.git', undefined],
  ['https://u:p/ss@host/x', undefined],
  ['https://user:pa#ss@github.com/org/repo.git', undefined],
  ['https://user:pa/ss#x@github.com/org/repo.git', undefined],
  ['https://host/p?email=a@b', undefined],
  ['ssh://git@host/org/repo.git', 'ssh://host/org/repo.git'],
  ['git@github.com:org/repo.git', 'ssh://github.com/org/repo.git'],
  ['host:/abs/repo.git', 'ssh://host/abs/repo.git'],
  ['tok3n@host/org/repo', 'host/org/repo'],
  ['host/org/pkg@1.0', undefined],
  ['tok#3n@host/org/repo', undefined],
  ['/work/deps/pkg', '/work/deps/pkg'],
  ['./pkg?x=1#y', './pkg'],
  ['~/pkg#f', '~/pkg'],
  ['C:/work/pkg', 'C:/work/pkg'],
];

describe('redactUrl: the spec conformance vectors', () => {
  it.each(REDACTION_VECTORS)('%s', (input, output) => {
    expect(redactUrl(input)).toBe(output);
  });

  it('a backslash path or a drive (a single letter, then / or \\ or the end) is a local path, never scp-style', () => {
    expect(redactUrl('C:\\work\\pkg')).toBe('C:\\work\\pkg');
    expect(redactUrl('C:/work/pkg?x#y')).toBe('C:/work/pkg');
    expect(redactUrl('C:')).toBe('C:');
    expect(redactUrl('host\\share:org/repo')).toBe('host\\share:org/repo');
    expect(redactUrl('xy:org/repo')).toBe('ssh://xy/org/repo');
  });

  it('a one-letter user or host before a colon is NOT a drive: its credentials are still removed', () => {
    for (const raw of [
      'user:pass@host/x',
      'u:p@github.com/org/repo',
      'u:pass@host:org/repo',
      'x:pass@host/x',
    ]) {
      const out = redactUrl(raw) ?? '';
      expect(out, raw).not.toContain('pass');
      expect(out, raw).not.toContain('p@');
      expect(out, raw).not.toContain('@');
    }
    expect(redactUrl('user:pass@host/x')).toBe('host/x');
    expect(redactUrl('u:p@github.com/org/repo')).toBe('github.com/org/repo');
    expect(redactUrl('x:org/repo')).toBe('ssh://x/org/repo');
  });

  it('what precedes `://` must be a harmless scheme: anything else is omitted', () => {
    expect(redactUrl('a@b://x/y')).toBeUndefined();
    expect(redactUrl('a/b://x')).toBeUndefined();
    expect(redactUrl('://x')).toBeUndefined();
  });
});

// The cases of `sanitize_dep_url` in bugsee-cli (src/cli/ios_deps.rs): the same inputs give the same outputs.
describe('redactUrl (the CLI rule: userinfo to the LAST @, no query, no fragment, scp -> ssh)', () => {
  const san = redactUrl;

  it('strips userinfo, query and fragment', () => {
    const want = 'https://github.com/org/repo.git';
    expect(san('https://user:tok3n@github.com/org/repo.git')).toBe(want);
    expect(san('https://tok3n@github.com/org/repo.git')).toBe(want);
    expect(san('https://github.com/org/repo.git?token=abc')).toBe(want);
    expect(san('https://github.com/org/repo.git#frag')).toBe(want);
    expect(san('https://u:p@github.com/org/repo.git?a=b#c')).toBe(want);
    expect(san('  https://github.com/org/repo.git \n')).toBe(want);
  });

  it('keeps clean URLs and a port', () => {
    expect(san('https://github.com/Alamofire/Alamofire.git')).toBe(
      'https://github.com/Alamofire/Alamofire.git',
    );
    expect(san('https://u:p@git.corp.example:8443/a/b')).toBe('https://git.corp.example:8443/a/b');
    expect(san('https://github.com')).toBe('https://github.com');
  });

  it('normalises ssh and scp-style to ssh:// without a user', () => {
    const want = 'ssh://github.com/org/repo.git';
    expect(san('ssh://git@github.com/org/repo.git')).toBe(want);
    expect(san('git@github.com:org/repo.git')).toBe(want);
    expect(san('github.com:org/repo.git')).toBe(want);
    expect(san('user:pw@github.com:org/repo.git')).toBe(want);
    expect(san('git@host.example:/abs/repo.git')).toBe('ssh://host.example/abs/repo.git');
    expect(san('ssh://git@host:2222/org/repo')).toBe('ssh://host:2222/org/repo');
    expect(san('git+ssh://git@github.com/o/r.git#abc')).toBe('git+ssh://github.com/o/r.git');
  });

  it('local paths', () => {
    expect(san('/Users/me/pkg')).toBe('/Users/me/pkg');
    expect(san('./pkg?x=1#y')).toBe('./pkg');
    expect(san('file:///Users/me/pkg')).toBe('file:///Users/me/pkg');
    expect(san('C:\\repo\\pkg')).toBe('C:\\repo\\pkg');
    expect(san('C:/repo')).toBe('C:/repo');
    expect(san('C:')).toBe('C:');
  });

  it('IPv6 hosts', () => {
    expect(san('https://[::1]/x')).toBe('https://[::1]/x');
    expect(san('https://u:p@[::1]:8080/x')).toBe('https://[::1]:8080/x');
    expect(san('git@[::1]:org/repo')).toBe('ssh://[::1]/org/repo');
    expect(san('[::1]/x')).toBe('[::1]/x');
  });

  it('malformed input never leaks: the secret is dropped, or the url is omitted', () => {
    expect(san('tok3n@host/org/repo')).toBe('host/org/repo');
    expect(san('1ht!tp://tok3n@host/x')).toBe('1ht!tp://host/x');
    expect(san('')).toBeUndefined();
    expect(san('   ')).toBeUndefined();
    expect(san('?token=abc')).toBeUndefined();
    expect(san('#frag')).toBeUndefined();
    expect(san('https://?x')).toBeUndefined();
    expect(san('https://tok3n@')).toBeUndefined();
    for (const raw of [
      'https://user:SECRET@h/x?k=SECRET#SECRET',
      'SECRET@host:o/r',
      '1ht!tp://SECRET@h/x',
      'https://u:SE/CRET@h/x',
      'https://us/ER@h/x',
      'https://user/name:SECRET@h/x',
      'user:SE/CRET@host:o/r',
      'ssh://git:SE/CRET@h/o/r',
      '\u{fc}:SECRET@h\u{f6}st/x',
    ]) {
      const out = san(raw) ?? ''; // omitted is as safe as redacted
      for (const frag of ['SECRET', 'CRET', 'ER@', 'user:', 'SE/', 'SE?', 'SE#', '12?']) {
        expect(out, `${raw} -> ${out} leaks ${frag}`).not.toContain(frag);
      }
    }
    // an @ after a ? or #: ambiguous, so the url is omitted
    for (const raw of [
      'https://host/x?email=a@b.com&token=SECRET',
      'https://host/x#a@b&token=SECRET',
      'ftp://h/x?SEC@RET',
      'https://SE?CRET@h/x',
      'https://user:12?SECRET@h/x',
      'https://user:SE#CRET@h/x',
      'https://user:pa#ss@github.com/org/repo.git',
      'git+https://user:pa?ss@github.com/org/repo.git',
    ]) {
      expect(san(raw), raw).toBeUndefined();
    }
    // a `/` before the `@` (an unencoded `/` in a password, or a path `@`): omitted, no host is ever guessed
    for (const raw of [
      'https://user:SE/CRET@h/x',
      'https://us/ER@h/x',
      'https://user/name:SECRET@h/x',
      'ssh://git:SE/CRET@h/o/r',
      'https://host/org/pkg@1.0.git',
      'https://registry.example/@scope/pkg',
      'git+https://host/org/pkg@1.0.git#abc',
    ]) {
      expect(san(raw), raw).toBeUndefined();
    }
    // ...while an `@` before the first `/` is userinfo, however many there are
    expect(san('https://a@b@host/org/pkg')).toBe('https://host/org/pkg');
    expect(san('https://host:8443/org/pkg')).toBe('https://host:8443/org/pkg');
    // file:// URLs and protocol-relative `//…` follow the same authority rule (userinfo is credentials there too)
    expect(san('file://u:SECRET@host/x')).toBe('file://host/x');
    expect(san('//u:SECRET@host/x')).toBe('//host/x');
    expect(san('//host/x')).toBe('//host/x');
    expect(san('//host')).toBe('//host');
    expect(san('//u:SE/CRET@host/x')).toBeUndefined();
    expect(san('file:///home/me/@org/pkg')).toBeUndefined(); // an `@` after the first `/`: omitted, not guessed
    expect(san('file://host/@org/pkg')).toBeUndefined();
    expect(san('file:///home/me/pkg')).toBe('file:///home/me/pkg');
    expect(san('file://')).toBe('file://');
    // a local path has no authority: an `@` in a directory name is a directory name
    expect(san('/home/me/@org/pkg')).toBe('/home/me/@org/pkg');
    expect(san('../@org/pkg?x=1')).toBe('../@org/pkg');
    expect(san('user:SE/CRET@host:o/r')).toBeUndefined(); // an unencoded / in the credentials: ambiguous
    // a password that itself contains an @: everything up to the LAST one is userinfo
    expect(san('https://user:p@ss@host/r.git')).toBe('https://host/r.git');
  });

  it("npm's hosting shorthands keep their spelling, minus the fragment", () => {
    expect(san('github:o/r#abc1234')).toBe('github:o/r');
    expect(san('owner/repo#ref')).toBe('owner/repo');
  });
});

describe('gitCommit', () => {
  it("reads the pinned commit from a fragment, Berry's #commit= included", () => {
    expect(gitCommit('git+https://h/x.git#4dcfff4ed9e36ad761a1a24d3899c832382d7254')).toBe(
      '4dcfff4ed9e36ad761a1a24d3899c832382d7254',
    );
    expect(gitCommit('https://h/x.git#commit=abc1234')).toBe('abc1234');
    // Berry puts its own selectors before the commit
    expect(gitCommit('git://h/mono#workspace=pkg&commit=d14a9b8c0ffee')).toBe('d14a9b8c0ffee');
    expect(gitCommit('git://h/mono#head=main&workspace=pkg&commit=d14a9b8')).toBe('d14a9b8');
    expect(gitCommit('git://h/mono#workspace=pkg&commit=main')).toBeUndefined();
    expect(gitCommit('github:o/r#1.0.2')).toBeUndefined();
    expect(gitCommit('https://h/x.git')).toBeUndefined();
  });

  it("reads it from the hosts' tarball spellings", () => {
    const sha = '4dcfff4ed9e36ad761a1a24d3899c832382d7254';
    expect(gitCommit(`https://codeload.github.com/o/r/tar.gz/${sha}`)).toBe(sha);
    expect(
      gitCommit(`https://gitlab.com/api/v4/projects/o%2Fr/repository/archive.tar.gz?sha=${sha}`),
    ).toBe(sha);
    expect(
      gitCommit(
        `https://gitlab.com/api/v4/projects/o%2Fr/repository/archive.tar.gz?a=1&ref=${sha}&b=2`,
      ),
    ).toBe(sha);
    expect(gitCommit(`https://bitbucket.org/o/r/get/${sha}.tar.gz`)).toBe(sha);
    expect(gitCommit(`https://git.sr.ht/~u/hut/archive/${sha}.tar.gz`)).toBe(sha);
    expect(gitCommit(`https://x/a.tar.gz?id=${sha}`)).toBeUndefined();
    expect(gitCommit('git://h/r#nocommit=abc1234')).toBeUndefined();
    expect(gitCommit('git://h/r#commit=abc123')).toBeUndefined(); // 6 hex is too short to be a pin
    expect(gitCommit(`https://h/x.tar.gz?sha=${sha}x`)).toBeUndefined();
    // a branch name or a short hash in these positions is not a pinned commit
    expect(gitCommit('https://gitlab.com/x/archive.tar.gz?sha=main')).toBeUndefined();
    expect(gitCommit('https://codeload.github.com/o/r/tar.gz/main')).toBeUndefined();
  });
});

describe('isGitSpec', () => {
  it.each([
    'git+https://x/y.git',
    'git://x/y',
    'git@github.com:a/b.git',
    'ssh://git@h/x',
    'github:a/b',
    'gitlab:a/b',
    'bitbucket:a/b',
    'gist:abc',
    'https://github.com/a/b.git',
    'https://github.com/a/b.git#v1',
    'a/b',
    'a/b#semver:^1',
    'user/repo.js',
    'https://github.com/a/b',
    'https://github.com/a/b#1.0.2',
    'https://gitlab.com/a/b/#main',
    'https://www.github.com/a/b?x=1',
    'https://bitbucket.org/a/b#v1',
  ])('%s is git', (spec) => expect(isGitSpec(spec)).toBe(true));
  it.each([
    '^1.0.0',
    '1.2.3',
    '@scope/name',
    'npm:foo@1',
    'file:../x',
    'https://x.com/y.tgz',
    'https://github.com/a/b/archive/v1.tar.gz',
    'https://github.com/a',
    'workspace:*',
    '',
  ])('%s is not git', (spec) => expect(isGitSpec(spec)).toBe(false));
});

describe('file and tarball specs', () => {
  it('recognises file: and relative / absolute paths', () => {
    for (const s of ['file:../a', './a', '../a', '/abs/a']) {
      expect(isFileSpec(s)).toBe(true);
    }
    expect(isFileSpec('a/b')).toBe(false);
  });
  it('recognises a remote tarball, but not a git URL', () => {
    expect(isRemoteTarball('https://x.com/a.tgz')).toBe(true);
    expect(isRemoteTarball('https://github.com/a/b.git')).toBe(false);
    expect(isRemoteTarball('^1')).toBe(false);
  });
});

describe('classifySource', () => {
  it('git keeps the URL as written (it is redacted where it is sent)', () => {
    expect(classifySource('git+https://u:p@h/x.git#c')).toEqual({
      kind: 'git',
      url: 'git+https://u:p@h/x.git#c',
    });
  });
  it('a file path has no URL, a remote tarball keeps one', () => {
    expect(classifySource('file:../a')).toEqual({ kind: 'file', url: undefined });
    expect(classifySource('https://u:p@x.com/a.tgz')).toEqual({
      kind: 'file',
      url: 'https://u:p@x.com/a.tgz',
    });
  });
  it('a registry range is not a source', () => {
    expect(classifySource('^1.2.3')).toBeUndefined();
  });
});

describe('classifyResolved', () => {
  it('a registry tarball (`/-/`, with or without a hash) says nothing', () => {
    expect(classifyResolved('https://registry.npmjs.org/ms/-/ms-2.1.2.tgz')).toBeUndefined();
    expect(
      classifyResolved('https://registry.yarnpkg.com/ms/-/ms-2.1.2.tgz#abc123'),
    ).toBeUndefined();
    expect(classifyResolved('https://registry.npmjs.org/@a/b/-/b-1.0.0.tgz')).toBeUndefined();
  });
  it('git, file and an arbitrary tarball are sources', () => {
    expect(classifyResolved('git+ssh://git@github.com/a/b.git#abc')?.kind).toBe('git');
    expect(classifyResolved('file:vendor/x.tgz')?.kind).toBe('file');
    expect(classifyResolved('https://cdn.example.com/x-1.0.0.tgz')).toEqual({
      kind: 'file',
      url: 'https://cdn.example.com/x-1.0.0.tgz',
    });
  });
});

describe('parseNpmAlias', () => {
  it('splits npm:name@version, scoped or not', () => {
    expect(parseNpmAlias('npm:ms@2.1.3')).toEqual({ name: 'ms', version: '2.1.3' });
    expect(parseNpmAlias('npm:@a/b@^1.0.0')).toEqual({ name: '@a/b', version: '^1.0.0' });
  });
  it('a bare npm:name has no version', () => {
    expect(parseNpmAlias('npm:ms')).toEqual({ name: 'ms', version: '' });
    expect(parseNpmAlias('npm:@a/b')).toEqual({ name: '@a/b', version: '' });
  });
  it('anything else is not an alias', () => {
    expect(parseNpmAlias('^1.0.0')).toBeUndefined();
  });
});

describe('posixDir', () => {
  it.each([
    ['', ''],
    ['.', ''],
    ['./a/b/', 'a/b'],
    ['a\\b', 'a/b'],
    ['a/./b', 'a/b'],
    ['a/../b', 'b'],
    ['../a', '../a'],
    ['/../a', '../a'],
    ['a//b', 'a/b'],
    ['../..', '../..'],
  ])('%j -> %j', (input, out) => expect(posixDir(input)).toBe(out));
});
