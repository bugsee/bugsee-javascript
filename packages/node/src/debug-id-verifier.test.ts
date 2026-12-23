import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { parseV8Stack, setStackAppRoot } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createStampedBundleVerifier,
  createStampedDebugIdReader,
  readStampedDebugId,
} from './debug-id-verifier';

// Hex LETTERS on purpose: an all-digit id cannot tell a case-folding mutation from the original.
const ID = 'abcdef12-2222-5ABC-8444-55555555dEaD';
const LOWER = ID.toLowerCase();
const enoent = (): Error => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

describe('readStampedDebugId', () => {
  it('returns the LAST stamp, lower-cased, only when it is a UUID', () => {
    expect(readStampedDebugId(`x\n//# debugId=${ID}\n//# sourceMappingURL=a.map`)).toBe(LOWER);
    expect(readStampedDebugId(`//# debugId=${ID}\n//# debugId=${LOWER.replace('a', 'b')}`)).toBe(
      LOWER.replace('a', 'b'),
    );
    expect(readStampedDebugId('//# debugId=not-a-uuid')).toBeUndefined();
    expect(readStampedDebugId('no stamp')).toBeUndefined();
  });

  // #662: `bun build --sourcemap=external` writes the simple 32-hex UPPERCASE form (measured, bun 1.5.0:
  // `//# debugId=E8A89B4E269EA42564756E2164756E21`); the pipeline's canonical id is the dashed lower-case one.
  it("normalizes Bun's 32-hex stamp to the dashed lower-case form", () => {
    const hex = 'E8A89B4E269EA42564756E2164756E21';
    const dashed = 'e8a89b4e-269e-a425-6475-6e2164756e21';
    expect(readStampedDebugId(`x\n//# debugId=${hex}\n`)).toBe(dashed);
    expect(readStampedDebugId(`//# debugId=${hex}`)).toBe(dashed);
    expect(readStampedDebugId(`//# debugId=${hex.toLowerCase()}\n//# sourceMappingURL=a.map`)).toBe(
      dashed,
    );
    expect(readStampedDebugId(`//# debugId= ${hex}`)).toBe(dashed);
    // the LAST stamp wins across forms
    expect(readStampedDebugId(`//# debugId=${ID}\n//# debugId=${hex}`)).toBe(dashed);
    expect(readStampedDebugId(`//# debugId=${hex}\n//# debugId=${ID}`)).toBe(LOWER);
  });

  it('refuses a hex run of any other length or with stray characters instead of truncating it', () => {
    const hex = 'E8A89B4E269EA42564756E2164756E21';
    expect(readStampedDebugId(`//# debugId=${hex}0`)).toBeUndefined();
    expect(readStampedDebugId(`//# debugId=${hex.slice(1)}`)).toBeUndefined();
    expect(readStampedDebugId(`//# debugId=${hex}-`)).toBeUndefined();
    expect(readStampedDebugId(`//# debugId=${hex}A`)).toBeUndefined(); // a 33rd hex LETTER
    expect(readStampedDebugId(`//# debugId=${hex}G`)).toBe('e8a89b4e-269e-a425-6475-6e2164756e21'); // non-hex ends the run
    expect(readStampedDebugId(`//# debugId=${hex} trailing`)).toBe(
      'e8a89b4e-269e-a425-6475-6e2164756e21',
    );
  });
});

describe('createStampedBundleVerifier', () => {
  it('verifies a registration against a Bun 32-hex stamp (#662)', () => {
    const verify = createStampedBundleVerifier({
      appRoot: '/app',
      readTail: () => 'x;\n//# debugId=E8A89B4E269EA42564756E2164756E21\n',
    });
    expect(verify('/app/a.js', 'e8a89b4e-269e-a425-6475-6e2164756e21')).toBe(true);
    expect(verify('/app/a.js', 'e8a89b4e-269e-a425-6475-6e2164756e22')).toBe(false);
  });

  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });
  const fixture = (): string => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-verify-')));
    mkdirSync(join(dir, 'dist'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'dist', 'app.js'), `console.log(1);\n//# debugId=${ID}\n`);
    writeFileSync(join(dir, 'src', 'main.js'), 'export const a = 1;\n');
    return dir;
  };

  it('accepts a file whose tail carries the registered id, rejects an unstamped or differently stamped one', () => {
    const root = fixture();
    const verify = createStampedBundleVerifier({ appRoot: root });
    expect(verify(join(root, 'dist', 'app.js'), ID)).toBe(true);
    expect(verify(join(root, 'dist', 'app.js'), LOWER)).toBe(true);
    expect(verify(join(root, 'dist', 'app.js'), ID.toUpperCase())).toBe(true);
    expect(verify(join(root, 'dist', 'app.js'), 'other')).toBe(false);
    expect(verify(join(root, 'src', 'main.js'), ID)).toBe(false);
  });

  it('resolves app-relative (scrubbed) paths and file:// URLs', () => {
    const root = fixture();
    const verify = createStampedBundleVerifier({ appRoot: root });
    expect(verify('./dist/app.js', ID)).toBe(true);
    expect(verify('./src/main.js', ID)).toBe(false);
    expect(verify(pathToFileURL(join(root, 'dist', 'app.js')).href, ID)).toBe(true);
  });

  it('rejects (never throws) for an unreadable file or a malformed URL', () => {
    const root = fixture();
    const verify = createStampedBundleVerifier({ appRoot: root });
    expect(verify(join(root, 'missing.js'), ID)).toBe(false);
    expect(verify('file://bad host/x', ID)).toBe(false);
    expect(verify('/%zz/not-decodable.mjs', ID)).toBe(false);
  });

  it('reads only the tail of a large file', () => {
    const root = fixture();
    writeFileSync(join(root, 'dist', 'big.js'), `${'a'.repeat(100_000)}\n//# debugId=${ID}\n`);
    writeFileSync(join(root, 'dist', 'head.js'), `//# debugId=${ID}\n${'a'.repeat(100_000)}`);
    const verify = createStampedBundleVerifier({ appRoot: root });
    expect(verify('./dist/big.js', ID)).toBe(true);
    expect(verify('./dist/head.js', ID)).toBe(false);
  });

  it('defaults the app root to the working directory', () => {
    const verify = createStampedBundleVerifier();
    expect(verify('./definitely/not/here.js', ID)).toBe(false);
  });

  describe('ESM frames as the REAL parse pipeline delivers them (parseV8Stack output)', () => {
    // Node prints ESM frames as `file:///…` URLs; core's scrubber strips the scheme WITHOUT decoding, so the
    // verifier sees `/…/my%20app/dist/app.mjs`, not a file:// URL.
    const topFile = (url: string): string => {
      const frame = parseV8Stack(`Error\n    at <anonymous> (${url}:1:479)`)[0];
      return frame?.file as string;
    };

    it('opens a path with a space (percent-encoded in the stack)', () => {
      const root = fixture();
      const spaced = join(root, 'my app', 'dist');
      mkdirSync(spaced, { recursive: true });
      writeFileSync(join(spaced, 'app.mjs'), `export {};\n//# debugId=${ID}\n`);
      const url = pathToFileURL(join(spaced, 'app.mjs')).href;
      expect(url).toContain('my%20app');
      const file = topFile(url);
      expect(file).toContain('my%20app'); // the scrubber really leaves it encoded
      expect(createStampedBundleVerifier({ appRoot: root })(file, ID)).toBe(true);
    });

    it('strips an import query / hash', () => {
      const root = fixture();
      writeFileSync(join(root, 'dist', 'app.mjs'), `export {};\n//# debugId=${ID}\n`);
      const url = `${pathToFileURL(join(root, 'dist', 'app.mjs')).href}?v=1#x`;
      const file = topFile(url);
      expect(file.endsWith('app.mjs?v=1#x')).toBe(true);
      expect(createStampedBundleVerifier({ appRoot: root })(file, ID)).toBe(true);
    });

    it('prefers a file literally named with a query/percent over the decoded reading', () => {
      const root = fixture();
      writeFileSync(join(root, 'dist', 'a%20b.js'), `//# debugId=${ID}\n`);
      expect(
        createStampedBundleVerifier({ appRoot: root })(join(root, 'dist', 'a%20b.js'), ID),
      ).toBe(true);
    });

    it('Windows drive form: tries the decoded URL reading of `/C:/…` (verified through the read seam)', () => {
      const file = topFile('file:///C:/my%20app/dist/app.mjs');
      expect(file).toBe('/C:/my%20app/dist/app.mjs');
      const opened: string[] = [];
      const verify = createStampedBundleVerifier({
        appRoot: '/x',
        readTail: (path) => {
          opened.push(path);
          if (path.includes('my app')) return `//# debugId=${ID}`;
          throw enoent();
        },
      });
      expect(verify(file, ID)).toBe(true);
      // literal first (fails), then the decoded form (what a win32 host turns into `C:\my app\dist\app.mjs`)
      expect(opened[0]).toBe('/C:/my%20app/dist/app.mjs');
      expect(opened[1]).toContain('C:');
      expect(opened[1]).toContain('my app');
    });
  });

  it('falls back to the literal path when a real directory name is not a valid file-URL reading', () => {
    const root = fixture();
    for (const name of ['100%', 'a%2Fb']) {
      mkdirSync(join(root, name, 'dist'), { recursive: true });
      writeFileSync(join(root, name, 'dist', 'app.js'), `//# debugId=${ID}\n`);
      expect(
        createStampedBundleVerifier({ appRoot: root })(join(root, name, 'dist', 'app.js'), ID),
      ).toBe(true);
    }
  });

  describe('transient read errors', () => {
    it('are rejected but NOT cached: the next call asks again', () => {
      let reads = 0;
      let failing = true;
      const verify = createStampedBundleVerifier({
        appRoot: '/x',
        readTail: () => {
          reads++;
          if (failing) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
          return `//# debugId=${ID}`;
        },
      });
      expect(verify('/x/a.js', ID)).toBe(false);
      expect(verify('/x/a.js', ID)).toBe(false);
      expect(reads).toBe(2); // one distinct reading per ask, asked twice
      failing = false;
      expect(verify('/x/a.js', ID)).toBe(true);
      expect(verify('/x/a.js', ID)).toBe(true);
      expect(reads).toBe(3); // the success is cached
    });

    it('an error without a code is transient too; a malformed URL is rejected uncached', () => {
      let reads = 0;
      const verify = createStampedBundleVerifier({
        appRoot: '/x',
        readTail: () => {
          reads++;
          throw new Error('mystery');
        },
      });
      expect(verify('/x/a.js', ID)).toBe(false);
      expect(verify('/x/a.js', ID)).toBe(false);
      expect(reads).toBe(2);
      expect(verify('file://bad host/x', ID)).toBe(false);
    });
  });

  describe('ESM frames UNDER the app root (scrubbed to `./…`)', () => {
    afterEach(() => setStackAppRoot(undefined));
    // The common case: launch() sets appRoot = cwd, so core rewrites `file:///<root>/dist/x.mjs` to `./dist/x.mjs`
    // (decoded, #660). Every test here feeds the verifier the real output of parseV8Stack with that root set.
    const frameFile = (root: string, rel: string, suffix = ''): string => {
      setStackAppRoot(root);
      const url = `${pathToFileURL(join(root, rel)).href}${suffix}`;
      return parseV8Stack(`Error\n    at <anonymous> (${url}:1:479)`)[0]?.file as string;
    };
    const stamped = (root: string, rel: string): void => {
      mkdirSync(join(root, rel, '..'), { recursive: true });
      writeFileSync(join(root, rel), `export {};\n//# debugId=${ID}\n`);
    };

    it('decodes a space in the file name', () => {
      const root = fixture();
      stamped(root, 'dist/my chunk.mjs');
      const file = frameFile(root, 'dist/my chunk.mjs');
      // the url path is read as the file it names (#660), so a space ships decoded; a `%`, `?` or `#` in a segment stays encoded
      expect(file).toBe('./dist/my chunk.mjs');
      expect(createStampedBundleVerifier({ appRoot: root })(file, ID)).toBe(true);
    });

    it('decodes braces / brackets / percent-encoded characters', () => {
      const root = fixture();
      stamped(root, 'dist/[id]-{x}.mjs');
      const file = frameFile(root, 'dist/[id]-{x}.mjs');
      expect(createStampedBundleVerifier({ appRoot: root })(file, ID)).toBe(true);
    });

    it('strips an import query and a hash', () => {
      const root = fixture();
      stamped(root, 'dist/a.mjs');
      for (const suffix of ['?v=1', '#h', '?v=1#h']) {
        const file = frameFile(root, 'dist/a.mjs', suffix);
        expect(file).toBe(`./dist/a.mjs${suffix}`);
        expect(createStampedBundleVerifier({ appRoot: root })(file, ID)).toBe(true);
      }
    });

    it('decodes AND strips together; rejects an unstamped file', () => {
      const root = fixture();
      stamped(root, 'dist/my chunk.mjs');
      const file = frameFile(root, 'dist/my chunk.mjs', '?v=2');
      expect(createStampedBundleVerifier({ appRoot: root })(file, ID)).toBe(true);
      writeFileSync(join(root, 'dist', 'plain.mjs'), 'export {};\n');
      expect(
        createStampedBundleVerifier({ appRoot: root })(
          frameFile(root, 'dist/plain.mjs', '?v=1'),
          ID,
        ),
      ).toBe(false);
    });

    it('a relative path that is not a valid percent-encoding stays literal', () => {
      const root = fixture();
      stamped(root, 'dist/100%.mjs');
      expect(createStampedBundleVerifier({ appRoot: root })('./dist/100%.mjs', ID)).toBe(true);
    });
  });

  it('after stripping a query, tries the literal stripped path (a file really named with a percent)', () => {
    const root = fixture();
    writeFileSync(join(root, 'dist', 'a%20b.mjs'), `//# debugId=${ID}\n`);
    const verify = createStampedBundleVerifier({ appRoot: root });
    // literal `…/a%20b.mjs?v=1` and decoded `…/a b.mjs` do not exist; only the stripped literal does
    expect(verify(`${join(root, 'dist', 'a%20b.mjs')}?v=1`, ID)).toBe(true);
    expect(verify('./dist/a%20b.mjs?v=1', ID)).toBe(true);
  });

  it('keeps trying later candidates when an UNRELATED file sits at the literal reading', () => {
    const root = fixture();
    // the stamped bundle is `a b.mjs`; an unrelated, unstamped file is literally named `a%20b.mjs`
    writeFileSync(join(root, 'dist', 'a b.mjs'), `export {};\n//# debugId=${ID}\n`);
    writeFileSync(join(root, 'dist', 'a%20b.mjs'), 'export {};\n');
    // likewise an unrelated file literally named `q.mjs?v=1` next to the stamped `q.mjs`
    writeFileSync(join(root, 'dist', 'q.mjs'), `export {};\n//# debugId=${ID}\n`);
    writeFileSync(join(root, 'dist', 'q.mjs?v=1'), 'export {};\n');
    const verify = createStampedBundleVerifier({ appRoot: root });
    expect(verify('./dist/a%20b.mjs', ID)).toBe(true);
    expect(verify('./dist/q.mjs?v=1', ID)).toBe(true);
    // ...and a file that is genuinely not stamped under any reading is still rejected
    expect(verify('./dist/plain-missing%20x.mjs', ID)).toBe(false);
  });

  it('opens each distinct reading once (deduped), and treats NUL / invalid-arg paths as a definitive miss', () => {
    const opened: string[] = [];
    let reads = 0;
    const verify = createStampedBundleVerifier({
      appRoot: '/x',
      readTail: (path) => {
        reads++;
        opened.push(path);
        throw Object.assign(new Error('bad path'), { code: 'ERR_INVALID_ARG_VALUE' });
      },
    });
    expect(verify('/x/plain.js', ID)).toBe(false);
    expect(opened).toEqual(['/x/plain.js']); // literal === decoded: opened once
    const after = reads;
    expect(verify('/x/plain.js', ID)).toBe(false);
    expect(reads).toBe(after); // cached as definitive
    expect(verify('./dist/a%00b.mjs', ID)).toBe(false);
    const nul = reads;
    expect(verify('./dist/a%00b.mjs', ID)).toBe(false);
    expect(reads).toBe(nul);
  });

  describe('NODE_OPTIONS token handling is delegated to core; verifier cache', () => {
    it('caches a definitive miss for every no-such-file code, including EINVAL (the win32 `/C:/` literal)', () => {
      for (const code of ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'EISDIR', 'EINVAL']) {
        let reads = 0;
        const verify = createStampedBundleVerifier({
          appRoot: '/x',
          readTail: () => {
            reads++;
            throw Object.assign(new Error(code), { code });
          },
        });
        expect(verify('/x/a.js', ID)).toBe(false);
        const first = reads;
        expect(verify('/x/a.js', ID)).toBe(false);
        expect(reads).toBe(first);
      }
    });

    it('holds a realistic number of registrations without evicting (no re-reads at 1000 chunks)', () => {
      let reads = 0;
      const verify = createStampedBundleVerifier({
        appRoot: '/x',
        readTail: () => {
          reads++;
          return `//# debugId=${ID}`;
        },
      });
      for (let i = 0; i < 1000; i++) verify(`/x/c${i}.js`, ID);
      const before = reads;
      for (let i = 0; i < 1000; i++) verify(`/x/c${i}.js`, ID);
      expect(reads).toBe(before);
    });
  });

  describe('cache', () => {
    it('answers a repeated (file, id) with no further I/O, and caches rejections too', () => {
      let reads = 0;
      const verify = createStampedBundleVerifier({
        appRoot: '/x',
        readTail: (path) => {
          reads++;
          if (path.endsWith('good.js')) return `//# debugId=${ID}`;
          throw enoent();
        },
      });
      expect(verify('/x/good.js', ID)).toBe(true);
      const afterFirst = reads;
      expect(verify('/x/good.js', ID)).toBe(true);
      expect(reads).toBe(afterFirst);
      expect(verify('/x/bad.js', ID)).toBe(false);
      const afterBad = reads;
      expect(verify('/x/bad.js', ID)).toBe(false);
      expect(reads).toBe(afterBad);
      // a different id for the same file is a different question
      expect(verify('/x/good.js', 'other-id')).toBe(false);
    });

    it('is bounded: after many distinct keys it still answers correctly', () => {
      let reads = 0;
      const verify = createStampedBundleVerifier({
        appRoot: '/x',
        readTail: () => {
          reads++;
          return `//# debugId=${ID}`;
        },
      });
      for (let i = 0; i < 5000; i++) expect(verify(`/x/f${i}.js`, ID)).toBe(true);
      const before = reads;
      expect(verify('/x/f4999.js', ID)).toBe(true); // recent: still cached
      expect(reads).toBe(before);
      expect(verify('/x/f0.js', ID)).toBe(true); // evicted: re-read, same answer
      expect(reads).toBe(before + 1);
    });
  });
});

// posix urls (`file:///a.js` has no drive letter, which win32's fileURLToPath refuses)
describe.skipIf(process.platform === 'win32')('createStampedDebugIdReader (#649)', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });
  const fixture = (): string => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-reader-')));
    writeFileSync(join(dir, 'app.js'), `console.log(1);\n//# debugId=${ID}\n`);
    writeFileSync(join(dir, 'plain.js'), 'console.log(2);\n');
    writeFileSync(join(dir, 'my app.js'), `x;\n//# debugId=${ID}\n`);
    // builds that predate the process, like a deployed app's
    for (const name of ['app.js', 'plain.js', 'my app.js'])
      utimesSync(join(dir, name), new Date(0), new Date(0));
    return dir;
  };

  it('reads the stamp of a file:// script from disk, lower-cased; undefined for an unstamped or missing one', () => {
    const root = fixture();
    const read = createStampedDebugIdReader();
    expect(read(pathToFileURL(join(root, 'app.js')).href)).toBe(LOWER);
    expect(read(pathToFileURL(join(root, 'plain.js')).href)).toBeUndefined();
    expect(read(pathToFileURL(join(root, 'missing.js')).href)).toBeUndefined();
  });

  it("reads a Bun-bundled script's 32-hex stamp as the dashed lower-case id (#662)", () => {
    const root = fixture();
    writeFileSync(
      join(root, 'bun.js'),
      'console.log(3);\n//# debugId=E8A89B4E269EA42564756E2164756E21\n',
    );
    utimesSync(join(root, 'bun.js'), new Date(0), new Date(0));
    expect(createStampedDebugIdReader()(pathToFileURL(join(root, 'bun.js')).href)).toBe(
      'e8a89b4e-269e-a425-6475-6e2164756e21',
    );
  });

  it('opens only a regular file, and one not written after the process started', () => {
    const reads: string[] = [];
    const stats: Record<string, { isFile(): boolean; mtimeMs: number }> = {
      '/ok.js': { isFile: () => true, mtimeMs: 1000 },
      '/fifo.js': { isFile: () => false, mtimeMs: 1000 },
      '/rebuilt.js': { isFile: () => true, mtimeMs: 10_000 },
      '/slack.js': { isFile: () => true, mtimeMs: 5500 },
      '/edge.js': { isFile: () => true, mtimeMs: 6000 }, // exactly start + slack: still accepted
      '/over.js': { isFile: () => true, mtimeMs: 6001 }, // one ms past it
    };
    const read = createStampedDebugIdReader({
      clock: { now: () => 105_000, uptimeSeconds: () => 100 }, // started at 5000
      statFile: (path) => stats[path] as { isFile(): boolean; mtimeMs: number },
      readTail: (path) => {
        reads.push(path);
        return `//# debugId=${ID}`;
      },
    });
    expect(read('file:///ok.js')).toBe(LOWER);
    expect(read('file:///fifo.js')).toBeUndefined();
    expect(read('file:///rebuilt.js')).toBeUndefined(); // rebuilt in place under a running process: not what it loaded
    expect(read('file:///slack.js')).toBe(LOWER); // within the slack
    expect(read('file:///edge.js')).toBe(LOWER);
    expect(read('file:///over.js')).toBeUndefined();
    expect(reads).toEqual(['/ok.js', '/slack.js', '/edge.js']);
    // the refusals are definitive: asked once
    let statCalls = 0;
    const again = createStampedDebugIdReader({
      clock: { now: () => 105_000, uptimeSeconds: () => 100 },
      statFile: () => {
        statCalls++;
        return { isFile: () => false, mtimeMs: 0 };
      },
    });
    again(pathToFileURL(join(tmpdir(), 'nope.js')).href);
    again(pathToFileURL(join(tmpdir(), 'nope.js')).href);
    expect(statCalls).toBe(1);
    let staleCalls = 0;
    const stale = createStampedDebugIdReader({
      clock: { now: () => 105_000, uptimeSeconds: () => 100 },
      statFile: () => {
        staleCalls++;
        return { isFile: () => true, mtimeMs: 50_000 };
      },
    });
    stale('file:///stale.js');
    stale('file:///stale.js');
    expect(staleCalls).toBe(1);
  });

  it('a file replaced between the check and the read is not answered, and is asked again (not cached)', () => {
    let mtime = 1000;
    let reads = 0;
    const read = createStampedDebugIdReader({
      clock: { now: () => 105_000, uptimeSeconds: () => 100 },
      statFile: () => ({ isFile: () => true, mtimeMs: mtime }),
      readTail: () => {
        reads++;
        mtime = 2000; // a deploy lands while the tail is read
        return `//# debugId=${ID}`;
      },
    });
    expect(read('file:///race.js')).toBeUndefined();
    expect(reads).toBe(1);
    expect(read('file:///race.js')).toBe(LOWER); // settled now: the second read sees a stable mtime
    expect(reads).toBe(2);
  });

  it('a stamp already answered stays for its url (the loaded script), while the same path under another ?query is judged afresh', () => {
    let mtime = 1000;
    let reads = 0;
    const read = createStampedDebugIdReader({
      clock: { now: () => 105_000, uptimeSeconds: () => 100 }, // started at 5000
      statFile: () => ({ isFile: () => true, mtimeMs: mtime }),
      readTail: () => {
        reads++;
        return `//# debugId=${ID}`;
      },
    });
    expect(read('file:///app.mjs?v=1')).toBe(LOWER);
    mtime = 9000; // rewritten after the process started (a deploy, a touch), then imported as ?v=2
    expect(read('file:///app.mjs?v=1')).toBe(LOWER); // the loaded script's frames keep their id
    expect(reads).toBe(1);
    expect(read('file:///app.mjs?v=2')).toBeUndefined(); // another instance: refused on the stat, never read
    expect(reads).toBe(1);
  });

  it('the hash is part of the key too (`m.mjs#a` and `m.mjs#b` are two module instances)', () => {
    let mtime = 1000;
    const read = createStampedDebugIdReader({
      clock: { now: () => 105_000, uptimeSeconds: () => 100 },
      statFile: () => ({ isFile: () => true, mtimeMs: mtime }),
      readTail: () => `//# debugId=${ID}`,
    });
    expect(read('file:///m.mjs#a')).toBe(LOWER);
    mtime = 9000;
    expect(read('file:///m.mjs#b')).toBeUndefined();
    expect(read('file:///m.mjs#a')).toBe(LOWER);
  });

  it('a cached stamp of a file that has since gone is still served (the frames are the loaded script)', () => {
    let gone = false;
    const read = createStampedDebugIdReader({
      clock: { now: () => 105_000, uptimeSeconds: () => 100 },
      statFile: () => {
        if (gone) throw enoent();
        return { isFile: () => true, mtimeMs: 1000 };
      },
      readTail: () => `//# debugId=${ID}`,
    });
    expect(read('file:///gone.js')).toBe(LOWER);
    gone = true;
    expect(read('file:///gone.js')).toBe(LOWER);
  });

  it('the default check: a real file written after the process started is not read, an older one is', () => {
    const root = fixture();
    const read = createStampedDebugIdReader();
    const newer = join(root, 'newer.js');
    writeFileSync(newer, `x;\n//# debugId=${ID}\n`);
    const future = new Date(Date.now() + 60_000);
    utimesSync(newer, future, future);
    expect(read(pathToFileURL(newer).href)).toBeUndefined();
    expect(read(pathToFileURL(join(root, 'app.js')).href)).toBe(LOWER);
  });

  it('the default start is the PROCESS start (now minus process.uptime()), not the reader creation', () => {
    const root = fixture();
    const uptime = vi.spyOn(process, 'uptime').mockReturnValue(100); // this process "started" 100 s ago
    try {
      const read = createStampedDebugIdReader();
      const between = join(root, 'between.js');
      writeFileSync(between, `x;\n//# debugId=${ID}\n`);
      const at = new Date(Date.now() - 90_000); // written 90 s ago: after the start, before the reader existed
      utimesSync(between, at, at);
      expect(read(pathToFileURL(between).href)).toBeUndefined();
      const before = join(root, 'before.js');
      writeFileSync(before, `x;\n//# debugId=${ID}\n`);
      const older = new Date(Date.now() - 110_000); // written 110 s ago: before the start
      utimesSync(before, older, older);
      expect(read(pathToFileURL(before).href)).toBe(LOWER);
    } finally {
      uptime.mockRestore();
    }
  });

  it('a FIFO is answered without blocking (a writer is held open so even an unguarded open returns)', () => {
    const root = fixture();
    const fifo = join(root, 'pipe.js');
    execFileSync('mkfifo', [fifo]);
    const writer = openSync(fifo, constants.O_RDWR);
    try {
      expect(createStampedDebugIdReader()(pathToFileURL(fifo).href)).toBeUndefined();
    } finally {
      closeSync(writer);
    }
  });

  it('answers for file://localhost/ (a local path) but never for another host, even where the platform would convert it (a Windows UNC share)', () => {
    const root = fixture();
    const read = createStampedDebugIdReader();
    expect(read(`file://localhost${pathToFileURL(join(root, 'app.js')).pathname}`)).toBe(LOWER);
    const converted: string[] = [];
    const reads: string[] = [];
    const lenient = createStampedDebugIdReader({
      fileUrlToPath: (url) => {
        converted.push(url.href);
        return `\\\\${url.hostname}\\share\\a.js`;
      },
      readTail: (p) => {
        reads.push(p);
        return `//# debugId=${ID}`;
      },
    });
    expect(lenient('file://remote-host/share/a.js')).toBeUndefined();
    expect(lenient('http://localhost/a.js')).toBeUndefined();
    expect(lenient('node:internal/timers')).toBeUndefined(); // not a file url, however lenient the converter
    expect(converted).toEqual([]);
    expect(reads).toEqual([]);
  });

  it('decodes a percent-encoded url and ignores an import ?query / #hash', () => {
    const root = fixture();
    const read = createStampedDebugIdReader();
    expect(read(`${pathToFileURL(join(root, 'my app.js')).href}?v=2#x`)).toBe(LOWER);
  });

  it('only answers for file:// urls (a bare path, node:, http: are not read)', () => {
    const root = fixture();
    const reads: string[] = [];
    const read = createStampedDebugIdReader({
      readTail: (p) => {
        reads.push(p);
        return `//# debugId=${ID}`;
      },
    });
    expect(read(join(root, 'app.js'))).toBeUndefined();
    expect(read('node:internal/timers')).toBeUndefined();
    expect(read('https://x.test/a.js')).toBeUndefined();
    expect(read('file://remote-host/share/a.js')).toBeUndefined(); // a host: not a local path (a UNC share on Windows)
    expect(reads).toEqual([]);
  });

  it('caches a definitive answer (hit and ENOENT) and retries a transient error', () => {
    let calls = 0;
    let mode: 'ok' | 'missing' | 'emfile' = 'ok';
    const read = createStampedDebugIdReader({
      readTail: () => {
        calls++;
        if (mode === 'missing') throw enoent();
        if (mode === 'emfile') throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
        return `//# debugId=${ID}`;
      },
    });
    expect(read('file:///a.js')).toBe(LOWER);
    expect(read('file:///a.js')).toBe(LOWER);
    expect(calls).toBe(1);
    mode = 'missing';
    expect(read('file:///b.js')).toBeUndefined();
    expect(read('file:///b.js')).toBeUndefined();
    expect(calls).toBe(2);
    mode = 'emfile';
    expect(read('file:///c.js')).toBeUndefined();
    mode = 'ok';
    expect(read('file:///c.js')).toBe(LOWER); // not cached: asked again
  });

  it('bounds the cache (emptied when full)', () => {
    let calls = 0;
    const read = createStampedDebugIdReader({
      readTail: () => {
        calls++;
        return `//# debugId=${ID}`;
      },
    });
    for (let i = 0; i < 4097; i++) read(`file:///f${i}.js`);
    calls = 0;
    read('file:///f4096.js');
    expect(calls).toBe(0); // newest kept
    read('file:///f0.js');
    expect(calls).toBe(1); // the first was dropped when the cache filled
  });
});
