import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CrashpadSessionMarker,
  createMemoryChunkBackend,
  type HarvestedDump,
  recoverNativeCrashes,
} from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type CrashDumpFs,
  createElectronNativeCrashSource,
  createNodeCrashDumpFs,
} from './native-crash-source';
import { createRendererGoneHandler } from './renderer-gone';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const marker = (dumpDir = '/crashpad/db'): CrashpadSessionMarker => ({
  generation: 1,
  sessionId: 'sess-1',
  dumpDir,
  attributes: {},
  userIdentifier: null,
});

/** An in-memory Crashpad DB fs over a { path -> bytes } map (dirs are the union of file parents). */
function fakeFs(files: Record<string, number[]>): CrashDumpFs & {
  removed: string[];
  store: Map<string, Uint8Array>;
  mtimes: Map<string, number>;
} {
  const store = new Map(Object.entries(files).map(([p, b]) => [p, new Uint8Array(b)]));
  const mtimes = new Map<string, number>(); // path -> mtimeMs (default 0 = long ago)
  const removed: string[] = [];
  return {
    removed,
    store,
    mtimes,
    stat: (p: string) => {
      const b = store.get(p);
      if (b === undefined) throw new Error(`ENOENT ${p}`);
      return { size: b.length, mtimeMs: mtimes.get(p) ?? 0 };
    },
    exists: (p: string) => store.has(p) || [...store.keys()].some((k) => k.startsWith(`${p}/`)),
    readdir: (dir: string) => {
      const prefix = `${dir}/`;
      const names = [...store.keys()]
        .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
        .map((k) => k.slice(prefix.length));
      if (names.length === 0) {
        throw new Error(`ENOENT ${dir}`); // real readdirSync throws on a missing dir
      }
      return names;
    },
    readFile: (p: string) => {
      const b = store.get(p);
      if (b === undefined) throw new Error(`ENOENT ${p}`);
      return b;
    },
    unlink: (p: string) => {
      store.delete(p);
      removed.push(p);
    },
  };
}

describe('createElectronNativeCrashSource', () => {
  it('harvests every completed .dmp under <dumpDir>/completed as name + bytes', () => {
    const fs = fakeFs({
      '/crashpad/db/completed/a.dmp': [1, 2],
      '/crashpad/db/completed/b.dmp': [3],
      '/crashpad/db/completed/settings.dat': [9], // not a dump
    });
    const source = createElectronNativeCrashSource({ fs });

    const dumps = source.harvest(marker());

    expect(dumps.map((d) => d.name).sort()).toEqual(['a.dmp', 'b.dmp']);
    expect(Array.from((dumps.find((d) => d.name === 'a.dmp') as HarvestedDump).data)).toEqual([
      1, 2,
    ]);
    expect(Array.from((dumps.find((d) => d.name === 'b.dmp') as HarvestedDump).data)).toEqual([3]);
  });

  it('returns [] when the completed dir does not exist (no crash yet)', () => {
    const source = createElectronNativeCrashSource({ fs: fakeFs({}) });
    expect(source.harvest(marker())).toEqual([]);
  });

  it('reads dumps from the marker’s OWN dumpDir (not a hardcoded path)', () => {
    const fs = fakeFs({ '/other/dir/completed/x.dmp': [7] });
    const dumps = createElectronNativeCrashSource({ fs }).harvest(marker('/other/dir'));
    expect(dumps.map((d) => d.name)).toEqual(['x.dmp']);
  });

  it('claim() unlinks the delivered dump from the completed dir', () => {
    const fs = fakeFs({ '/crashpad/db/completed/a.dmp': [1] });
    const source = createElectronNativeCrashSource({ fs });
    source.claim(marker(), 'a.dmp');
    expect(fs.removed).toEqual(['/crashpad/db/completed/a.dmp']);
    expect(fs.exists('/crashpad/db/completed/a.dmp')).toBe(false);
  });

  it('claim() is a no-op when the dump is already gone', () => {
    const fs = fakeFs({});
    const source = createElectronNativeCrashSource({ fs });
    expect(() => source.claim(marker(), 'a.dmp')).not.toThrow();
    expect(fs.removed).toEqual([]);
  });

  it('ignores non-.dmp entries entirely', () => {
    const fs = fakeFs({
      '/crashpad/db/completed/report.meta': [1],
      '/crashpad/db/completed/x.dmp.lock': [2],
    });
    expect(createElectronNativeCrashSource({ fs }).harvest(marker())).toEqual([]);
  });

  it('createNodeCrashDumpFs round-trips a real Crashpad dir end to end (readdir/readFile/exists/unlink)', () => {
    const root = mkdtempSync(join(tmpdir(), 'bugsee-crashpad-'));
    tmpDirs.push(root);
    mkdirSync(join(root, 'completed'), { recursive: true });
    writeFileSync(join(root, 'completed', 'crash.dmp'), Buffer.from([10, 20, 30]));
    const source = createElectronNativeCrashSource({ fs: createNodeCrashDumpFs() });
    const m = marker(root);

    const dumps = source.harvest(m);
    expect(dumps.map((d) => d.name)).toEqual(['crash.dmp']);
    expect(Array.from((dumps[0] as HarvestedDump).data)).toEqual([10, 20, 30]); // real readFile bytes

    source.claim(m, 'crash.dmp'); // real unlink
    expect(existsSync(join(root, 'completed', 'crash.dmp'))).toBe(false);
    expect(source.harvest(m)).toEqual([]); // dir now empty → nothing to re-harvest
  });

  it('composes paths via the injected join (completed dir + per-dump path), not a hardcoded separator', () => {
    const join = vi.fn((...p: string[]) => p.join('/'));
    const fs = fakeFs({ '/crashpad/db/completed/a.dmp': [5] });
    const source = createElectronNativeCrashSource({ fs, join });
    expect(source.harvest(marker()).map((d) => d.name)).toEqual(['a.dmp']);
    expect(join).toHaveBeenCalledWith('/crashpad/db', 'completed'); // dir composed via join
    source.claim(marker(), 'a.dmp');
    expect(join).toHaveBeenCalledWith('/crashpad/db', 'completed', 'a.dmp'); // dump path via join
  });

  it('harvests finalized dumps from pending/ (uploadToServer:false never moves them) and Windows reports/, never new/', () => {
    const fs = fakeFs({
      '/crashpad/db/pending/p.dmp': [1],
      '/crashpad/db/completed/c.dmp': [2],
      '/crashpad/db/reports/w.dmp': [3],
      '/crashpad/db/new/mid.dmp': [4], // mid-write: skipped
    });
    const names = createElectronNativeCrashSource({ fs })
      .harvest(marker())
      .map((d) => d.name)
      .sort();
    expect(names).toEqual(['c.dmp', 'p.dmp', 'w.dmp']);
  });

  it('claim() removes the dump from whichever subdir holds it, and only that one', () => {
    const fs = fakeFs({
      '/crashpad/db/pending/p.dmp': [1],
      '/crashpad/db/reports/w.dmp': [3],
    });
    const source = createElectronNativeCrashSource({ fs });
    source.claim(marker(), 'p.dmp');
    expect(fs.removed).toEqual(['/crashpad/db/pending/p.dmp']);
    source.claim(marker(), 'w.dmp');
    expect(fs.removed).toEqual(['/crashpad/db/pending/p.dmp', '/crashpad/db/reports/w.dmp']);
  });

  it('skips a dump whose read throws (pruned/locked) and still harvests the others', () => {
    const base = fakeFs({ '/crashpad/db/pending/a.dmp': [1], '/crashpad/db/pending/b.dmp': [2] });
    const fs: CrashDumpFs = {
      ...base,
      readFile: (p: string) => {
        if (p.endsWith('a.dmp')) throw new Error('EBUSY');
        return base.readFile(p);
      },
    };
    expect(
      createElectronNativeCrashSource({ fs })
        .harvest(marker())
        .map((d) => d.name),
    ).toEqual(['b.dmp']);
  });

  it('flags the harvest INCOMPLETE when a read throws, and not otherwise', () => {
    const base = fakeFs({ '/crashpad/db/pending/a.dmp': [1], '/crashpad/db/pending/b.dmp': [2] });
    const locked: CrashDumpFs = {
      ...base,
      readFile: (p: string) => {
        if (p.endsWith('a.dmp')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return base.readFile(p);
      },
    };
    const bad = createElectronNativeCrashSource({ fs: locked }).harvest(marker());
    expect(bad.map((d) => d.name)).toEqual(['b.dmp']);
    expect(bad.incomplete).toBe(true);
    expect(
      createElectronNativeCrashSource({ fs: base }).harvest(marker()).incomplete,
    ).toBeUndefined();
  });

  it.each([
    ['ENOENT (pruned)', Object.assign(new Error('x'), { code: 'ENOENT' })],
    ['EACCES (permanent)', Object.assign(new Error('x'), { code: 'EACCES' })],
    ['EPERM (ACL / TCC denial)', Object.assign(new Error('x'), { code: 'EPERM' })],
    ['EISDIR (permanent)', Object.assign(new Error('x'), { code: 'EISDIR' })],
    ['a code-less error', new Error('x')],
    ['a non-object throw', 'boom'],
    ['a null throw', null],
  ])('skips a %s read error WITHOUT flagging the harvest incomplete', (_n, err) => {
    const base = fakeFs({ '/crashpad/db/pending/a.dmp': [1], '/crashpad/db/pending/b.dmp': [2] });
    const fs: CrashDumpFs = {
      ...base,
      readFile: (p: string) => {
        if (p.endsWith('a.dmp')) throw err;
        return base.readFile(p);
      },
    };
    const out = createElectronNativeCrashSource({ fs }).harvest(marker());
    expect(out.map((d) => d.name)).toEqual(['b.dmp']);
    expect(out.incomplete).toBeUndefined();
  });

  it.each([
    'EBUSY',
    'EAGAIN',
    'EMFILE',
    'ENFILE',
    'EINTR',
  ])('flags the harvest incomplete for the transient %s', (code) => {
    const base = fakeFs({ '/crashpad/db/pending/a.dmp': [1] });
    const fs: CrashDumpFs = {
      ...base,
      readFile: () => {
        throw Object.assign(new Error('x'), { code });
      },
    };
    expect(createElectronNativeCrashSource({ fs }).harvest(marker()).incomplete).toBe(true);
  });

  it('integration: a locked dump makes recoverNativeCrashes report INCOMPLETE (marker kept) while the readable one is claimed', async () => {
    const base = fakeFs({ '/crashpad/db/pending/a.dmp': [1], '/crashpad/db/pending/b.dmp': [2] });
    const fs: CrashDumpFs = {
      ...base,
      readFile: (p: string) => {
        if (p.endsWith('a.dmp')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return base.readFile(p);
      },
    };
    const enqueued: unknown[] = [];
    const result = await recoverNativeCrashes({
      backend: createMemoryChunkBackend(),
      marker: marker(),
      source: createElectronNativeCrashSource({ fs }),
      context: () => ({
        appToken: 'tok',
        environment: {
          platform: { type: 'electron-main', version: '30' },
          runtime: { type: 'electron-main', version: '' },
          sdk: { version: '1', type: 'javascript' },
        },
        clock: { wallNow: () => 1, monotonicNow: () => 0 },
        fileName: () => 'f.zip',
      }),
      uploadPipeline: {
        enqueue: (b) => {
          enqueued.push(b);
          return Promise.resolve({ ok: true });
        },
      },
    });
    expect(result).toEqual({ harvested: 1, settled: 1, complete: false });
    expect(enqueued).toHaveLength(1);
    expect(base.removed).toEqual(['/crashpad/db/pending/b.dmp']);
  });

  describe('Windows reports/ stability (a dump Crashpad is still writing is not claimable)', () => {
    const W = '/crashpad/db/reports/w.dmp';
    let t = 1_000_000;
    const mk = (fs: CrashDumpFs) => {
      t = 1_000_000;
      return createElectronNativeCrashSource({ fs, now: () => t, monotonicNow: () => t });
    };

    it('withholds a FRESH reports/ dump on first sight (reporting its name), releases it only after it stayed unchanged for 200 ms', () => {
      const fs = fakeFs({ [W]: [1, 2] });
      const source = mk(fs);
      fs.mtimes.set(W, t - 100);
      const first = source.harvest(marker());
      expect(first.map((d) => d.name)).toEqual([]);
      expect(first.withheld).toEqual(['w.dmp']);
      expect(first.incomplete).toBeUndefined(); // not unreadable: a writer still owns it
      t += 199;
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]); // unchanged, but not for long enough: back-to-back harvests never release
      t += 1;
      const stable = source.harvest(marker());
      expect(stable.map((d) => d.name)).toEqual(['w.dmp']);
      expect(stable.withheld).toBeUndefined();
    });

    it('restarts the clock when the size changes', () => {
      const fs = fakeFs({ [W]: [1] });
      const source = mk(fs);
      fs.mtimes.set(W, t - 100);
      source.harvest(marker());
      t += 150;
      fs.store.set(W, new Uint8Array([1, 2, 3])); // grew
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]);
      t += 199;
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]); // only 199 ms since the growth was seen
      t += 1;
      expect(source.harvest(marker()).map((d) => d.name)).toEqual(['w.dmp']);
    });

    it('restarts the clock when only the mtime moved (same-size rewrite)', () => {
      const fs = fakeFs({ [W]: [1] });
      const source = mk(fs);
      fs.mtimes.set(W, t - 100);
      source.harvest(marker());
      t += 150;
      fs.mtimes.set(W, t - 10);
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]);
      t += 199;
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]);
      t += 1;
      expect(source.harvest(marker()).map((d) => d.name)).toEqual(['w.dmp']);
    });

    it.each([
      ['fresh first', ['f.dmp', 'o.dmp']],
      ['old first', ['o.dmp', 'f.dmp']],
    ])('a withheld dump does not hide or shadow its siblings (readdir order: %s)', (_n, order) => {
      const O = '/crashpad/db/reports/o.dmp';
      const F = '/crashpad/db/reports/f.dmp';
      const G = '/crashpad/db/reports/g.dmp';
      const store: Record<string, number[]> = {};
      for (const name of order) store[`/crashpad/db/reports/${name}`] = [1];
      store[G] = [3];
      const base = fakeFs(store);
      const fs: CrashDumpFs = {
        ...base,
        readdir: (dir: string) =>
          dir.endsWith('reports') ? [...order, 'g.dmp'] : base.readdir(dir),
      };
      const source = mk(fs);
      base.mtimes.set(O, t - 5000); // finished
      base.mtimes.set(F, t - 10); // fresh
      base.mtimes.set(G, t - 20); // fresh too
      const out = source.harvest(marker());
      expect(out.map((d) => d.name)).toEqual(['o.dmp']); // the old one is released, whatever the order
      expect([...(out.withheld ?? [])].sort()).toEqual(['f.dmp', 'g.dmp']); // EVERY withheld name is reported
    });

    it('a dump with an OLD mtime that this source SEES grow (mtime not updated) is withheld until stable, not released by age', () => {
      const fs = fakeFs({ [W]: [1] });
      const source = mk(fs);
      fs.mtimes.set(W, t - 5000);
      expect(source.harvest(marker()).map((d) => d.name)).toEqual(['w.dmp']); // first sight: old => released
      fs.store.set(W, new Uint8Array([1, 2]));
      t += 100;
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]); // grew, mtime unchanged: withheld
      t += 100;
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]); // stable only 100 ms: the age rule must stay off
      fs.store.set(W, new Uint8Array([1, 2, 3])); // grows again
      t += 100;
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]);
      t += 199;
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]);
      t += 1;
      expect(source.harvest(marker()).map((d) => d.name)).toEqual(['w.dmp']); // unchanged for 200 ms
    });

    it('releases a dump whose mtime is at least 1000 ms old at once (a finished dump from a dead run)', () => {
      const fs = fakeFs({ [W]: [1] });
      const source = mk(fs);
      fs.mtimes.set(W, t - 1000);
      const out = source.harvest(marker());
      expect(out.map((d) => d.name)).toEqual(['w.dmp']);
      expect(out.withheld).toBeUndefined();
    });

    it('still withholds one that is 999 ms old', () => {
      const fs = fakeFs({ [W]: [1] });
      fs.mtimes.set(W, t - 999);
      expect(
        mk(fs)
          .harvest(marker())
          .map((d) => d.name),
      ).toEqual([]);
    });

    it.each([
      ['a fraction of a millisecond', 0.5],
      ['a few milliseconds', 5],
      ['exactly the quiet window', 1000],
    ])('a dump whose mtime is AHEAD of the clock by %s is a live write: withheld', (_n, lead) => {
      const fs = fakeFs({ [W]: [1] });
      const source = mk(fs);
      fs.mtimes.set(W, t + lead);
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]);
    });

    it('a dump whose mtime is more than 1000 ms in the FUTURE (clock set back) is released at once: a single recovery harvest must not pin the marker', () => {
      const fs = fakeFs({ [W]: [1] });
      const source = mk(fs);
      fs.mtimes.set(W, t + 1001);
      const out = source.harvest(marker());
      expect(out.map((d) => d.name)).toEqual(['w.dmp']);
      expect(out.withheld).toBeUndefined();
    });

    it('a dump dir whose reports path merely shares a prefix keeps its observations too', () => {
      const lookalike = '/crashpad/db/reports-old/reports/o.dmp';
      const fs = fakeFs({ [lookalike]: [2], '/crashpad/db/reports/x.dmp': [3] });
      const source = mk(fs);
      fs.mtimes.set(lookalike, t - 100);
      fs.mtimes.set('/crashpad/db/reports/x.dmp', t - 100);
      source.harvest(marker('/crashpad/db/reports-old')); // o.dmp first seen at t
      t += 150;
      source.harvest(marker('/crashpad/db')); // must not wipe the lookalike dir's observation
      t += 50;
      expect(source.harvest(marker('/crashpad/db/reports-old')).map((d) => d.name)).toEqual([
        'o.dmp',
      ]);
    });

    it("a harvest of ANOTHER dump dir does not reset this dir's observations", () => {
      const other = '/other/db/reports/o.dmp';
      const fs = fakeFs({ [W]: [1], [other]: [2] });
      const source = mk(fs);
      fs.mtimes.set(W, t - 100);
      fs.mtimes.set(other, t - 100);
      source.harvest(marker()); // W first seen at t
      t += 150;
      source.harvest(marker('/other/db')); // a different dir in between
      t += 50;
      expect(source.harvest(marker()).map((d) => d.name)).toEqual(['w.dmp']); // 200 ms since W's first sight
    });

    it('does NOT apply to completed/ or pending/ (they arrive by atomic rename)', () => {
      const fs = fakeFs({ '/crashpad/db/pending/p.dmp': [1], '/crashpad/db/completed/c.dmp': [2] });
      const source = mk(fs);
      fs.mtimes.set('/crashpad/db/pending/p.dmp', t);
      fs.mtimes.set('/crashpad/db/completed/c.dmp', t);
      const out = source.harvest(marker());
      expect(out.map((d) => d.name).sort()).toEqual(['c.dmp', 'p.dmp']);
      expect(out.withheld).toBeUndefined();
    });

    it('forgets a dump that vanished: when the name reappears it must be observed again', () => {
      const fs = fakeFs({ [W]: [1] });
      const source = mk(fs);
      fs.mtimes.set(W, t - 100);
      source.harvest(marker()); // observed
      fs.store.delete(W);
      t += 100;
      source.harvest(marker()); // gone: observation dropped
      fs.store.set(W, new Uint8Array([1]));
      t += 100; // 200 ms since the FIRST sighting, but only 0 since the reappearance
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]);
    });

    it('defaults the clock to Date.now', () => {
      const fs = fakeFs({ [W]: [1] });
      fs.mtimes.set(W, Date.now() - 5000); // long finished by the real clock (a 0 clock would see it as far in the future and also release it: the second half pins the default)
      expect(
        createElectronNativeCrashSource({ fs })
          .harvest(marker())
          .map((d) => d.name),
      ).toEqual(['w.dmp']);
      fs.mtimes.set(W, Date.now()); // just written
      expect(
        createElectronNativeCrashSource({ fs })
          .harvest(marker())
          .map((d) => d.name),
      ).toEqual([]);
    });

    describe('an EMPTY reports/ dump (Crashpad creates the file before it writes the minidump)', () => {
      it('is withheld however long it stays unchanged within the age cap', () => {
        const fs = fakeFs({ [W]: [] });
        const source = mk(fs);
        fs.mtimes.set(W, t - 10);
        for (let i = 0; i < 6; i++) {
          const out = source.harvest(marker());
          expect(out.map((d) => d.name)).toEqual([]);
          expect(out.withheld).toEqual(['w.dmp']);
          t += 1000; // far beyond the 200 ms stability window and the 1000 ms quiet window
        }
        // 28 s old now (mtime untouched), still under the 30 s cap: withheld
        t += 22_000;
        expect(source.harvest(marker()).withheld).toEqual(['w.dmp']);
      });

      it.each([
        ['29 999 ms old: withheld', -29_999, false],
        ['30 000 ms old: released', -30_000, true],
        ['30 000 ms ahead (clock set back): withheld', 30_000, false],
        ['30 001 ms ahead (clock set back): released', 30_001, true],
      ])('on FIRST sight (a finished leftover from a dead run) an mtime %s', (_n, offset, released) => {
        const fs = fakeFs({ [W]: [] });
        const source = mk(fs);
        fs.mtimes.set(W, t + offset);
        const out = source.harvest(marker());
        expect(out.map((d) => d.name)).toEqual(released ? ['w.dmp'] : []);
        expect(out.withheld).toEqual(released ? undefined : ['w.dmp']);
      });

      it('once WATCHED by this source it is released only after 30 s of MONOTONIC time, whatever the wall clock says', () => {
        const fs = fakeFs({ [W]: [] });
        const source = mk(fs);
        fs.mtimes.set(W, t - 10);
        source.harvest(marker()); // first sight
        t += 29_999;
        expect(source.harvest(marker()).map((d) => d.name)).toEqual([]);
        t += 1;
        expect(source.harvest(marker()).map((d) => d.name)).toEqual(['w.dmp']);
      });

      it('empty-then-content with an UNCHANGED mtime (NTFS may not move it) is still withheld until 200 ms of stability', () => {
        const fs = fakeFs({ [W]: [] });
        const source = mk(fs);
        fs.mtimes.set(W, t - 5000);
        source.harvest(marker()); // observed empty
        t += 100;
        fs.store.set(W, new Uint8Array([1, 2, 3])); // content lands, mtime untouched
        expect(source.harvest(marker()).map((d) => d.name)).toEqual([]); // seen changing: the old mtime must not release it
        t += 199;
        expect(source.harvest(marker()).map((d) => d.name)).toEqual([]);
        t += 1;
        expect(source.harvest(marker()).map((d) => d.name)).toEqual(['w.dmp']);
      });

      it('once content appears the normal rules apply: withheld until unchanged for 200 ms', () => {
        const fs = fakeFs({ [W]: [] });
        const source = mk(fs);
        fs.mtimes.set(W, t - 10);
        source.harvest(marker());
        t += 500;
        fs.store.set(W, new Uint8Array([1, 2, 3])); // the minidump lands
        fs.mtimes.set(W, t);
        expect(source.harvest(marker()).map((d) => d.name)).toEqual([]);
        t += 199;
        expect(source.harvest(marker()).map((d) => d.name)).toEqual([]);
        t += 1;
        expect(source.harvest(marker()).map((d) => d.name)).toEqual(['w.dmp']);
      });
    });

    it('times the stability window on the MONOTONIC clock: a wall-clock jump neither releases nor pins a dump', () => {
      const fs = fakeFs({ [W]: [1] });
      let wall = 10_000_000_000;
      let mono = 5_000;
      const source = createElectronNativeCrashSource({
        fs,
        now: () => wall,
        monotonicNow: () => mono,
      });
      fs.mtimes.set(W, wall - 10);
      source.harvest(marker()); // first sight
      fs.store.set(W, new Uint8Array([1, 2])); // grows: seen changing
      mono += 10;
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]);
      wall += 3_600_000; // the wall clock jumps FORWARD an hour...
      mono += 50; // ...but only 50 ms really passed
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]); // not released
      wall -= 7_200_000; // the wall clock jumps BACK two hours...
      mono += 200; // ...while 200 more ms really pass with nothing changing
      expect(source.harvest(marker()).map((d) => d.name)).toEqual(['w.dmp']); // released, not pinned
    });

    it.each([
      ['empty', [] as number[], 30],
      ['non-empty', [1] as number[], 1],
    ])('an OS suspend (wall clock jumps, monotonic barely moves) does not release a %s dump this source is watching', (_n, bytes, jumpSeconds) => {
      const fs = fakeFs({ [W]: bytes });
      let wall = 10_000_000_000;
      let mono = 5_000;
      const source = createElectronNativeCrashSource({
        fs,
        now: () => wall,
        monotonicNow: () => mono,
      });
      fs.mtimes.set(W, wall - 10);
      source.harvest(marker()); // first sight, withheld
      wall += jumpSeconds * 1000 + 1; // the machine sleeps...
      mono += 100; // ...monotonic time barely moves
      const out = source.harvest(marker());
      expect(out.map((d) => d.name)).toEqual([]);
      expect(out.withheld).toEqual(['w.dmp']);
    });

    it('defaults the monotonic clock to performance.now (it advances: a fresh dump unchanged for 200 ms is released)', () => {
      vi.useFakeTimers({ toFake: ['performance'] });
      try {
        const fs = fakeFs({ [W]: [1] });
        fs.mtimes.set(W, 1_000_000 - 10);
        const source = createElectronNativeCrashSource({ fs, now: () => 1_000_000 });
        source.harvest(marker());
        expect(source.harvest(marker()).map((d) => d.name)).toEqual([]); // back-to-back: no time has passed
        vi.advanceTimersByTime(200);
        expect(source.harvest(marker()).map((d) => d.name)).toEqual(['w.dmp']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a TRANSIENT stat failure keeps the observation history (a dump seen growing is still not released by its old mtime)', () => {
      const base = fakeFs({ [W]: [1] });
      let busy = false;
      const fs: CrashDumpFs = {
        ...base,
        stat: (p: string) => {
          if (busy) throw Object.assign(new Error('x'), { code: 'EBUSY' });
          return base.stat(p);
        },
      };
      const source = mk(fs);
      base.mtimes.set(W, t - 5000); // old mtime that is NOT updated by the in-place write
      source.harvest(marker()); // first sight: old => released
      base.store.set(W, new Uint8Array([1, 2])); // grows: seen changing
      t += 100;
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]);
      busy = true;
      t += 100;
      const failed = source.harvest(marker());
      expect(failed.incomplete).toBe(true);
      busy = false;
      t += 50; // 250 ms after the growth was seen, but only 50 ms since the failed harvest
      // history kept: still "seen changing" (not released by mtime age); stable since t0+100 => 150 ms: withheld
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]);
      t += 50;
      expect(source.harvest(marker()).map((d) => d.name)).toEqual(['w.dmp']); // 200 ms unchanged since first seen
    });

    it('a PERMANENT stat failure (the dump vanished) forgets the observation', () => {
      const base = fakeFs({ [W]: [1] });
      let gone = false;
      const fs: CrashDumpFs = {
        ...base,
        stat: (p: string) => {
          if (gone) throw Object.assign(new Error('x'), { code: 'ENOENT' });
          return base.stat(p);
        },
      };
      const source = mk(fs);
      base.mtimes.set(W, t - 100);
      source.harvest(marker()); // observed at t
      gone = true;
      t += 150;
      source.harvest(marker()); // vanished: forgotten
      gone = false;
      t += 50; // 200 ms after the first sight, but the history was dropped
      expect(source.harvest(marker()).map((d) => d.name)).toEqual([]);
    });

    it('a stat failure follows the read-error rule: transient flags the harvest incomplete, others skip', () => {
      const base = fakeFs({ [W]: [1] });
      const failing = (code: string): CrashDumpFs => ({
        ...base,
        stat: () => {
          throw Object.assign(new Error('x'), { code });
        },
      });
      expect(mk(failing('EBUSY')).harvest(marker()).incomplete).toBe(true);
      const permanent = mk(failing('EACCES')).harvest(marker());
      expect(permanent).toEqual([]);
      expect(permanent.incomplete).toBeUndefined();
    });

    it('createNodeCrashDumpFs.stat reports the real size and mtime', () => {
      const root = mkdtempSync(join(tmpdir(), 'bugsee-crashpad-'));
      tmpDirs.push(root);
      writeFileSync(join(root, 'x.dmp'), Buffer.from([1, 2, 3]));
      utimesSync(join(root, 'x.dmp'), new Date(1_000_000_000_000), new Date(1_500_000_000_000));
      const st = createNodeCrashDumpFs().stat(join(root, 'x.dmp'));
      expect(st.size).toBe(3);
      expect(st.mtimeMs).toBe(1_500_000_000_000); // mtime, not atime/ctime/birthtime
    });

    it('integration: a fresh dump already present at the baseline is never claimed as new, even after it settles', async () => {
      const fs = fakeFs({ [W]: [1] });
      const source = mk(fs);
      fs.mtimes.set(W, t - 5);
      const submitted: Array<{ dump?: HarvestedDump }> = [];
      const handler = createRendererGoneHandler({
        marker: () => marker(),
        source,
        submit: (i) => submitted.push(i),
        sleep: () => {
          t += 100;
          return Promise.resolve();
        },
        dumpWaitMs: 1000,
        dumpPollMs: 100,
      });
      await handler.handle(1, { reason: 'crashed' });
      // present (and fresh) at the baseline => it is a baseline dump, never "new": no claim, no guess
      expect(submitted[0]?.dump).toBeUndefined();
      expect(fs.removed).toEqual([]);
    });

    it('integration: a dump that APPEARS after the baseline is claimed only once settled, never while growing', async () => {
      const fs = fakeFs({});
      const source = mk(fs);
      let polls = 0;
      const submitted: Array<{ dump?: HarvestedDump }> = [];
      const handler = createRendererGoneHandler({
        marker: () => marker(),
        source,
        submit: (i) => submitted.push(i),
        sleep: () => {
          polls += 1;
          t += 100;
          if (polls <= 3) {
            // grows (and is touched) for 3 polls, then holds
            fs.store.set(W, new Uint8Array(polls));
            fs.mtimes.set(W, t - 10);
          }
          return Promise.resolve();
        },
        dumpWaitMs: 2000,
        dumpPollMs: 100,
      });
      await handler.handle(1, { reason: 'crashed' });
      expect(submitted[0]?.dump?.data.length).toBe(3);
      expect(polls).toBe(5); // settled after poll 3, released once unchanged for 200 ms
      expect(fs.removed).toEqual([W]);
    });
  });
});
