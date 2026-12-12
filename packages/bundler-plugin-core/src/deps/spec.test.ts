import { describe, expect, it } from 'vitest';
import {
  classifyResolved,
  classifySource,
  expandBraces,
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

describe('redactUrl', () => {
  it('removes credentials, keeps the rest', () => {
    expect(redactUrl('git+https://x-access-token:s3cret@github.com/a/b.git#abc')).toBe(
      'git+https://github.com/a/b.git#abc',
    );
    expect(redactUrl('git+https://ghp_token@github.com/a/b.git')).toBe(
      'git+https://github.com/a/b.git',
    );
  });
  it('keeps the ssh account `git@`: it is part of the address, not a credential', () => {
    expect(redactUrl('git+ssh://git@github.com/a/b.git')).toBe('git+ssh://git@github.com/a/b.git');
    expect(redactUrl('ssh://deploy:pw@host/a/b.git')).toBe('ssh://host/a/b.git');
  });
  it('keeps `git@` for ssh only, and drops a query string that may carry a token', () => {
    expect(redactUrl('https://git@host/a/b.git')).toBe('https://host/a/b.git');
    expect(redactUrl('git+https://host/a/b.git?access_token=s3cret#abc')).toBe(
      'git+https://host/a/b.git#abc',
    );
  });
  it('leaves a URL without credentials, and a non-URL, alone', () => {
    expect(redactUrl('https://github.com/a/b.git')).toBe('https://github.com/a/b.git');
    expect(redactUrl('github:a/b#c@d')).toBe('github:a/b#c@d');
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
  ])('%s is git', (spec) => expect(isGitSpec(spec)).toBe(true));
  it.each([
    '^1.0.0',
    '1.2.3',
    '@scope/name',
    'npm:foo@1',
    'file:../x',
    'https://x.com/y.tgz',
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
  it('git keeps a redacted URL', () => {
    expect(classifySource('git+https://u:p@h/x.git#c')).toEqual({
      kind: 'git',
      url: 'git+https://h/x.git#c',
    });
  });
  it('a file path has no URL, a remote tarball keeps one', () => {
    expect(classifySource('file:../a')).toEqual({ kind: 'file', url: undefined });
    expect(classifySource('https://u:p@x.com/a.tgz')).toEqual({
      kind: 'file',
      url: 'https://x.com/a.tgz',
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
