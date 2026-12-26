import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Shared browser/WebView system events took the ANDROID names (C2). The old snake_case spellings must not come back
// anywhere in the repo (code, tests, e2e, samples, docs; release notes and the dated history files are exempt). The names are assembled so this file never matches itself.
const RETIRED = [
  ['orientation', 'changed'],
  ['dark_mode', 'changed'],
  ['process', 'foreground'],
  ['process', 'background'],
].map(([a, b]) => `${a}_${b}`);

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.claude', // agent worktrees: gitignored whole-repo copies, not the repo
  '.turbo',
  '.local-registry',
  '.changeset', // release notes are history
  'coverage',
  'reports', // gitignored generated output (Stryker)
  '.next',
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.astro',
]);
// Dated history that legitimately keeps the names as they were when written.
const SKIP_FILES = new Set([join('docs', 'PROGRESS.md'), join('docs', 'review', 'browser.md')]);
const SCANNED = /\.(ts|tsx|js|mjs|cjs|md|vue|svelte|astro|html|json|ya?ml)$/;
const SELF = fileURLToPath(import.meta.url);

/** The two fs calls the walk makes; injectable so a test can make an entry vanish between listing and stat. */
export interface WalkFs {
  readdirSync(dir: string): string[];
  statSync(path: string): { isDirectory(): boolean };
}
const REAL_FS: WalkFs = { readdirSync: (d) => readdirSync(d), statSync: (p) => statSync(p) };

/** ENOENT = the entry disappeared under us (another turbo task creating/removing a `_tmp_*` dir at the repo root, or a dangling symlink). */
function isVanished(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'ENOENT';
}

/** Every scanned file under `dir` (the whole repo from the root: sources, tests, e2e, samples, dev-packages, docs). An entry (or directory) that vanishes mid-walk is skipped; any other fs error still fails the scan. */
export function scannedFiles(dir: string, fs: WalkFs = REAL_FS): string[] {
  const out: string[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    if (isVanished(err)) return out;
    throw err;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    let isDir: boolean;
    try {
      isDir = fs.statSync(full).isDirectory();
    } catch (err) {
      if (isVanished(err)) continue;
      throw err;
    }
    if (isDir) out.push(...scannedFiles(full, fs));
    else if (SCANNED.test(entry) && full !== SELF && !SKIP_FILES.has(relative(ROOT, full)))
      out.push(full);
  }
  return out;
}

/** The files under `dir` that mention a retired name. A file that vanishes between the walk and the read is skipped (same race as in `scannedFiles`); other read errors fail. */
export function offendersIn(
  dir: string,
  read: (file: string) => string = (f) => readFileSync(f, 'utf8'),
): string[] {
  return scannedFiles(dir).filter((file) => {
    let text: string;
    try {
      text = read(file);
    } catch (err) {
      if (isVanished(err)) return false;
      throw err;
    }
    return RETIRED.some((name) => text.includes(name));
  });
}

describe('retired system-event names', () => {
  it('names the four retired spellings', () => {
    expect(new Set(RETIRED).size).toBe(4);
    expect(RETIRED.map((n) => n.split('_').length)).toEqual([2, 3, 2, 2]);
  });

  it('nothing in the repo (sources, tests, e2e, samples, docs) mentions a retired name', () => {
    expect(scannedFiles(ROOT).length).toBeGreaterThan(500); // not vacuous
    expect(offendersIn(ROOT).map((f) => relative(ROOT, f))).toEqual([]);
  });

  it('probe: a retired name in a scanned file IS reported, in a skipped dir (node_modules, an agent worktree) or unscanned type it is not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'event-names-guard-'));
    try {
      mkdirSync(join(dir, 'src'));
      mkdirSync(join(dir, 'node_modules'));
      mkdirSync(join(dir, '.claude', 'worktrees', 'agent-x'), { recursive: true });
      writeFileSync(join(dir, 'src', 'a.vue'), `emit('${RETIRED[0]}')`);
      writeFileSync(join(dir, 'src', 'clean.ts'), 'emit("OrientationChanged")');
      writeFileSync(join(dir, 'src', 'a.png'), RETIRED[1] as string);
      writeFileSync(join(dir, 'node_modules', 'b.ts'), RETIRED[2] as string);
      // agent worktrees are whole copies of the repo (and are gitignored), not part of it
      writeFileSync(join(dir, '.claude', 'worktrees', 'agent-x', 'c.md'), RETIRED[3] as string);
      expect(offendersIn(dir).map((f) => relative(dir, f))).toEqual([join('src', 'a.vue')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('scannedFiles tolerates entries that vanish mid-walk (#812)', () => {
    const enoent = () => Object.assign(new Error('ENOENT: gone'), { code: 'ENOENT' });
    const file = { isDirectory: () => false };
    const dirStat = { isDirectory: () => true };

    it('skips an entry whose stat throws ENOENT and still returns its siblings', () => {
      const fs: WalkFs = {
        readdirSync: () => ['_tmp_1_abcd', 'keep.ts'],
        statSync: (p) => {
          if (p.endsWith('_tmp_1_abcd')) throw enoent();
          return file;
        },
      };
      expect(scannedFiles('/r', fs)).toEqual([join('/r', 'keep.ts')]);
    });

    it('skips a subdirectory whose listing throws ENOENT', () => {
      const fs: WalkFs = {
        readdirSync: (d) => {
          if (d.endsWith('gone')) throw enoent();
          return ['gone', 'keep.md'];
        },
        statSync: (p) => (p.endsWith('gone') ? dirStat : file),
      };
      expect(scannedFiles('/r', fs)).toEqual([join('/r', 'keep.md')]);
    });

    it('threads the injected fs into nested directories', () => {
      const fs: WalkFs = {
        readdirSync: (d) => (d === '/r' ? ['sub'] : ['inner.ts']),
        statSync: (p) => (p === join('/r', 'sub') ? dirStat : file),
      };
      expect(scannedFiles('/r', fs)).toEqual([join('/r', 'sub', 'inner.ts')]);
    });

    it('does NOT swallow other fs errors (EACCES still fails the scan)', () => {
      const eacces = Object.assign(new Error('EACCES'), { code: 'EACCES' });
      expect(() =>
        scannedFiles('/r', {
          readdirSync: () => ['x.ts'],
          statSync: () => {
            throw eacces;
          },
        }),
      ).toThrow('EACCES');
      expect(() =>
        scannedFiles('/r', {
          readdirSync: () => {
            throw eacces;
          },
          statSync: () => file,
        }),
      ).toThrow('EACCES');
    });

    it('offendersIn skips a file that vanishes between the walk and the read, but not other read errors', () => {
      const dir = mkdtempSync(join(tmpdir(), 'event-names-guard-'));
      try {
        writeFileSync(join(dir, 'gone.md'), RETIRED[0] as string);
        writeFileSync(join(dir, 'bad.md'), RETIRED[0] as string);
        expect(
          offendersIn(dir, (f) => {
            if (f.endsWith('gone.md')) throw enoent();
            return readFileSync(f, 'utf8');
          }).map((f) => relative(dir, f)),
        ).toEqual(['bad.md']);
        expect(() =>
          offendersIn(dir, () => {
            throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          }),
        ).toThrow('EACCES');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('a real dangling symlink (stat -> ENOENT) is skipped', () => {
      const dir = mkdtempSync(join(tmpdir(), 'event-names-guard-'));
      try {
        symlinkSync(join(dir, 'nowhere'), join(dir, 'dangling.ts'));
        writeFileSync(join(dir, 'ok.md'), 'x');
        expect(scannedFiles(dir).map((f) => relative(dir, f))).toEqual(['ok.md']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
