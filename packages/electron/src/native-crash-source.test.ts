import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
function fakeFs(files: Record<string, number[]>): CrashDumpFs & { removed: string[] } {
  const store = new Map(Object.entries(files).map(([p, b]) => [p, new Uint8Array(b)]));
  const removed: string[] = [];
  return {
    removed,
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
});
