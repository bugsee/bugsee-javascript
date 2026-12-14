import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultDeleteMapFiles,
  listMapFiles,
  MAX_PATHS_PER_CALL,
  uploadSourcemaps,
} from './orchestrate';
import type { RunBugseeCliOptions, SpawnResult } from './run-cli';

/** A fake `run` that records (args, options) in order and returns success. */
function fakeRun() {
  const calls: Array<{ args: string[]; options: RunBugseeCliOptions }> = [];
  const run = vi.fn(async (args: string[], options: RunBugseeCliOptions): Promise<SpawnResult> => {
    calls.push({ args, options });
    return { code: 0, stdout: '', stderr: '' };
  });
  return { run, calls };
}

/** Every candidate map counts as keyed: for tests about WHICH paths are deleted, with fake paths. */
const allKeyed = async (maps: readonly string[]) => ({
  deletable: [...maps],
  kept: [] as string[],
});

const base = {
  outDir: '/build/dist',
  appToken: 'tok',
  appVersion: '1.0.0',
  appBuild: '7',
  // The directory does not exist: the delete snapshot is injected (the real lister is tested below).
  listMapFiles: async () => [] as string[],
};

describe('uploadSourcemaps: a map with no debug-ID after a confirmed upload', () => {
  const unkeyed = async (maps: readonly string[]) => ({
    deletable: [] as string[],
    kept: [...maps],
  });
  const go = async (extra: object) => {
    const { run } = fakeRun();
    const onError = vi.fn();
    await uploadSourcemaps({
      ...base,
      listMapFiles: async () => ['/build/dist/a.js.map'],
      partitionMaps: unkeyed,
      deleteMapFiles: async () => [],
      run,
      onError,
      ...extra,
    });
    return String((onError.mock.calls[0]?.[0] as Error | undefined)?.message);
  };

  it('a failed deletion AFTER the confirmed upload does not make the upload look failed (result, outcome, failOnError)', async () => {
    const throwing = async () => {
      throw new Error('EPERM');
    };
    const keyed = async (maps: readonly string[]) => ({
      deletable: [...maps],
      kept: [] as string[],
    });
    const common = {
      ...base,
      listMapFiles: async () => ['/build/dist/a.js.map'],
      partitionMaps: keyed,
      deleteMapFiles: throwing,
    };
    const outcome: { uploaded?: boolean } = {};
    const result = await uploadSourcemaps({
      ...common,
      run: fakeRun().run,
      onError: vi.fn(),
      outcome,
    });
    expect(result.uploaded).toBe(true);
    expect(outcome.uploaded).toBe(true);
    const strict: { uploaded?: boolean } = {};
    await expect(
      uploadSourcemaps({ ...common, run: fakeRun().run, failOnError: true, outcome: strict }),
    ).rejects.toThrow('EPERM');
    expect(strict.uploaded).toBe(true);
  });

  it('a failed UPLOAD leaves the outcome unconfirmed', async () => {
    const outcome: { uploaded?: boolean } = {};
    const run = vi.fn(async (args: string[]): Promise<SpawnResult> => {
      if (args[0] === 'debug-files') {
        throw new Error('network');
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    const result = await uploadSourcemaps({ ...base, run, onError: vi.fn(), outcome });
    expect(result.uploaded).toBe(false);
    expect(outcome.uploaded).toBeUndefined();
  });

  it("forced maps: the failure names this build's own unkeyed maps as removed, a map it did not emit as left on disk", async () => {
    const { run } = fakeRun();
    const onError = vi.fn();
    await uploadSourcemaps({
      ...base,
      listMapFiles: async () => ['/build/dist/own.js.map', '/build/dist/old.js.map'],
      partitionMaps: unkeyed,
      deleteMapFiles: async () => [],
      ownFiles: ['own.js.map'],
      forcedMaps: true,
      run,
      onError,
    });
    const message = String((onError.mock.calls[0]?.[0] as Error).message);
    expect(message).toMatch(/own\.js\.map/);
    const [removed, left] = message.split('; ');
    expect(removed).toContain('removed from the output');
    expect(removed).toContain('own.js.map');
    expect(removed).not.toContain('old.js.map');
    expect(left).toContain('left on disk');
    expect(left).toContain('old.js.map');
  });

  it('is said to be left on disk when it is', async () => {
    const message = await go({});
    expect(message).toContain('were not uploaded and were left on disk');
  });

  it('is said to be REMOVED when the plugin turned the maps on (the run removes them next)', async () => {
    const message = await go({ forcedMaps: true });
    expect(message).toContain('were not uploaded and are removed from the output');
    expect(message).not.toContain('left on disk');
  });

  it('reports nothing about unuploaded maps with deleteMaps: false (nothing is removed or kept by this step)', async () => {
    const { run } = fakeRun();
    const onError = vi.fn();
    await uploadSourcemaps({ ...base, forcedMaps: true, deleteMaps: false, run, onError });
    expect(onError).not.toHaveBeenCalled();
  });

  it('under failOnError the thrown message agrees with what the run does', async () => {
    const { run } = fakeRun();
    await expect(
      uploadSourcemaps({
        ...base,
        listMapFiles: async () => ['/build/dist/a.js.map'],
        partitionMaps: unkeyed,
        deleteMapFiles: async () => [],
        run,
        failOnError: true,
        forcedMaps: true,
      }),
    ).rejects.toThrow('are removed from the output');
  });
});

describe('uploadSourcemaps', () => {
  it('runs `sourcemaps inject` then `debug-files upload` (in that order) with the right argv', async () => {
    const { run, calls } = fakeRun();
    const deleteMapFiles = vi.fn(async () => [] as string[]);
    await uploadSourcemaps({ ...base, endpoint: 'https://api.test', run, deleteMapFiles });

    expect(calls[0]?.args).toEqual(['sourcemaps', 'inject', '/build/dist']);
    expect(calls[1]?.args).toEqual([
      'debug-files',
      'upload',
      '/build/dist',
      '--type',
      'sourcemaps',
      '--version',
      '1.0.0',
      '--build',
      '7',
      '--allow-empty',
    ]);
    // token + endpoint forwarded to the upload
    expect(calls[1]?.options.token).toBe('tok');
    expect(calls[1]?.options.endpoint).toBe('https://api.test');
  });

  // A build that emitted no maps is a legitimate shape — a package built without them, a framework
  // whose server output has none — not a reason to fail someone's deploy. The CLI exits 10 on it
  // unless told otherwise (bugsee-cli >= 0.7.10).
  it('passes --allow-empty so an output directory with no maps is not an upload failure', async () => {
    const { run, calls } = fakeRun();
    await uploadSourcemaps({ ...base, run, deleteMapFiles: async () => [] });
    expect(calls[1]?.args).toContain('--allow-empty');
  });

  // …unless the caller asked for strictness. `failOnError` is for teams who would rather the build
  // stopped than ship un-symbolicatable crashes, and "this build produced no maps at all" is exactly
  // the misconfiguration they want it to catch.
  it('omits --allow-empty under failOnError, so an empty build still fails loudly', async () => {
    const { run, calls } = fakeRun();
    await uploadSourcemaps({ ...base, failOnError: true, run, deleteMapFiles: async () => [] });
    expect(calls[1]?.args).not.toContain('--allow-empty');
  });

  // Stamping after emit invalidates a hash the HTML already pins, and the browser then refuses the
  // script — measured on webpack 5.111 + webpack-subresource-integrity in Chromium 151: the page
  // loaded and NOTHING ran. Losing symbolication is survivable; shipping a blank page is not.
  describe('Subresource Integrity', () => {
    const sriBase = {
      ...base,
      findSri: async () => [
        { html: '/build/dist/index.html', script: '/build/dist/main.js', integrity: 'sha384-X' },
      ],
    };

    it('refuses to stamp a build whose HTML pins script hashes, and uploads nothing', async () => {
      const { run, calls } = fakeRun();
      const onError = vi.fn();
      const deleteMapFiles = vi.fn(async () => [] as string[]);
      const result = await uploadSourcemaps({ ...sriBase, run, onError, deleteMapFiles });

      expect(calls).toEqual([]); // not even `sourcemaps inject`
      expect(deleteMapFiles).not.toHaveBeenCalled(); // the maps are still the user's only copy
      expect(result).toEqual({ injected: false, uploaded: false, deletedMaps: [] });
      expect(String(onError.mock.calls[0]?.[0])).toContain('Subresource Integrity');
      expect(String(onError.mock.calls[0]?.[0])).toContain('index.html');
    });

    it('counts the other pinned scripts in the message rather than listing them all', async () => {
      const { run } = fakeRun();
      const onError = vi.fn();
      await uploadSourcemaps({
        ...base,
        findSri: async () => [
          { html: '/build/dist/index.html', script: '/build/dist/main.js', integrity: 'sha384-X' },
          {
            html: '/build/dist/index.html',
            script: '/build/dist/vendor.js',
            integrity: 'sha384-X',
          },
          { html: '/build/dist/about.html', script: '/build/dist/about.js', integrity: 'sha384-X' },
        ],
        run,
        onError,
        deleteMapFiles: async () => [],
      });
      expect(String(onError.mock.calls[0]?.[0])).toContain('(and 2 more)');
    });

    it('throws under failOnError instead of warning', async () => {
      const { run } = fakeRun();
      await expect(
        uploadSourcemaps({ ...sriBase, failOnError: true, run, deleteMapFiles: async () => [] }),
      ).rejects.toThrow(/Subresource Integrity/);
    });

    it('proceeds normally when the build has no pinned scripts', async () => {
      const { run, calls } = fakeRun();
      await uploadSourcemaps({
        ...base,
        findSri: async () => [],
        run,
        deleteMapFiles: async () => [],
      });
      expect(calls.map((c) => c.args[0])).toEqual(['sourcemaps', 'debug-files']);
    });

    it('scans the output directory it was given', async () => {
      const { run } = fakeRun();
      const findSri = vi.fn(async () => []);
      await uploadSourcemaps({ ...base, findSri, run, deleteMapFiles: async () => [] });
      expect(findSri).toHaveBeenCalledWith('/build/dist');
    });
  });

  // bugsee-cli 0.7.11 made `upload --dry-run` tolerate a map with no debug-id, which is exactly what
  // a dry run produces: `inject --dry-run` writes nothing, so nothing is keyed. Before that the
  // upload exited 11 and the plugin had to skip step 2 entirely — so the one option documented as the
  // SAFE diagnostic never exercised the upload path at all.
  describe('dry run', () => {
    it('runs the upload too, so the preview covers the whole flow', async () => {
      const { run, calls } = fakeRun();
      const deleteMapFiles = vi.fn(async () => [] as string[]);
      const result = await uploadSourcemaps({ ...base, dryRun: true, run, deleteMapFiles });

      expect(calls.map((c) => c.args.slice(0, 2))).toEqual([
        ['sourcemaps', 'inject'],
        ['debug-files', 'upload'],
      ]);
      expect(calls[0]?.args).toContain('--dry-run');
      expect(calls[1]?.args).toContain('--dry-run');
      // Still nothing uploaded and nothing deleted: a dry run must not touch the build.
      expect(result).toEqual({ injected: true, uploaded: false, deletedMaps: [] });
      expect(deleteMapFiles).not.toHaveBeenCalled();
    });

    it('reports a dry-run failure the same way as a real one', async () => {
      const onError = vi.fn();
      const run = vi.fn(async (args: string[]) => {
        if (args[0] === 'debug-files') throw new Error('upload preview failed');
        return { code: 0, stdout: '', stderr: '' };
      });
      const result = await uploadSourcemaps({
        ...base,
        dryRun: true,
        run,
        deleteMapFiles: async () => [],
      });
      expect(result.uploaded).toBe(false);
      expect(String(onError.mock.calls[0]?.[0] ?? '')).toBe('');
      expect(result.injected).toBe(false);
    });
  });

  // `--strip-sources-content` (bugsee-cli 0.7.11): a map's `sourcesContent` is the customer's source
  // verbatim, and it rides into the upload. Opt-in, because stripping it costs the source snippet
  // beside a symbolicated frame.
  describe('stripSourcesContent', () => {
    it('is off by default', async () => {
      const { run, calls } = fakeRun();
      await uploadSourcemaps({ ...base, run, deleteMapFiles: async () => [] });
      expect(calls[1]?.args).not.toContain('--strip-sources-content');
    });

    it('passes the flag when asked', async () => {
      const { run, calls } = fakeRun();
      await uploadSourcemaps({
        ...base,
        stripSourcesContent: true,
        run,
        deleteMapFiles: async () => [],
      });
      expect(calls[1]?.args).toContain('--strip-sources-content');
    });
  });

  it('deletes the .map files after upload by default and returns them', async () => {
    const { run } = fakeRun();
    const order: string[] = [];
    const runOrdered = vi.fn(async (args: string[]) => {
      order.push(args[0] as string);
      return { code: 0, stdout: '', stderr: '' };
    });
    const deleteMapFiles = vi.fn(async () => {
      order.push('delete');
      return ['/build/dist/app.js.map'];
    });
    const result = await uploadSourcemaps({
      ...base,
      run: runOrdered,
      deleteMapFiles,
      partitionMaps: allKeyed,
      listMapFiles: async () => ['/build/dist/app.js.map'],
    });
    // Only the maps that existed when the upload started (the snapshot) may be deleted.
    expect(deleteMapFiles).toHaveBeenCalledWith('/build/dist', ['/build/dist/app.js.map']);
    expect(result.deletedMaps).toEqual(['/build/dist/app.js.map']);
    expect(order).toEqual(['sourcemaps', 'debug-files', 'delete']); // delete is last
    void run;
  });

  it('does NOT delete when deleteMaps is false', async () => {
    const { run } = fakeRun();
    const deleteMapFiles = vi.fn(async () => ['x']);
    const result = await uploadSourcemaps({ ...base, run, deleteMapFiles, deleteMaps: false });
    expect(deleteMapFiles).not.toHaveBeenCalled();
    expect(result.deletedMaps).toEqual([]);
  });

  it('dry-run: both commands run dry, and nothing is deleted', async () => {
    // Twice-revised, and the history is the point. It first asserted `--dry-run` reached BOTH commands
    // while the CLI could not survive that (v0.7.2: `inject --dry-run` writes nothing, so every map is
    // un-keyed and `upload --dry-run` exits 11) — it pinned a defect. Then it asserted the workaround,
    // skipping the upload, which meant the safe diagnostic never exercised the upload path. bugsee-cli
    // 0.7.11 made `upload --dry-run` report an un-keyed map instead of failing, so both commands run
    // again — this time because the CLI actually supports it.
    const { run, calls } = fakeRun();
    const deleteMapFiles = vi.fn(async () => ['x']);
    const result = await uploadSourcemaps({ ...base, run, deleteMapFiles, dryRun: true });
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.args.includes('--dry-run'))).toBe(true);
    expect(calls.map((c) => c.args.slice(0, 2))).toEqual([
      ['sourcemaps', 'inject'],
      ['debug-files', 'upload'],
    ]);
    // Nothing was uploaded, so nothing justifies deleting the only copy of the user's maps.
    expect(deleteMapFiles).not.toHaveBeenCalled();
    expect(result).toMatchObject({ injected: true, uploaded: false, deletedMaps: [] });
  });

  it('throws when appToken is missing', async () => {
    const { run } = fakeRun();
    await expect(
      uploadSourcemaps({ ...base, appToken: '', run, deleteMapFiles: async () => [] }),
    ).rejects.toThrow(/appToken/);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('defaultDeleteMapFiles', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bugsee-del-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('unlinks every .map (recursively), leaves other files, returns the deleted paths', async () => {
    await writeFile(join(dir, 'app.js'), 'x');
    await writeFile(join(dir, 'app.js.map'), '{}');
    const sub = join(dir, 'chunks');
    await mkdir(sub);
    await writeFile(join(sub, 'vendor.mjs.map'), '{}');
    await writeFile(join(sub, 'vendor.mjs'), 'y');

    const deleted = await defaultDeleteMapFiles(dir);

    expect(deleted.map((p) => p.split('/').pop()).sort()).toEqual(['app.js.map', 'vendor.mjs.map']);
    // the .js files remain, the .map files are gone
    expect((await readdir(dir)).sort()).toEqual(['app.js', 'chunks']);
    expect(await readdir(sub)).toEqual(['vendor.mjs']);
  });

  it('returns an empty list when there are no maps', async () => {
    await writeFile(join(dir, 'app.js'), 'x');
    expect(await defaultDeleteMapFiles(dir)).toEqual([]);
  });

  it('with `only`, deletes just those maps and tolerates one already gone', async () => {
    const a = join(dir, 'a.js.map');
    const b = join(dir, 'b.js.map');
    await writeFile(a, '{}');
    await writeFile(b, '{}');
    const deleted = await defaultDeleteMapFiles(dir, [a, join(dir, 'gone.js.map')]);
    expect(deleted).toEqual([a]);
    expect(await readdir(dir)).toEqual(['b.js.map']);
  });

  it('rethrows an unlink failure that is not ENOENT', async () => {
    // A directory named like a map: unlink fails with EISDIR/EPERM, not ENOENT.
    const notAFile = join(dir, 'x.map');
    await mkdir(notAFile);
    await expect(defaultDeleteMapFiles(dir, [notAFile])).rejects.toThrow();
  });
});

describe('deletes only the maps that existed when the upload started', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bugsee-snap-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('a map another build writes while the upload is in flight survives', async () => {
    await writeFile(
      join(dir, 'first.js.map'),
      '{"debugId":"b039c7fb-d958-5fe6-b76f-136179e9a728"}',
    );
    const run = vi.fn(async (args: string[]): Promise<SpawnResult> => {
      if (args[0] === 'debug-files') {
        // The upload is in flight: a second build into the same directory writes its map now.
        await writeFile(join(dir, 'second.js.map'), '{}');
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    const result = await uploadSourcemaps({ ...base, outDir: dir, run, listMapFiles });
    expect(result.deletedMaps.map((p) => p.split('/').pop())).toEqual(['first.js.map']);
    expect(await readdir(dir)).toEqual(['second.js.map']);
  });
});

// WAVE 7 — a telemetry side effect must not harm the user's build.
//
// All four defects below share that shape, and together they mean the plugin could delete a developer's
// files, break a production deploy, or hang CI — for a source-map upload.
describe('the plugin cannot harm the build', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'bugsee-harm-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const write = async (rel: string): Promise<string> => {
    const full = join(root, rel);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, 'x');
    return full;
  };

  describe('recursive *.map deletion in the working tree', () => {
    it('never descends into node_modules', async () => {
      // A relative `output.file` resolves the out dir to '.', so the walk starts at the project root.
      // `path.dirname('bundle.js') === '.'` — an entirely ordinary Rollup library config.
      await write('node_modules/left-pad/index.js.map');
      await write('bundle.js.map');
      const deleted = await defaultDeleteMapFiles(root);
      expect(deleted.map((p) => p.slice(root.length + 1))).toEqual(['bundle.js.map']);
    });

    it('never deletes AUTHORED maps under src/', async () => {
      await write('src/authored.ts.map');
      await write('dist/app.js.map');
      const deleted = await defaultDeleteMapFiles(root);
      expect(deleted.map((p) => p.slice(root.length + 1))).toEqual([join('dist', 'app.js.map')]);
    });

    it('is bounded in depth rather than walking an arbitrary tree', async () => {
      // No depth limit meant a stray out-dir could walk an entire disk. Build output is shallow.
      await write('a/b/c/d/e/f/g/h/deep.js.map');
      const deleted = await defaultDeleteMapFiles(root);
      expect(deleted).toEqual([]);
    });

    it('still deletes real build maps — the canary', async () => {
      // Without this, "deletes nothing dangerous" is satisfied by deleting nothing at all.
      await write('assets/app.js.map');
      await write('chunk-abc.js.map');
      const deleted = await defaultDeleteMapFiles(root);
      expect(deleted).toHaveLength(2);
    });
  });

  describe('dryRun aborted the build', () => {
    it('previews the whole flow, and claims no upload', async () => {
      // The original defect: measured against the real bugsee-cli v0.7.2, `sourcemaps inject --dry-run`
      // wrote nothing, so no map carried a debug_id, and `debug-files upload --dry-run` exited 11 —
      // aborting the build from the option documented as the SAFE diagnostic. The first fix skipped the
      // upload step; bugsee-cli 0.7.11 fixed it properly (an un-keyed map is reported, not fatal), so the
      // preview covers both commands again. What must never come back is a dry run that claims an upload,
      // or one that deletes the maps.
      const calls: string[][] = [];
      const run = vi.fn(async (args: string[]) => {
        calls.push(args);
        return { code: 0, stdout: '', stderr: '' };
      });
      const result = await uploadSourcemaps({
        outDir: root,
        appToken: 'tok',
        appVersion: '1.0.0',
        appBuild: '7',
        dryRun: true,
        run: run as never,
      });
      expect(calls.map((c) => c.slice(0, 2))).toEqual([
        ['sourcemaps', 'inject'],
        ['debug-files', 'upload'],
      ]);
      expect(calls.every((c) => c.includes('--dry-run'))).toBe(true);
      expect(result.uploaded).toBe(false);
      expect(result.deletedMaps).toEqual([]);
    });
  });

  describe('a CLI failure aborted the build', () => {
    const failing = vi.fn(async () => {
      throw new Error('bugsee-cli exited 20');
    });

    it('does not reject by default — the build survives a failed upload', async () => {
      const onError = vi.fn();
      const result = await uploadSourcemaps({
        outDir: root,
        appToken: 'tok',
        appVersion: '1',
        appBuild: '1',
        run: failing as never,
        onError,
      });
      expect(result.uploaded).toBe(false);
      expect(onError).toHaveBeenCalled(); // reported, never swallowed
    });

    it('does not delete the maps when the upload failed', async () => {
      // Deleting after a failed upload destroys the only copy of the mapping — the maps are gone AND the
      // symbols were never delivered.
      await write('app.js.map');
      const result = await uploadSourcemaps({
        outDir: root,
        appToken: 'tok',
        appVersion: '1',
        appBuild: '1',
        run: failing as never,
      });
      expect(result.deletedMaps).toEqual([]);
      expect((await readdir(root)).length).toBe(1);
    });

    it('CAN be made strict, for a team that wants the build to fail', async () => {
      await expect(
        uploadSourcemaps({
          outDir: root,
          appToken: 'tok',
          appVersion: '1',
          appBuild: '1',
          run: failing as never,
          failOnError: true,
        }),
      ).rejects.toThrow();
    });

    it('still reports success on a clean run — the canary', async () => {
      const ok = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
      const result = await uploadSourcemaps({
        outDir: root,
        appToken: 'tok',
        appVersion: '1',
        appBuild: '1',
        run: ok as never,
      });
      expect(result).toMatchObject({ injected: true, uploaded: true });
    });
  });
});

// The three gaps below all made the *default* behaviour untested: the walk's exclusions, its exact depth
// boundary, and the failure sink a user without an `onError` actually gets.
describe('defaultDeleteMapFiles — exclusions and bounds (defaults, not injected)', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'bugsee-walk-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const write = async (rel: string): Promise<void> => {
    const full = join(root, rel);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, 'x');
  };
  const rel = (paths: string[]): string[] => paths.map((p) => p.slice(root.length + 1)).sort();

  it('never descends into a TEST directory (test / tests / __tests__)', async () => {
    // Fixture maps under a test directory are authored files, not build output — deleting them is the
    // same unrecoverable working-tree loss as deleting src/.
    await write(join('test', 'fixture.js.map'));
    await write(join('tests', 'fixture.js.map'));
    await write(join('__tests__', 'fixture.js.map'));
    await write('app.js.map');
    expect(rel(await defaultDeleteMapFiles(root))).toEqual(['app.js.map']);
  });

  it('never descends into ANY dot-directory, not only the ones named in the list', async () => {
    // `.vercel` / `.output` / `.turbo` are not in NEVER_WALK; the leading-dot rule is what covers them,
    // and every tool that appears next year.
    await write(join('.vercel', 'output', 'fn.js.map'));
    await write(join('.turbo', 'cache.js.map'));
    await write('app.js.map');
    expect(rel(await defaultDeleteMapFiles(root))).toEqual(['app.js.map']);
  });

  it('deletes at the deepest ALLOWED level and stops one level further (the exact boundary)', async () => {
    // MAX_DELETE_DEPTH is 6: six directory levels below the out dir are still build output, the seventh
    // is treated as a mis-resolved root. Pinning both sides keeps the limit from drifting silently.
    await write(join('a', 'b', 'c', 'd', 'e', 'f', 'at-limit.js.map'));
    await write(join('a', 'b', 'c', 'd', 'e', 'f', 'g', 'past-limit.js.map'));
    expect(rel(await defaultDeleteMapFiles(root))).toEqual([
      join('a', 'b', 'c', 'd', 'e', 'f', 'at-limit.js.map'),
    ]);
  });

  it('leaves non-.map files alone even when they merely CONTAIN ".map"', async () => {
    await write('sourcemap.js');
    await write('app.map.js');
    await write('app.js.map');
    expect(rel(await defaultDeleteMapFiles(root))).toEqual(['app.js.map']);
    expect((await readdir(root)).sort()).toEqual(['app.map.js', 'sourcemap.js']);
  });
});

describe('the DEFAULT failure sink (no onError supplied)', () => {
  it('warns on the console, naming the plugin and the error', async () => {
    // Without an injected `onError` this is the only thing a user sees. A silent failure here is a
    // source-map pipeline that does nothing, forever, with no signal at all.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const result = await uploadSourcemaps({
        ...base,
        run: vi.fn(async () => {
          throw new Error('bugsee-cli exited 20');
        }) as never,
      });
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0]?.[0]);
      expect(message).toContain('[bugsee]');
      expect(message).toContain('bugsee-cli exited 20');
      // and the result must not claim the inject/upload happened
      expect(result).toEqual({ injected: false, uploaded: false, deletedMaps: [] });
    } finally {
      warn.mockRestore();
    }
  });

  it('reports injected:false even when it was the UPLOAD (step 2) that failed', async () => {
    // `injected` is what tells a caller whether the built files were rewritten. Claiming true after a
    // contained failure would make a later "already injected" decision wrong.
    const run = vi.fn(async (args: string[]) => {
      if (args[0] === 'debug-files') throw new Error('upload failed');
      return { code: 0, stdout: '', stderr: '' };
    });
    const onError = vi.fn();
    const result = await uploadSourcemaps({ ...base, run: run as never, onError });
    expect(result).toEqual({ injected: false, uploaded: false, deletedMaps: [] });
    expect(onError).toHaveBeenCalledOnce();
  });
});

describe('uploadSourcemaps — VCS metadata passthrough', () => {
  const vcs = { commit_sha: 'a'.repeat(40), branch: 'main' };

  it('echoes the supplied VCS metadata on a successful run', async () => {
    const { run } = fakeRun();
    const result = await uploadSourcemaps({
      ...base,
      run,
      deleteMapFiles: async () => [],
      vcs,
    });
    expect(result.vcs).toEqual(vcs);
  });

  it('echoes it on a DRY run too — this is the diagnostic that shows what was captured', async () => {
    const { run } = fakeRun();
    const result = await uploadSourcemaps({ ...base, run, dryRun: true, vcs });
    expect(result.vcs).toEqual(vcs);
  });

  it('echoes it on the CONTAINED-FAILURE path, so a failed upload still reports what it had', async () => {
    const run = vi.fn(async () => {
      throw new Error('cli failed');
    });
    const result = await uploadSourcemaps({
      ...base,
      run: run as never,
      onError: () => undefined,
      vcs,
    });
    expect(result.uploaded).toBe(false);
    expect(result.vcs).toEqual(vcs);
  });

  it('omits `vcs` from the result when none was supplied', async () => {
    const { run } = fakeRun();
    const result = await uploadSourcemaps({ ...base, run, deleteMapFiles: async () => [] });
    expect('vcs' in result).toBe(false);
  });
});

// The in-build path (stamp-assets.ts): the bundles were stamped INSIDE the compilation, before any SRI
// plugin took its hashes, so nothing is rewritten after emit and there is nothing for the refusal to
// protect. What remains to check is whether some plugin hashed BEFORE the stamp.
describe('uploadSourcemaps — already stamped in the build', () => {
  it('skips inject and the SRI refusal, and still uploads', async () => {
    const { run, calls } = fakeRun();
    const findSri = vi.fn(async () => [
      { html: '/build/dist/index.html', script: '/build/dist/main.js', integrity: 'sha384-X' },
    ]);
    const result = await uploadSourcemaps({
      ...base,
      run,
      preStamped: true,
      findSri,
      verifySri: async () => [],
      deleteMapFiles: async () => [],
      listUploadMaps: async () => ['/build/dist/main.js.map'],
      partitionMaps: allKeyed,
    });

    // A pinned build is exactly what this path exists to support — refusing it would undo the fix.
    expect(findSri).not.toHaveBeenCalled();
    expect(calls.map((c) => c.args.slice(0, 2))).toEqual([['debug-files', 'upload']]);
    expect(result).toMatchObject({ injected: true, uploaded: true });
  });

  it('checks that every pinned script still matches its hash', async () => {
    const verifySri = vi.fn(async () => []);
    await uploadSourcemaps({
      ...base,
      run: fakeRun().run,
      preStamped: true,
      verifySri,
      deleteMapFiles: async () => [],
    });
    expect(verifySri).toHaveBeenCalledWith('/build/dist');
  });

  it('reports a page that will not load, naming the script, and still uploads the maps', async () => {
    const { run, calls } = fakeRun();
    const onError = vi.fn();
    const result = await uploadSourcemaps({
      ...base,
      run,
      preStamped: true,
      onError,
      verifySri: async () => [
        { html: '/build/dist/index.html', script: '/build/dist/main.js', integrity: 'sha384-X' },
      ],
      deleteMapFiles: async () => [],
      listUploadMaps: async () => ['/build/dist/main.js.map'],
      partitionMaps: allKeyed,
    });

    expect(onError).toHaveBeenCalledOnce();
    const message = String(onError.mock.calls[0]?.[0]);
    expect(message).toMatch(/\/build\/dist\/main\.js/);
    expect(message).toMatch(/will not run|refuse/i);
    // The maps are still correct and still worth having; the failure is the PAGE, not them.
    expect(calls.map((c) => c.args[0])).toEqual(['debug-files']);
    expect(result).toMatchObject({ uploaded: true });
  });

  it('does not claim the upload was skipped when it reports a broken page by default', async () => {
    // The default contained-failure wording is "source-map upload skipped", which would be false
    // here: the upload goes ahead.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await uploadSourcemaps({
        ...base,
        run: fakeRun().run,
        preStamped: true,
        verifySri: async () => [
          { html: '/build/dist/index.html', script: '/build/dist/main.js', integrity: 'sha384-X' },
        ],
        deleteMapFiles: async () => [],
      });
      expect(warn).toHaveBeenCalledOnce();
      const text = String(warn.mock.calls[0]?.[0]);
      expect(text).toMatch(/^\[bugsee\] /);
      expect(text).not.toMatch(/skipped/);
    } finally {
      warn.mockRestore();
    }
  });

  it('fails the build over it under failOnError, before uploading', async () => {
    const { run, calls } = fakeRun();
    await expect(
      uploadSourcemaps({
        ...base,
        run,
        preStamped: true,
        failOnError: true,
        verifySri: async () => [
          { html: '/build/dist/index.html', script: '/build/dist/main.js', integrity: 'sha384-X' },
        ],
      }),
    ).rejects.toThrow(/main\.js/);
    expect(calls).toEqual([]);
  });

  it('does not verify on the post-emit path, where the refusal already protects the page', async () => {
    const verifySri = vi.fn(async () => []);
    await uploadSourcemaps({
      ...base,
      run: fakeRun().run,
      verifySri,
      findSri: async () => [],
      deleteMapFiles: async () => [],
    });
    expect(verifySri).not.toHaveBeenCalled();
  });
});

describe('the delete snapshot fails CLOSED', () => {
  const failingList = async (): Promise<string[]> => {
    throw new Error('EACCES: cannot list');
  };

  it('if the maps cannot be listed, nothing is deleted and the problem is reported', async () => {
    const { run } = fakeRun();
    const deleteMapFiles = vi.fn(async () => ['x']);
    const onError = vi.fn();
    const result = await uploadSourcemaps({
      ...base,
      run,
      deleteMapFiles,
      onError,
      listMapFiles: failingList,
    });
    expect(deleteMapFiles).not.toHaveBeenCalled();
    expect(result).toMatchObject({ uploaded: true, deletedMaps: [] });
    expect(String(onError.mock.calls[0]?.[0])).toContain('none were deleted');
    expect(String(onError.mock.calls[0]?.[0])).toContain('EACCES');
  });

  it('under failOnError it throws instead', async () => {
    const { run } = fakeRun();
    const deleteMapFiles = vi.fn(async () => ['x']);
    await expect(
      uploadSourcemaps({
        ...base,
        failOnError: true,
        run,
        deleteMapFiles,
        listMapFiles: failingList,
      }),
    ).rejects.toThrow('none were deleted');
    expect(deleteMapFiles).not.toHaveBeenCalled();
  });

  it('is not even attempted when nothing will be deleted (deleteMaps false, or a dry run)', async () => {
    const { run } = fakeRun();
    const list = vi.fn(failingList);
    await uploadSourcemaps({ ...base, run, deleteMaps: false, listMapFiles: list });
    await uploadSourcemaps({ ...base, run, dryRun: true, listMapFiles: list });
    expect(list).not.toHaveBeenCalled();
  });
});

describe("a run over the build's own files", () => {
  const scripts = ['/b/a.js', '/b/b.mjs'];
  const maps = ['/b/a.js.map', '/b/b.mjs.map'];

  it('hands the CLI exactly those paths (never the directory), and deletes exactly those maps', async () => {
    const { run, calls } = fakeRun();
    const deleteMapFiles = vi.fn(async (_d: string, only?: readonly string[]) => [...(only ?? [])]);
    const list = vi.fn(async () => ['/b/foreign.js.map']);
    const result = await uploadSourcemaps({
      ...base,
      outDir: '/b',
      files: { scripts, maps },
      run,
      deleteMapFiles,
      partitionMaps: allKeyed,
      listMapFiles: list,
    });
    expect(calls[0]?.args).toEqual(['sourcemaps', 'inject', ...scripts, ...maps]);
    expect(calls[1]?.args.slice(0, 4)).toEqual(['debug-files', 'upload', ...maps]);
    expect(calls[1]?.args).not.toContain('/b');
    expect(deleteMapFiles).toHaveBeenCalledWith('/b', maps);
    expect(result.deletedMaps).toEqual(maps);
    expect(list).not.toHaveBeenCalled();
  });

  it('stylesheet maps are never given to the CLI but are deleted with the rest after the upload', async () => {
    const { run, calls } = fakeRun();
    const deleteMapFiles = vi.fn(async (_d: string, only?: readonly string[]) => [...(only ?? [])]);
    const css = ['/b/a.css.map'];
    await uploadSourcemaps({
      ...base,
      outDir: '/b',
      files: { scripts, maps, stylesheetMaps: css },
      run,
      deleteMapFiles,
      partitionMaps: allKeyed,
    });
    expect(calls.flatMap((c) => c.args)).not.toContain('/b/a.css.map');
    expect(deleteMapFiles).toHaveBeenCalledWith('/b', [...maps, ...css]);
  });

  it('batches paths per CLI call, and deletes only after every batch uploaded', async () => {
    const many = Array.from({ length: 450 }, (_, i) => `/b/c${i}.js`);
    const manyMaps = many.map((f) => `${f}.map`);
    const { run, calls } = fakeRun();
    const deleteMapFiles = vi.fn(async (_d: string, only?: readonly string[]) => [...(only ?? [])]);
    await uploadSourcemaps({
      ...base,
      files: { scripts: many, maps: manyMaps },
      run,
      deleteMapFiles,
    });
    const injects = calls.filter((c) => c.args[1] === 'inject');
    const uploads = calls.filter((c) => c.args[0] === 'debug-files');
    expect(injects).toHaveLength(5); // 900 paths / 200
    expect(uploads).toHaveLength(3); // 450 maps / 200
    expect(injects.every((c) => c.args.length - 2 <= MAX_PATHS_PER_CALL)).toBe(true);
    expect(uploads.flatMap((c) => c.args.filter((a) => a.endsWith('.map')))).toEqual(manyMaps);
    expect(deleteMapFiles).toHaveBeenCalledTimes(1);
  });

  it('deletes nothing when a batch fails to upload', async () => {
    const { calls } = fakeRun();
    let uploads = 0;
    const run = vi.fn(async (args: string[]): Promise<SpawnResult> => {
      calls.push({ args, options: {} });
      if (args[0] === 'debug-files' && ++uploads === 2) {
        throw new Error('network down');
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    const manyMaps = Array.from({ length: 300 }, (_, i) => `/b/c${i}.js.map`);
    const deleteMapFiles = vi.fn(async () => ['x']);
    const onError = vi.fn();
    await uploadSourcemaps({
      ...base,
      files: { scripts: [], maps: manyMaps },
      run,
      deleteMapFiles,
      onError,
    });
    expect(deleteMapFiles).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

// A build whose only copies of its script hashes are in its HTML (Angular's esbuild builder) can be stamped
// after emit, if the hashes are then re-written to match: inject runs with `--allow-sri`, the pages are
// re-sealed, and the result is verified. The guard that refuses a hashed build stays for every other caller.
/** Clean before the stamp (first call), reports `pins` afterwards. */
const afterStamp = (pins: { html: string; script: string; integrity: string }[]) => {
  let calls = 0;
  return async () => (calls++ === 0 ? [] : pins);
};

describe('uploadSourcemaps with resealSri', () => {
  const pin = {
    html: '/build/dist/index.html',
    script: '/build/dist/main.js',
    integrity: 'sha384-OLD',
  };
  const digests = new Map([['/build/dist/main.js', { sha256: 'a', sha384: 'b', sha512: 'c' }]]);
  const sealed = (over: Record<string, unknown> = {}) => ({
    ...base,
    resealSri: true,
    findSri: async () => [pin],
    snapshotDigests: async () => digests,
    reseal: vi.fn(async () => ({ files: ['/build/dist/index.html'] })),
    verifySri: async () => [],
    deleteMapFiles: async () => [] as string[],
    ...over,
  });

  it('does not refuse a hashed build: inject runs with --allow-sri, then upload', async () => {
    const { run, calls } = fakeRun();
    const result = await uploadSourcemaps({ ...sealed(), run });
    expect(calls.map((c) => c.args[0])).toEqual(['sourcemaps', 'debug-files']);
    expect(calls[0]?.args).toEqual(['sourcemaps', 'inject', '/build/dist', '--allow-sri']);
    expect(result.injected).toBe(true);
    expect(result.uploaded).toBe(true);
  });

  it('re-seals with the digests taken BEFORE the inject, over the output directory by default', async () => {
    const order: string[] = [];
    const run = vi.fn(async (args: string[]): Promise<SpawnResult> => {
      order.push(args[0] ?? '');
      return { code: 0, stdout: '', stderr: '' };
    });
    const reseal = vi.fn(async () => {
      order.push('reseal');
      return { files: [] };
    });
    const snapshotDigests = vi.fn(async (_dirs: readonly string[]) => {
      order.push('snapshot');
      return digests;
    });
    await uploadSourcemaps({ ...sealed({ reseal, snapshotDigests }), run });
    expect(order).toEqual(['snapshot', 'sourcemaps', 'reseal', 'debug-files']);
    expect(snapshotDigests).toHaveBeenCalledWith(['/build/dist']);
    expect(reseal).toHaveBeenCalledWith(digests, ['/build/dist']);
  });

  it('snapshots the digests of the output directory AND the other re-seal directories (a re-sealed server module is itself pinned)', async () => {
    const { run } = fakeRun();
    const snapshotDigests = vi.fn(async (_dirs: readonly string[]) => digests);
    await uploadSourcemaps({
      ...sealed({ snapshotDigests, resealDirs: ['/build/dist', '/build/server'] }),
      run,
    });
    expect(snapshotDigests).toHaveBeenCalledWith(['/build/dist', '/build/server']);
  });

  it('re-seals over resealDirs when given (the SSR server modules that embed the page)', async () => {
    const { run } = fakeRun();
    const reseal = vi.fn(async () => ({ files: [] }));
    await uploadSourcemaps({
      ...sealed({ reseal, resealDirs: ['/build/dist', '/build/server'] }),
      run,
    });
    expect(reseal).toHaveBeenCalledWith(digests, ['/build/dist', '/build/server']);
  });

  it('passes --allow-sri to every batch of a file run', async () => {
    const { run, calls } = fakeRun();
    await uploadSourcemaps({
      ...sealed({
        files: { scripts: ['/build/dist/main.js'], maps: ['/build/dist/main.js.map'] },
      }),
      run,
    });
    expect(calls[0]?.args).toEqual([
      'sourcemaps',
      'inject',
      '/build/dist/main.js',
      '/build/dist/main.js.map',
      '--allow-sri',
    ]);
  });

  it('reports a page that still does not verify, restores, and uploads nothing', async () => {
    const { run, calls } = fakeRun();
    const onError = vi.fn();
    await uploadSourcemaps({ ...sealed({ verifySri: afterStamp([pin]) }), run, onError });
    expect(String(onError.mock.calls[0]?.[0])).toContain('index.html');
    expect(String(onError.mock.calls[0]?.[0])).toContain('main.js');
    expect(calls.map((c) => c.args[0])).not.toContain('debug-files');
  });

  it('throws under failOnError when a page still does not verify', async () => {
    const { run } = fakeRun();
    await expect(
      uploadSourcemaps({
        ...sealed({ verifySri: afterStamp([pin, pin]) }),
        run,
        failOnError: true,
      }),
    ).rejects.toThrow(/\(and 1 more\)/);
  });

  it('does not re-seal on a dry run: nothing was written', async () => {
    const { run, calls } = fakeRun();
    const reseal = vi.fn(async () => ({ files: [] }));
    const snapshotDigests = vi.fn(async () => digests);
    await uploadSourcemaps({ ...sealed({ reseal, snapshotDigests }), run, dryRun: true });
    expect(reseal).not.toHaveBeenCalled();
    expect(snapshotDigests).not.toHaveBeenCalled();
    expect(calls[0]?.args).toEqual([
      'sourcemaps',
      'inject',
      '/build/dist',
      '--dry-run',
      '--allow-sri',
    ]);
  });

  // The CLI's own SRI refusal is the safety net for pins OUR scanner cannot resolve (a scheme-less //host, a root-relative
  // path under --base-href/--deploy-url): --allow-sri is passed only when a re-seal will actually happen.
  it('leaves the CLI refusal ON when resealSri is set but nothing pins a hash and no manifest exists', async () => {
    const { run, calls } = fakeRun();
    await uploadSourcemaps({
      ...sealed({ findSri: async () => [], hasServiceWorker: async () => false }),
      run,
    });
    expect(calls[0]?.args).toEqual(['sourcemaps', 'inject', '/build/dist']);
  });

  it('leaves it on for every batch of a file run too', async () => {
    const { run, calls } = fakeRun();
    await uploadSourcemaps({
      ...sealed({
        findSri: async () => [],
        hasServiceWorker: async () => false,
        files: { scripts: ['/build/dist/main.js'], maps: ['/build/dist/main.js.map'] },
      }),
      run,
    });
    expect(calls[0]?.args).not.toContain('--allow-sri');
  });

  it('passes it when only a service worker manifest needs the re-seal', async () => {
    const { run, calls } = fakeRun();
    await uploadSourcemaps({
      ...sealed({ findSri: async () => [], hasServiceWorker: async () => true }),
      run,
    });
    expect(calls[0]?.args).toContain('--allow-sri');
  });

  it('passes it when a server module holds a digest', async () => {
    const { run, calls } = fakeRun();
    await uploadSourcemaps({
      ...sealed({
        findSri: async () => [],
        hasServiceWorker: async () => false,
        resealDirs: ['/build/dist', '/build/server'],
        hasDigestTokens: async () => true,
      }),
      run,
    });
    expect(calls[0]?.args).toContain('--allow-sri');
  });

  it('adds no flag at all when resealSri is off (the refusal path is unchanged)', async () => {
    const { run, calls } = fakeRun();
    await uploadSourcemaps({
      ...base,
      findSri: async () => [],
      run,
      deleteMapFiles: async () => [],
    });
    expect(calls[0]?.args).toEqual(['sourcemaps', 'inject', '/build/dist']);
  });
});
