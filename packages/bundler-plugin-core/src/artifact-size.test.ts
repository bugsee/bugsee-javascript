import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { measureArtifactSize } from './artifact-size';

describe('measureArtifactSize', () => {
  let root: string;
  const put = (name: string, bytes: number) => writeFile(join(root, name), 'x'.repeat(bytes));
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'bugsee-artsize-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('sums every regular file under the directory, recursively', async () => {
    await mkdir(join(root, 'assets', 'deep'), { recursive: true });
    await put('index.html', 10);
    await put('assets/app.js', 100);
    await put('assets/deep/style.css', 1000);
    expect(await measureArtifactSize(root)).toBe(1110);
  });

  it('excludes source maps, whatever the case', async () => {
    await put('app.js', 5);
    await put('app.js.map', 500);
    await put('app.css.MAP', 500);
    expect(await measureArtifactSize(root)).toBe(5);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'an unreadable subdirectory contributes nothing and costs nothing else',
    async () => {
      await put('app.js', 5);
      await mkdir(join(root, 'locked'));
      await writeFile(join(root, 'locked', 'x.js'), 'x'.repeat(99));
      await mkdir(join(root, 'ok'));
      await writeFile(join(root, 'ok', 'y.js'), 'x'.repeat(7));
      await chmod(join(root, 'locked'), 0o000);
      try {
        expect(await measureArtifactSize(root)).toBe(12);
      } finally {
        await chmod(join(root, 'locked'), 0o755);
      }
    },
  );

  it('does not follow or count symlinks', async () => {
    await put('app.js', 5);
    await mkdir(join(root, 'real'));
    await writeFile(join(root, 'real', 'big.js'), 'x'.repeat(50));
    await symlink(join(root, 'real'), join(root, 'dirlink'));
    await symlink(join(root, 'real', 'big.js'), join(root, 'filelink.js'));
    expect(await measureArtifactSize(root)).toBe(55);
  });

  it('is undefined (never 0) for an empty, map-only or missing directory', async () => {
    expect(await measureArtifactSize(root)).toBeUndefined();
    await put('only.js.map', 9);
    expect(await measureArtifactSize(root)).toBeUndefined();
    expect(await measureArtifactSize(join(root, 'nope'))).toBeUndefined();
  });

  it('with explicit files sums exactly those: maps, directories, symlinks, missing files and duplicates are ignored', async () => {
    await put('a.js', 7);
    await put('b.js', 11);
    await put('other.js', 1000); // a sibling output sharing the directory: not ours
    await put('a.js.map', 300);
    await mkdir(join(root, 'dir'));
    await symlink(join(root, 'b.js'), join(root, 'link.js'));
    const files = ['a.js', 'a.js', 'b.js', 'a.js.map', 'dir', 'link.js', 'gone.js'].map((f) =>
      join(root, f),
    );
    expect(await measureArtifactSize(root, files)).toBe(18);
  });

  describe('pre-compressed copies', () => {
    it('are not counted beside the file they encode (.gz, .br, .zst, any case)', async () => {
      await put('app.js', 100);
      await put('app.js.gz', 30);
      await put('app.js.br', 25);
      await put('app.js.zst', 28);
      await put('style.css', 10);
      await put('style.css.GZ', 4);
      expect(await measureArtifactSize(root)).toBe(110);
    });

    it('count when standalone, with no uncompressed sibling', async () => {
      await put('data.json.gz', 40);
      await put('app.js', 100);
      await put('app.js.gz', 30);
      expect(await measureArtifactSize(root)).toBe(140);
    });

    it('are judged by the sibling in the SAME directory only', async () => {
      await mkdir(join(root, 'a'));
      await mkdir(join(root, 'b'));
      await writeFile(join(root, 'a', 'x.js'), 'x'.repeat(10));
      await writeFile(join(root, 'b', 'x.js.gz'), 'x'.repeat(7));
      expect(await measureArtifactSize(root)).toBe(17);
    });

    it('with explicit files, a sibling counts only if it is in the list', async () => {
      await put('app.js', 100);
      await put('app.js.gz', 30);
      await put('lone.js.gz', 5);
      const at = (...n: string[]) => n.map((f) => join(root, f));
      expect(await measureArtifactSize(root, at('app.js', 'app.js.gz', 'lone.js.gz'))).toBe(105);
      // `app.js` belongs to another output: this one's .gz is its own asset.
      expect(await measureArtifactSize(root, at('app.js.gz'))).toBe(30);
    });

    it('a chained encoding (.gz.br) of an emitted file is not counted; of an absent one it is', async () => {
      await put('app.js', 100);
      await put('app.js.gz.br', 20);
      await put('lone.json.gz.br', 6);
      expect(await measureArtifactSize(root)).toBe(106);
    });

    it('a copy of ANOTHER copy is not counted either, even when the original is absent', async () => {
      await put('b.js.gz', 20);
      await put('b.js.gz.br', 15); // made from b.js.gz
      await put('a.js.gz', 9); // two independent encodings of an absent file are both shipped
      await put('a.js.br', 8);
      expect(await measureArtifactSize(root)).toBe(37);
    });

    it('a compressed source map is a source map, however many times it is compressed', async () => {
      await put('app.js', 100);
      await put('app.js.map.gz', 50);
      await put('lone.js.map.br', 60);
      await put('app.js.map.gz.br', 40);
      expect(await measureArtifactSize(root)).toBe(100);
    });
  });

  describe('Vite metadata', () => {
    it('does not count anything under .vite/ (walk)', async () => {
      await put('app.js', 100);
      await mkdir(join(root, '.vite'));
      await writeFile(join(root, '.vite', 'manifest.json'), 'x'.repeat(500));
      await writeFile(join(root, '.vite', 'ssr-manifest.json'), 'x'.repeat(500));
      expect(await measureArtifactSize(root)).toBe(100);
    });

    it('only a DIRECTORY named .vite is metadata: a regular file of that name is an asset', async () => {
      await put('app.js', 3);
      await put('.vite', 7);
      expect(await measureArtifactSize(root)).toBe(10);
    });

    it('counts a build whose OWN output directory sits under a .vite path', async () => {
      const out = join(root, '.vite', 'dist');
      await mkdir(out, { recursive: true });
      await mkdir(join(out, '.vite'));
      await writeFile(join(out, 'app.js'), 'x'.repeat(3));
      await writeFile(join(out, '.vite', 'manifest.json'), 'x'.repeat(50));
      expect(await measureArtifactSize(out)).toBe(3);
      expect(
        await measureArtifactSize(out, [join(out, 'app.js'), join(out, '.vite', 'manifest.json')]),
      ).toBe(3);
    });

    it('does not count anything under .vite/ (explicit files), at any depth, but only as a directory', async () => {
      await put('app.js', 100);
      await mkdir(join(root, '.vite'));
      await mkdir(join(root, 'client', '.vite'), { recursive: true });
      await writeFile(join(root, '.vite', 'manifest.json'), 'x'.repeat(500));
      await writeFile(join(root, 'client', '.vite', 'manifest.json'), 'x'.repeat(500));
      await put('.vite-note.js', 1); // a FILE that merely starts with .vite is an asset
      const files = [
        'app.js',
        '.vite/manifest.json',
        'client/.vite/manifest.json',
        '.vite-note.js',
      ];
      expect(
        await measureArtifactSize(
          root,
          files.map((f) => join(root, f)),
        ),
      ).toBe(101);
    });
  });

  it('with an empty file list measures nothing, not the directory', async () => {
    await put('a.js', 7);
    expect(await measureArtifactSize(root, [])).toBeUndefined();
  });

  it('does not descend into node_modules (traced server dependencies are not the build)', async () => {
    await put('server.mjs', 4);
    await mkdir(join(root, 'node_modules', 'dep'), { recursive: true });
    await writeFile(join(root, 'node_modules', 'dep', 'index.js'), 'x'.repeat(900));
    expect(await measureArtifactSize(root)).toBe(4);
  });

  it('pins the depth bound: a file 32 directories down counts, 33 does not', async () => {
    let dir = root;
    for (let i = 1; i <= 33; i++) {
      dir = join(dir, 'd');
      await mkdir(dir);
      if (i === 32) {
        await writeFile(join(dir, 'at32.js'), 'xx');
      }
      if (i === 33) {
        await writeFile(join(dir, 'at33.js'), 'x'.repeat(100));
      }
    }
    await put('top.js', 3);
    expect(await measureArtifactSize(root)).toBe(5);
  });
});
