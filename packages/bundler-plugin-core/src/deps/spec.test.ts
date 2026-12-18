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
  shareableUrl,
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

// The conformance vectors of the URL-redaction rule in bugsee/specs `sdk/build-info/dependencies.md` (commit 2468d02),
// verbatim: one shared table, so a differential check against the CLI (`sanitize_dep_url`) is a diff of two tables.
const REDACTION_VECTORS: ReadonlyArray<readonly [string, string | undefined]> = [
  ['https://tok@github.com/org/repo.git', 'https://github.com/org/repo.git'],
  ['https://user:pw@host:8443/p/r.git?x=1#f', 'https://host:8443/p/r.git'],
  ['https://host/p?x=1', 'https://host/p'],
  ['ssh://git@host/org/repo.git', 'ssh://host/org/repo.git'],
  ['https://host/org/pkg@1.0.git', undefined],
  ['https://u:p/ss@host/x', undefined],
  ['https://user:pa#ss@github.com/org/repo.git', undefined],
  ['https://user:pa/ss#x@github.com/org/repo.git', undefined],
  ['https://host/p?email=a@b', undefined],
  ['ssh://user:pa#ss@host', undefined],
  ['https://host#a@b', undefined],
  ['https://tok?x@host', undefined],
  ['https://u:p@host\\x@1.0', undefined],
  ['https://registry.npmjs.org/@babel/core/-/core-7.0.0.tgz', undefined],
  ['https://user%40corp:pw@host/x', 'https://host/x'],
  ['https://proxy/https%3A%2F%2Fu%3Ap%40h%2Fx.tgz', undefined],
  ['git@github.com:org/repo.git', 'ssh://github.com/org/repo.git'],
  ['tok#3n@host.com:org/repo', 'ssh://host.com/org/repo'],
  ['git@host.com:org/repo?token=x', 'ssh://host.com/org/repo'],
  ['example.com:/abs/repo.git', 'ssh://example.com/abs/repo.git'],
  ['u.x:pw@h/x', 'h/x'],
  ['lib@https://github.com/org/repo.git#commit=abc', 'https://github.com/org/repo.git'],
  ['git@host://x', 'host://x'],
  ['git@[::1]:org/repo', '[::1]:org/repo'],
  ['u@:path', undefined],
  ['@h.com:org/repo', 'h.com:org/repo'],
  ['file:///Users/me/repo', 'file:///Users/me/repo'],
  ['git+file:///Users/me/repo.git', 'git+file:///Users/me/repo.git'],
  ['file://u:p@host/x', 'file://host/x'],
  ['patch:https%3A%2F%2Fuser%3Apass%40host%2Fx.tgz#./p.patch', undefined],
  ['file:https%3A%2F%2Fu%3Ap%40host%2Fx.tgz', undefined],
  ['github:u:p%40host/x', undefined],
  ['https%3A%2F%2Fuser%3Apass%40host%2Fx.tgz', undefined],
  ['https://proxy/https%253A%252F%252Fu%253Ap%2540h', undefined],
  ['github:SECRET?@host:8080', undefined],
  ['gist:abc#x@y', undefined],
  ['tok3n@host/org/repo', 'host/org/repo'],
  ['user:pass@host/x', 'host/x'],
  ['u:p@github.com/org/repo', 'github.com/org/repo'],
  ['c:p@host/x', 'host/x'],
  ['~tok@host/x', 'host/x'],
  ['u:p@host\\x', 'host\\x'],
  ['u:p@host/x?next=http://y', 'host/x'],
  ['tok3n@host:8080/x', 'host:8080/x'],
  ['host/org/pkg@1.0', undefined],
  ['tok#3n@host/org/repo', undefined],
  ['//u:p@host/x', undefined],
  ['/\\u:p@host/x', undefined],
  ['u:p@', undefined],
  [' https://u:p@host/x ', 'https://host/x'],
  ['https://u:p@host/x\n@y', undefined],
  ['github:user:token@host/x', 'host/x'],
  ['github:tok@org/repo', 'org/repo'],
  ['exec:u:p@host/x', 'host/x'],
  ['file:https://u:p@host/x.tgz', undefined],
  ['patch:pkg@https://user:pass@host/x.tgz#./p.patch::version=1', undefined],
  ['patch:pkg@https%3A%2F%2Fuser%3Apass%40host%2Fx.tgz#./p.patch', undefined],
  ['/work/deps/pkg', '/work/deps/pkg'],
  ['./pkg?x=1#y', './pkg'],
  ['~/pkg#f', '~/pkg'],
  ['C:/work/pkg', 'C:/work/pkg'],
  ['github:acme/lib', 'github:acme/lib'],
  ['file:../pkg', 'file:../pkg'],
  ['npm:left-pad@1.0.0', 'npm:left-pad@1.0.0'],
  ['npm:@scope/pkg@1.0.0', 'npm:@scope/pkg@1.0.0'],
  ['jsr:@std/path@1.0.0', 'jsr:@std/path@1.0.0'],
  [
    'patch:lodash@npm%3A4.17.21#./.yarn/patches/l.patch::version=4.17.21',
    'patch:lodash@npm%3A4.17.21',
  ],
  ['localhost:8080?t=1', 'localhost:8080'],
];

describe('shareableUrl: the privacy rule (a local path or file: url is never emitted)', () => {
  it.each([
    ['https://tok@github.com/org/repo.git', 'https://github.com/org/repo.git'],
    ['github:acme/lib#v1', 'github:acme/lib'],
    ['git@github.com:org/repo.git', 'ssh://github.com/org/repo.git'],
    ['host/org/repo', 'host/org/repo'],
  ])('keeps the redacted %s', (raw, want) => {
    expect(shareableUrl(raw)).toBe(want);
  });

  it.each([
    'git+file:///Users/alice/src/fork.git',
    'file:///home/alice/x',
    'FILE:../pkg',
    'x+file://u:p@host/x',
    'file:../pkg',
    '/Users/alice/pkg',
    './pkg',
    '../pkg',
    '.\\pkg',
    '..\\pkg',
    '~/pkg',
    '~',
    'C:/Users/alice/pkg',
    'C:\\Users\\alice',
  ])('drops %s', (raw) => {
    expect(shareableUrl(raw)).toBeUndefined();
  });

  it('drops what redactUrl omits', () => {
    expect(shareableUrl('https://host/org/pkg@1.0.git')).toBeUndefined();
  });
});

describe('redactUrl: the spec conformance vectors', () => {
  it.each(REDACTION_VECTORS)('%s', (input, output) => {
    expect(redactUrl(input)).toBe(output);
  });

  it('a backslash path or a drive (a single letter, then / or \\) is a local path, never scp-style', () => {
    expect(redactUrl('C:\\work\\pkg')).toBe('C:\\work\\pkg');
    expect(redactUrl('C:/work/pkg?x#y')).toBe('C:/work/pkg');
    expect(redactUrl('C:')).toBe('C:');
    expect(redactUrl('host\\share:org/repo')).toBe('host\\share:org/repo');
    expect(redactUrl('xy:org/repo')).toBe('xy:org/repo'); // no user, no dot in the host: a specifier
    expect(redactUrl('x.y:org/repo')).toBe('ssh://x.y/org/repo');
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
    expect(redactUrl('x:org/repo')).toBe('x:org/repo');
  });

  it('a port is digits then / or the end (not a backslash): host.com:8080\\x is scp-style', () => {
    expect(redactUrl('host.com:8080\\x')).toBe('ssh://host.com/8080\\x');
    expect(redactUrl('git@host:22\\org')).toBe('ssh://host/22\\org');
    expect(redactUrl('host.com:8080/x')).toBe('host.com:8080/x');
  });

  it('control characters anywhere but the ends omit the url; ASCII whitespace at the ends is trimmed', () => {
    for (const c of ['\u0000', '\u000b', '\u001f', '\u007f', '\n']) {
      expect(redactUrl(`https://host${c}/x`), JSON.stringify(c)).toBeUndefined();
    }
    expect(redactUrl('\t\n https://u:p@host/x \r\f')).toBe('https://host/x');
    expect(redactUrl('https://host/x\u0080')).toBe('https://host/x\u0080'); // C1 is an ordinary character
  });

  it('an encoded @ in a specifier body is a credential: the closed list needs no %40, else it is an authority form', () => {
    expect(redactUrl('npm:a%40b@host/x')).toBe('host/x');
    expect(redactUrl('npm:left-pad%401')).toBeUndefined();
    expect(redactUrl('git+file:///Users/me/repo.git')).toBe('git+file:///Users/me/repo.git');
    expect(redactUrl('https://host/x%2540y')).toBeUndefined();
  });

  it('what precedes `://` must be a whole scheme: anything else is an authority form or ambiguous', () => {
    expect(redactUrl('a@b://x/y')).toBe('b://x/y'); // not a scheme: an authority form, the userinfo goes
    expect(redactUrl('a/b://x')).toBe('a/b://x');
    expect(redactUrl('a:b@c/d@e://x')).toBeUndefined();
    expect(redactUrl('://x')).toBe('://x');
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
    expect(san('user:pw@github.com:org/repo.git')).toBe('github.com:org/repo.git'); // authority form, not scp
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
    expect(san('git@[::1]:org/repo')).toBe('[::1]:org/repo');
    expect(san('[::1]/x')).toBe('[::1]/x');
  });

  it('malformed input never leaks: the secret is dropped, or the url is omitted', () => {
    expect(san('tok3n@host/org/repo')).toBe('host/org/repo');
    expect(san('1ht!tp://tok3n@host/x')).toBeUndefined();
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
    expect(san('//u:SECRET@host/x')).toBeUndefined(); // the first slash is the first char: ambiguous (spec vector)
    expect(san('//host/x')).toBeUndefined(); // a protocol-relative text has an empty authority before its first slash
    expect(san('//host')).toBeUndefined();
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
    // Yarn 1 appends a `#<sha1>` checksum to the resolved URL: the commit is the PATH pin, not the checksum
    const checksum = 'b'.repeat(40);
    expect(gitCommit(`https://codeload.github.com/o/r/tar.gz/${sha}#${checksum}`)).toBe(sha);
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
    // GitLab nests repositories in subgroups: any number of path segments
    'https://gitlab.com/g/sub/r#v1',
    'https://gitlab.com/g/sub/deeper/r/',
    // a project may be named like a legacy route
    'https://gitlab.com/g/sub/archive#v1',
    'https://gitlab.com/g/sub/repository#v1',
    'https://gitlab.com/g/sub/raw/',
    'https://www.gitlab.com/g/sub/r?x=1',
    // a codeload tarball of one commit is that commit of a git repository
    'https://codeload.github.com/o/r/tar.gz/4dcfff4ed9e36ad761a1a24d3899c832382d7254',
    'https://codeload.github.com/o/r/tar.gz/4DCFFF4ED9E36AD761A1A24D3899C832382D7254#x',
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
    'https://gitlab.com/g/sub/r/-/archive/main/r-main.tar.gz',
    'https://gitlab.com/g/sub/r/-/raw/main/x',
    'https://gitlab.com/g/r/blob/main/x.js',
    'https://gitlab.com/g/r/raw/main/x.js',
    'https://gitlab.com/g/r/tree/main',
    'https://gitlab.com/g/r/archive/main',
    'https://gitlab.com/g/r/repository/main/archive',
    'https://gitlab.com/g/r/builds/artifacts/main/download',
    'https://gitlab.com/g/r/uploads/abc/file',
    'https://gitlab.com/api/v4/projects/123/repository/archive?sha=abc',
    'https://gitlab.com/api/v4/projects/123/packages/generic/p/1.0.0/p',
    'https://gitlab.com/g/sub/r/repository/archive?ref=main',
    'https://gitlab.com/g/sub/r/repository/archive.tar.bz2',
    'https://gitlab.com/g/sub/r/repository/archive.tar.gz?ref=main',
    'https://gitlab.com/g/sub/r/download.zip',
    'https://gitlab.com/g',
    'https://codeload.github.com/o/r/tar.gz/main',
    'https://codeload.github.com/o/r/zip/4dcfff4ed9e36ad761a1a24d3899c832382d7254',
    'https://codeload.github.com/o/r/tar.gz/4dcfff4ed9e36ad761a1a24d3899c832382d7254/x',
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
  it('a codeload tarball written as the spec is a git source, not a file', () => {
    const url = 'https://codeload.github.com/o/r/tar.gz/4dcfff4ed9e36ad761a1a24d3899c832382d7254';
    expect(classifySource(url)).toEqual({ kind: 'git', url });
    expect(classifyResolved(url)).toEqual({ kind: 'git', url });
  });
  it('a GitLab subgroup repository page is a git source', () => {
    expect(classifySource('https://gitlab.com/g/sub/r#v1')).toEqual({
      kind: 'git',
      url: 'https://gitlab.com/g/sub/r#v1',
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

describe('classifyResolved with registry evidence', () => {
  const gh = 'https://npm.pkg.github.com/download/@acme/ui/1.2.0/0123abcd';
  const ok = { integrity: 'sha512-x', version: '1.2.0' };
  it('a non-/-/ or query-string URL with integrity and a semver version is a registry download', () => {
    expect(classifyResolved(gh, ok)).toBeUndefined();
    expect(classifyResolved('https://reg.example.com/x/-/x-1.0.0.tgz?token=1', ok)).toBeUndefined();
    expect(
      classifyResolved(gh, { integrity: 'sha1-x', version: '1.2.0-beta.1+b2' }),
    ).toBeUndefined();
  });
  it('stays a file source without integrity, without a semver version, or when declared as a URL', () => {
    const file = { kind: 'file', url: gh };
    expect(classifyResolved(gh)).toEqual(file);
    expect(classifyResolved(gh, { version: '1.2.0' })).toEqual(file);
    expect(classifyResolved(gh, { integrity: '', version: '1.2.0' })).toEqual(file);
    expect(classifyResolved(gh, { integrity: 5, version: '1.2.0' })).toEqual(file);
    expect(classifyResolved(gh, { integrity: 'sha512-x' })).toEqual(file);
    expect(classifyResolved(gh, { integrity: 'sha512-x', version: 'local-dir' })).toEqual(file);
    expect(classifyResolved(gh, { integrity: 'sha512-x', version: '1.2' })).toEqual(file);
    expect(classifyResolved(gh, { integrity: 'sha512-x', version: '1.2.0 x' })).toEqual(file);
    expect(classifyResolved(gh, { integrity: 'sha512-x', version: 'v1.2.0' })).toEqual(file);
    expect(classifyResolved(gh, { ...ok, declaredAsUrl: true })).toEqual(file);
  });
  it('a git commit tarball, a file: URL and a git URL are never registry downloads', () => {
    const sha = 'a'.repeat(40);
    const codeload = `https://codeload.github.com/o/r/tar.gz/${sha}`;
    expect(classifyResolved(codeload, ok)?.kind).toBe('git');
    // Yarn 1's trailing `#<sha1>` checksum is not a git commit
    expect(classifyResolved(`${gh}#${sha}`, ok)).toBeUndefined();
    // an explicit commit pin in the fragment is still a pin
    expect(classifyResolved(`${gh}#commit=abcdef1234567`, ok)?.kind).toBe('file');
    expect(classifyResolved(`${gh}#abcdef1234567`, ok)?.kind).toBe('file');
    expect(classifyResolved('file:vendor/x.tgz', ok)?.kind).toBe('file');
    expect(classifyResolved('git+ssh://git@github.com/a/b.git#abc', ok)?.kind).toBe('git');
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
