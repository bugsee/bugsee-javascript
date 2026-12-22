import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SizeCheckError } from './register-build';
import { type BugseePluginOptions, resolvePluginOptions, runPluginUpload } from './resolve';

// The whole run, both outcomes, over a real directory: the maps the plugin turned on (`forcedMaps`) are gone
// afterwards whether the upload worked or not; maps the user enabled are left exactly as they were.
let dir: string;
const map = (name: string) => join(dir, 'assets', name);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bugsee-forced-run-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(map('a.js.map'), '{}');
  writeFileSync(map('a.css.map'), '{}');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const noRegister = {
  resolveVcs: async (): Promise<undefined> => undefined,
  registerJsBuild: vi.fn(async () => undefined) as never,
};

const go = async (
  outcome: 'uploaded' | 'not-uploaded' | 'throws',
  deps: {
    forcedMaps?: boolean;
    intermediate?: boolean;
    ownFiles?: string[];
    files?: { scripts: string[]; maps: string[]; stylesheetMaps?: string[] };
  } = { forcedMaps: true },
  options: BugseePluginOptions = {},
) => {
  const notices: string[] = [];
  const resolved = resolvePluginOptions(
    { appToken: 't', onNotice: (m) => notices.push(m), onError: () => undefined, ...options },
    {},
  );
  const uploadSourcemaps = vi.fn(async () => {
    if (outcome === 'throws') {
      throw new Error('upload exploded');
    }
    // A confirmed upload deleted the keyed script map itself; the stylesheet map is what is left over.
    if (outcome === 'uploaded') {
      rmSync(map('a.js.map'));
    }
    return { injected: true, uploaded: outcome === 'uploaded', deletedMaps: [] };
  });
  const result = runPluginUpload(resolved, dir, { uploadSourcemaps, ...noRegister, ...deps });
  return { result, notices, uploadSourcemaps };
};

describe('runPluginUpload and the maps the plugin turned on', () => {
  it('hands the forced verdict to the upload so its messages agree with the removal', async () => {
    const forced = await go('not-uploaded');
    await forced.result;
    expect(forced.uploadSourcemaps).toHaveBeenCalledWith(
      expect.objectContaining({ forcedMaps: true }),
    );
    const user = await go('not-uploaded', {});
    await user.result;
    expect((user.uploadSourcemaps.mock.calls[0] as unknown[] | undefined)?.[0]).not.toHaveProperty(
      'forcedMaps',
    );
  });

  it('upload succeeded: nothing of the forced maps is left, and no warning', async () => {
    const { result, notices } = await go('uploaded');
    await result;
    expect(existsSync(map('a.js.map'))).toBe(false);
    expect(existsSync(map('a.css.map'))).toBe(false);
    expect(notices).toEqual([]);
  });

  it('upload failed (contained, failOnError off): the maps are removed and the build is said not to be symbolicated', async () => {
    const { result, notices } = await go('not-uploaded');
    await result;
    expect(existsSync(map('a.js.map'))).toBe(false);
    expect(existsSync(map('a.css.map'))).toBe(false);
    expect(notices.join('\n')).toContain("won't be symbolicated");
  });

  it('upload threw under failOnError: the maps are removed and the upload failure is what is thrown', async () => {
    const { result } = await go('throws', { forcedMaps: true }, { failOnError: true });
    await expect(result).rejects.toThrow('upload exploded');
    expect(existsSync(map('a.js.map'))).toBe(false);
  });

  describe.each([
    ['upload confirmed', true, false],
    ['upload NOT confirmed', false, true],
  ])('a size-check FAIL after the upload attempt (%s)', (_name, uploaded, warns) => {
    it(`${warns ? 'warns' : 'does not warn'} that the removed maps were not uploaded, and marks the verdict`, async () => {
      const notices: string[] = [];
      const resolved = resolvePluginOptions(
        { appToken: 't', onNotice: (m) => notices.push(m), registerBuild: 'always' as const },
        { NODE_ENV: 'production' },
      );
      const fail = new SizeCheckError('grew', { outcome: 'fail', deltaBytes: 1, deltaPercent: 1 });
      const uploadSourcemaps = vi.fn(async () => {
        if (uploaded) {
          rmSync(map('a.js.map')); // a confirmed upload deleted the keyed map itself
        }
        return { injected: true, uploaded, deletedMaps: [] };
      });
      const registerJsBuild = vi.fn(async () => {
        throw fail;
      });
      await expect(
        runPluginUpload(resolved, dir, {
          uploadSourcemaps,
          resolveVcs: async () => undefined,
          registerJsBuild: registerJsBuild as never,
          bundler: { isProduction: true, configuration: 'production' },
          forcedMaps: true,
        }),
      ).rejects.toBe(fail);
      expect(registerJsBuild).toHaveBeenCalled();
      expect(fail.uploaded).toBe(uploaded);
      expect(existsSync(map('a.js.map'))).toBe(false);
      expect(notices.some((n) => n.includes("won't be symbolicated"))).toBe(warns);
    });
  });

  it('a registration error after a confirmed upload carries uploaded:true, a joined caller does not overwrite it, and no false warning', async () => {
    const notices: string[] = [];
    const resolved = resolvePluginOptions(
      { appToken: 't', onNotice: (m) => notices.push(m), registerBuild: 'always' as const },
      { NODE_ENV: 'production' },
    );
    const boom = new Error('registration broke');
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const uploadSourcemaps = vi.fn(async () => {
      await gate;
      rmSync(map('a.js.map')); // a confirmed upload deleted the keyed map itself
      return { injected: true, uploaded: true, deletedMaps: [] };
    });
    const deps = {
      uploadSourcemaps,
      resolveVcs: async () => undefined,
      registerJsBuild: (async () => {
        throw boom;
      }) as never,
      bundler: { isProduction: true, configuration: 'production' },
      forcedMaps: true,
    };
    writeFileSync(map('b.js.map'), '{}'); // left on disk by the confirmed upload (e.g. no debug-ID)
    const owner = runPluginUpload(resolved, dir, deps);
    await new Promise((r) => setImmediate(r));
    const joiner = runPluginUpload(resolved, dir, deps); // same directory, no ownFiles: joins the in-flight run
    await new Promise((r) => setImmediate(r));
    release();
    // (both handled at once: a rejection nobody is awaiting yet would be reported as unhandled)
    const settled = await Promise.allSettled([owner, joiner]);
    expect(settled.map((r) => (r.status === 'rejected' ? r.reason : undefined))).toEqual([
      boom,
      boom,
    ]);
    expect((boom as Error & { uploaded?: boolean }).uploaded).toBe(true);
    expect(uploadSourcemaps).toHaveBeenCalledTimes(1);
    // a script map the upload did not take is swept after the CONFIRMED upload: said with the confirmed wording
    // (a joiner that took the upload for unconfirmed would say "source maps were not uploaded" instead)
    const warned = notices.filter((n) => n.includes("won't be symbolicated"));
    expect(warned.length).toBeGreaterThan(0);
    expect(warned.every((n) => n.includes('some source maps were not uploaded'))).toBe(true);
  });

  it('a failed removal does not replace the upload failure', async () => {
    const { result } = await go(
      'throws',
      { forcedMaps: true, files: { scripts: [], maps: [join(dir, 'assets')] } },
      { failOnError: true },
    );
    // unlinking a directory fails (EISDIR / EPERM): the cleanup error is dropped, the upload failure stands
    await expect(result).rejects.toThrow('upload exploded');
  });

  it('a failed removal after a failed upload is reported through onError, never lost or thrown over the cause', async () => {
    const onError = vi.fn();
    const { result } = await go(
      'throws',
      { forcedMaps: true, files: { scripts: [], maps: [join(dir, 'assets')] } },
      { failOnError: true, onError },
    );
    await expect(result).rejects.toThrow('upload exploded');
    expect(onError).toHaveBeenCalledOnce();
  });

  it('a throwing onError cannot replace the upload failure while the maps are removed', async () => {
    const onError = vi.fn(() => {
      throw new Error('strict reporter');
    });
    const { result } = await go(
      'throws',
      { forcedMaps: true, files: { scripts: [], maps: [join(dir, 'assets')] } },
      { failOnError: true, onError },
    );
    await expect(result).rejects.toThrow('upload exploded');
    expect(onError).toHaveBeenCalled();
  });

  it('maps the user enabled are untouched, whatever the outcome', async () => {
    for (const outcome of ['not-uploaded', 'uploaded'] as const) {
      writeFileSync(map('a.js.map'), '{}');
      const { result, notices } = await go(outcome, {});
      await result;
      expect(existsSync(map('a.css.map'))).toBe(true);
      expect(notices).toEqual([]);
    }
  });

  it('only this output’s files when it names them (a sibling output keeps its maps)', async () => {
    const { result } = await go('not-uploaded', {
      forcedMaps: true,
      ownFiles: ['assets/a.js.map'],
    });
    await result;
    expect(existsSync(map('a.js.map'))).toBe(false);
    expect(existsSync(map('a.css.map'))).toBe(true);
  });

  it('exactly the caller-named files (esbuild)', async () => {
    const { result } = await go('not-uploaded', {
      forcedMaps: true,
      files: { scripts: [], maps: [map('a.js.map')], stylesheetMaps: [map('a.css.map')] },
    });
    await result;
    expect(existsSync(map('a.js.map'))).toBe(false);
    expect(existsSync(map('a.css.map'))).toBe(false);
  });

  it('a dry run and deleteMaps: false keep them, and say so', async () => {
    for (const options of [{ dryRun: true }, { deleteMaps: false }]) {
      writeFileSync(map('a.js.map'), '{}');
      const { result, notices } = await go('not-uploaded', { forcedMaps: true }, options);
      await result;
      expect(existsSync(map('a.js.map'))).toBe(true);
      expect(notices.join('\n')).toMatch(/dry run|deleteMaps: false/);
    }
  });

  it('an intermediate output keeps them, and the notice does not blame deleteMaps', async () => {
    writeFileSync(map('a.js.map'), '{}');
    const { result, notices } = await go('not-uploaded', { forcedMaps: true, intermediate: true });
    await result;
    expect(existsSync(map('a.js.map'))).toBe(true);
    expect(notices.join('\n')).toContain('a later build step reads');
    expect(notices.join('\n')).not.toContain('deleteMaps');
  });

  it('a register-only run touches no map', async () => {
    const { result } = await go('not-uploaded', { forcedMaps: true, registerOnly: true } as never);
    await result;
    expect(existsSync(map('a.js.map'))).toBe(true);
  });
});
