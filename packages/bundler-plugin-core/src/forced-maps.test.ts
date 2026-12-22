import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DiscardForcedMapsOptions, discardForcedMaps } from './forced-maps';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bugsee-forced-'));
  mkdirSync(join(dir, 'assets'));
  mkdirSync(join(dir, 'node_modules'));
  for (const f of [
    'assets/a.js.map',
    'assets/b.js.map',
    'assets/a.css.map',
    'node_modules/v.js.map',
  ]) {
    writeFileSync(join(dir, f), '{}');
  }
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (extra: Partial<DiscardForcedMapsOptions> = {}) => {
  const notices: string[] = [];
  const errors: unknown[] = [];
  const result = discardForcedMaps({
    outDir: dir,
    uploaded: false,
    deleteMaps: true,
    dryRun: false,
    failOnError: false,
    notice: (m) => notices.push(m),
    onError: (e) => errors.push(e),
    ...extra,
  });
  return { result, notices, errors };
};

describe('discardForcedMaps', () => {
  it('removes every map of the output and warns that the build is not symbolicated when the upload failed', async () => {
    const { result, notices } = run();
    const removed = await result;
    expect(removed.sort()).toEqual([
      join(dir, 'assets/a.css.map'),
      join(dir, 'assets/a.js.map'),
      join(dir, 'assets/b.js.map'),
    ]);
    expect(existsSync(join(dir, 'assets/a.js.map'))).toBe(false);
    expect(existsSync(join(dir, 'node_modules/v.js.map'))).toBe(true); // a fenced directory is never this build's
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("won't be symbolicated");
    expect(notices[0]).toContain('were not uploaded and have been removed');
  });

  it('removes only what the build emitted when it names its files (a sibling output / stale map stays)', async () => {
    const { result } = run({ ownFiles: ['assets/a.js.map'] });
    expect(await result).toEqual([join(dir, 'assets/a.js.map')]);
    expect(existsSync(join(dir, 'assets/b.js.map'))).toBe(true);
  });

  it('removes exactly the caller-named files, stylesheet maps included', async () => {
    const maps = [join(dir, 'assets/a.js.map')];
    const stylesheetMaps = [join(dir, 'assets/a.css.map')];
    const { result } = run({ files: { maps, stylesheetMaps } });
    expect((await result).sort()).toEqual([...stylesheetMaps, ...maps].sort());
    expect(existsSync(join(dir, 'assets/b.js.map'))).toBe(true);
  });

  it('removes the stray maps a caller names (and warns, after a confirmed upload too: nothing uploaded them)', async () => {
    const stray = join(dir, 'assets/b.js.map');
    const { result, notices } = run({ uploaded: true, files: { maps: [], strayMaps: [stray] } });
    expect(await result).toEqual([stray]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('some source maps were not uploaded');
  });

  it('accepts a files list without stylesheet maps', async () => {
    const { result } = run({ files: { maps: [join(dir, 'assets/b.js.map')] } });
    expect(await result).toEqual([join(dir, 'assets/b.js.map')]);
  });

  it('after a confirmed upload it sweeps what is left (a map the upload did not take) and says so', async () => {
    const { result, notices } = run({ uploaded: true });
    expect((await result).length).toBe(3);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('some source maps were not uploaded');
  });

  it('a build whose only maps are stylesheet maps is not warned about (no stack traces)', async () => {
    const { result, notices } = run({
      files: { maps: [], stylesheetMaps: [join(dir, 'assets/a.css.map')] },
    });
    expect(await result).toEqual([join(dir, 'assets/a.css.map')]);
    expect(notices).toEqual([]);
  });

  it('says nothing when the upload deleted every map already', async () => {
    rmSync(join(dir, 'assets'), { recursive: true });
    const { result, notices } = run();
    expect(await result).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('tolerates a map that vanished between the listing and the removal', async () => {
    const { result, errors } = run({
      list: async () => [join(dir, 'assets/gone.js.map')],
    });
    expect(await result).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('removes nothing on a dry run, and says the maps stay', async () => {
    const { result, notices } = run({ dryRun: true });
    expect(await result).toEqual([]);
    expect(existsSync(join(dir, 'assets/a.js.map'))).toBe(true);
    expect(notices[0]).toContain('dry run');
  });

  it('removes nothing with deleteMaps: false, and says the maps stay', async () => {
    const { result, notices } = run({ deleteMaps: false });
    expect(await result).toEqual([]);
    expect(existsSync(join(dir, 'assets/a.js.map'))).toBe(true);
    expect(notices[0]).toContain('deleteMaps: false');
  });

  it('removes nothing from an intermediate output, and says a later build step reads it', async () => {
    const { result, notices } = run({ intermediate: true });
    expect(await result).toEqual([]);
    expect(existsSync(join(dir, 'assets/a.js.map'))).toBe(true);
    expect(notices[0]).toContain('a later build step reads');
    expect(notices[0]).not.toContain('deleteMaps');
  });

  it('reports a failed removal through onError and still removes the others', async () => {
    const boom = Object.assign(new Error('EPERM'), { code: 'EPERM' });
    const remove = vi.fn(async (p: string) => {
      if (p.endsWith('a.js.map')) {
        throw boom;
      }
      rmSync(p);
    });
    const { result, errors } = run({ remove });
    expect((await result).length).toBe(2);
    expect(errors).toEqual([boom]);
    expect(remove).toHaveBeenCalledTimes(3);
  });

  it('falls back to a console warning without onError', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await discardForcedMaps({
      outDir: dir,
      uploaded: true,
      deleteMaps: true,
      dryRun: false,
      failOnError: false,
      notice: () => undefined,
      list: async () => [join(dir, 'assets/a.js.map')],
      remove: async () => {
        throw new Error('EBUSY');
      },
    });
    expect(warn.mock.calls[0]?.[0]).toContain(
      'could not remove the source maps the plugin turned on',
    );
    warn.mockRestore();
  });

  it('rethrows the first removal failure under failOnError', async () => {
    const { result } = run({
      failOnError: true,
      list: async () => [join(dir, 'assets/a.js.map')],
      remove: async () => {
        throw new Error('EBUSY');
      },
    });
    await expect(result).rejects.toThrow('EBUSY');
  });
});
