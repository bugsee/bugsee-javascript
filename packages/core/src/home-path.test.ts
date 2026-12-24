import { describe, expect, it } from 'vitest';
import { redactHomePath } from './home-path';

describe('redactHomePath', () => {
  it.each([
    ['/home/alice/work/x.js', '~/work/x.js'],
    ['/Users/alice/work/x.js', '~/work/x.js'],
    ['/home/alice', '~'],
    ['/root/x.js', '~/x.js'],
    ['/root', '~'],
    ['C:\\Users\\alice\\work\\x.js', '~\\work\\x.js'],
    ['c:/Users/alice/x.js', '~/x.js'],
    ['/C:/Users/alice/x.mjs', '~/x.mjs'],
    ['/C:/Users/alice%20b/x.mjs', '~/x.mjs'],
    ['/mnt/c/Users/alice/p/a.js', '~/p/a.js'],
    ['/var/home/alice/a.js', '~/a.js'],
    ['/usr/home/alice/a.js', '~/a.js'],
    ['/export/home/alice/a.js', '~/a.js'],
    ['/var/root/a.js', '~/a.js'],
    ['/media/alice/USB/t.js', '~/USB/t.js'],
    ['/run/media/alice/USB/t.js', '~/USB/t.js'],
    ['/var/root', '~'],
    ['c:\\users\\alice\\x.js', '~\\x.js'],
    ['/c:/USERS/alice/x.mjs', '~/x.mjs'],
    ['/mnt/c/users/alice/p/a.js', '~/p/a.js'],
    ['c:\\documents and settings\\alice\\x.js', '~\\x.js'],
    ['C:\\\\Users\\\\alice\\x.js', '~\\x.js'],
    ['C:\\Documents and Settings\\alice\\x.js', '~\\x.js'],
  ])('%s -> %s', (input, expected) => {
    expect(redactHomePath(input)).toBe(expected);
  });

  it.each([
    '/usr/lib/node/x.js',
    '/opt/app/x.js',
    '/homework/x.js',
    '/Users',
    '/rootless/x.js',
    'C:\\Program Files\\x.js',
    './src/a.js',
    'node_modules/dep/i.js',
    'node:internal/timers',
    'https://example.com/home/alice/a.js',
    '',
  ])('leaves %s unchanged', (input) => {
    expect(redactHomePath(input)).toBe(input);
  });

  it('only redacts at the start of the path', () => {
    expect(redactHomePath('/srv/home/alice/x.js')).toBe('/srv/home/alice/x.js');
  });

  describe('with an explicit home directory', () => {
    it('redacts a custom home, on a segment boundary', () => {
      expect(redactHomePath('/srv/svc/app/x.js', '/srv/svc')).toBe('~/app/x.js');
      expect(redactHomePath('/srv/svc', '/srv/svc')).toBe('~');
      expect(redactHomePath('/srv/svc2/x.js', '/srv/svc')).toBe('/srv/svc2/x.js');
    });
    it('tolerates a trailing separator on the home', () => {
      expect(redactHomePath('/srv/svc/x.js', '/srv/svc/')).toBe('~/x.js');
    });
    it('compares a drive-letter home case-insensitively and across separators', () => {
      expect(redactHomePath('/c:/svc/x.mjs', 'C:\\svc')).toBe('~/x.mjs');
      expect(redactHomePath('C:\\svc\\x.js', 'c:\\svc')).toBe('~\\x.js');
    });
    it('compares a POSIX home case-sensitively', () => {
      expect(redactHomePath('/Srv/Svc/x.js', '/srv/svc')).toBe('/Srv/Svc/x.js');
    });
    it('redacts a home that the path spells percent-encoded (an ES module url)', () => {
      expect(redactHomePath('/D:/Profiles/John%20Smith/x.mjs', 'D:\\Profiles\\John Smith')).toBe(
        '~/x.mjs',
      );
      expect(redactHomePath('/srv/svc%23x/a.js', '/srv/svc#x')).toBe('~/a.js');
      expect(redactHomePath('/srv/svc%3Fx/a.js', '/srv/svc?x')).toBe('~/a.js');
    });
    it('matches an encoded non-ASCII drive home whatever the hex case', () => {
      expect(redactHomePath('/C:/Users2/J%C3%A9/x.mjs', 'C:\\Users2\\J\u00e9')).toBe('~/x.mjs');
      expect(redactHomePath('/C:/Users2/J%c3%a9/x.mjs', 'C:\\Users2\\J\u00e9')).toBe('~/x.mjs');
    });
    it('does not read past the home when lowercasing would change a length (U+0130)', () => {
      expect(redactHomePath('C:\\Users\\svc\\\u0130.js', 'C:\\Users\\svc')).toBe('~\\\u0130.js');
      expect(redactHomePath('C:\\svc\\\u0130.js', 'C:\\svc')).toBe('~\\\u0130.js');
    });
    it('redacts a home containing ~ as a file url spells it (%7E), e.g. a Windows 8.3 short name', () => {
      expect(redactHomePath('/D:/PROGRA%7E1/svc/a.mjs', 'D:\\PROGRA~1\\svc')).toBe('~/a.mjs');
      expect(redactHomePath('/srv/%7Esvc/a.mjs', '/srv/~svc')).toBe('~/a.mjs');
      expect(redactHomePath('/srv/~svc/a.js', '/srv/~svc')).toBe('~/a.js');
    });
    it('weighs several homes and the built-in layouts in one pass, the longest prefix winning', () => {
      // a home symlinked onto another disk: the realpath is under `/media/<user>`, which alone would leave `alice` in
      expect(
        redactHomePath('/media/data/alice/tools/cli.mjs', ['/home/alice', '/media/data/alice']),
      ).toBe('~/tools/cli.mjs');
      expect(
        redactHomePath('/media/data/alice/tools/cli.mjs', ['/media/data/alice', '/home/alice']),
      ).toBe('~/tools/cli.mjs');
      expect(redactHomePath('/home/alice/x.js', ['/home/alice', '/media/data/alice'])).toBe(
        '~/x.js',
      );
      expect(redactHomePath('/usr/lib/x.js', ['/home/alice'])).toBe('/usr/lib/x.js');
      expect(redactHomePath('/home/bob/x.js', [])).toBe('~/x.js');
    });
    it('skips an unusable home (relative, root, bare drive) without dropping the homes after it', () => {
      for (const bad of ['rel', '/', 'C:\\', '']) {
        expect(redactHomePath('/real/alice/x.js', [bad, '/real/alice'])).toBe('~/x.js');
      }
    });
    it('ignores a bare drive as a home (it would rewrite every path on it)', () => {
      expect(redactHomePath('C:/x.js', 'C:\\')).toBe('C:/x.js');
      expect(redactHomePath('/C:/x.mjs', 'C:\\')).toBe('/C:/x.mjs');
      expect(redactHomePath('D:\\data\\x.js', 'D:/')).toBe('D:\\data\\x.js');
    });
    it('a home that is a parent of user folders does not hide the user below it', () => {
      expect(redactHomePath('/home/bob/x.js', '/home')).toBe('~/x.js');
    });
    it('ignores a relative home (it would rewrite paths inside the app root)', () => {
      expect(redactHomePath('./src/a.js', '.')).toBe('./src/a.js');
      expect(redactHomePath('node_modules/x/i.js', 'node_modules')).toBe('node_modules/x/i.js');
    });
    it('ignores a root or empty home (it would erase every path)', () => {
      expect(redactHomePath('/x.js', '/')).toBe('/x.js');
      expect(redactHomePath('/x.js', '')).toBe('/x.js');
    });
  });
});
