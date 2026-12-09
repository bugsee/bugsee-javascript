import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Bundle,
  createFileChunkBackend,
  createInMemoryChunkStorage,
  createMarkerAwareBundleReplay,
  legacyMarkerKey,
  type ReportMarker,
  recoverReports,
  type UploadResult,
} from '@bugsee/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { remove } from './fs-storage';
import { createNodeReportMarkerStore } from './report-marker-store';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bugsee-marker-test-'));
});
afterEach(() => {
  remove(root);
});

const marker = (id: string, generation = 5): ReportMarker => ({
  generation,
  request: {
    id,
    source: { type: 'crash', mechanism: 'uncaught' },
    report: {
      id,
      type: 'crash',
      severity: 'blocker',
      labels: [],
      attributes: {},
      signatures: ['sig'],
    },
  },
  attributes: { plan: 'pro', seats: 3, beta: true, tags: ['a', 'b'] },
  userIdentifier: 'user@example.com',
});

describe('createNodeReportMarkerStore', () => {
  // Review on #346: a rewrite (a crash upgrade, `after`) replaces a COMPLETE marker. Written in place, a process killed mid-write left a torn
  // file that the next list() purges, and the incident with it. It is a new file renamed over the old one: a second link to the old file
  // still reads the old marker whole (truncated in place, it would read the new bytes), and no temp file is left.
  it('put replaces a marker by rename (never truncating the old file in place), leaving no temp file', () => {
    const store = createNodeReportMarkerStore(root);
    store.put(marker('r1', 5));
    const old = join(root, 'old-link');
    linkSync(join(root, 'r1.marker'), old);
    store.put(marker('r1', 6));
    expect((JSON.parse(readFileSync(old, 'utf8')) as ReportMarker).generation).toBe(5);
    expect(store.list().map((m) => m.generation)).toEqual([6]);
    expect(readdirSync(root).sort()).toEqual(['old-link', 'r1.marker']);
  });

  it('creates the directory on construction', () => {
    const dir = join(root, 'nested', 'incidents');
    createNodeReportMarkerStore(dir);
    expect(statSync(dir).isDirectory()).toBe(true);
  });

  // A file is never named by an id that is not a plain token: `undefined.marker` was shared by every forwarded Electron report (and
  // removed by the first to settle), and `../x` would name a path outside the directory.
  it('refuses to name a file by an id that is not a plain token, and writes nothing; removing one is a no-op', () => {
    const store = createNodeReportMarkerStore(join(root, 'incidents'));
    store.put(marker('kept'));
    // Files a traversing id WOULD name: outside the directory, and inside it under an odd name.
    writeFileSync(join(root, 'escape.marker'), 'outside');
    writeFileSync(join(root, 'incidents', '.marker'), 'odd');
    for (const id of [undefined, '', '.', '..', '../escape', 'a/b', 'a\\b', 7]) {
      expect(() => store.put(marker(id as string))).toThrow(
        `Bugsee: a report marker needs an id that is a plain token, not ${JSON.stringify(id) ?? 'undefined'}`,
      );
      expect(() => store.remove(id as string)).not.toThrow();
    }
    expect(readdirSync(root).sort()).toEqual(['escape.marker', 'incidents']);
    expect(readdirSync(join(root, 'incidents')).sort()).toEqual(['.marker', 'kept.marker']);
    expect(readFileSync(join(root, 'escape.marker'), 'utf8')).toBe('outside');
  });

  // A marker is KEYED by its file: before round 8 an Electron main wrote every forwarded renderer report (no top-level id) to
  // `undefined.marker`, whose JSON has no `request.id`. Listed as it was, recovery removed it by `undefined`, which removes nothing, so
  // it was rebuilt and uploaded on every launch and its capture generation was never freed. `list()` now gives every marker its file's
  // key as `request.id`, and purges a file no key could ever name.
  describe('a marker is listed under its FILE key', () => {
    const legacy = {
      generation: 1,
      request: {
        source: { type: 'error' },
        report: {
          id: 'abc',
          type: 'error',
          severity: 'high',
          labels: [],
          attributes: {},
          signatures: [],
        },
      },
      attributes: {},
    };

    it("origin/main's `undefined.marker` (no request.id) is listed as `undefined`, and removing that id deletes it", () => {
      writeFileSync(join(root, 'undefined.marker'), JSON.stringify(legacy));
      const store = createNodeReportMarkerStore(root);
      const [listed] = store.list();
      expect(listed?.request.id).toBe('undefined');
      expect(listed?.request.report).toEqual(legacy.request.report); // the rest as it was written
      store.remove(listed?.request.id as string);
      expect(readdirSync(root)).toEqual([]);
    });

    it('a marker whose request.id is not its file name (or not a token) is listed under the file name', () => {
      const store = createNodeReportMarkerStore(root);
      writeFileSync(join(root, 'file-key.marker'), JSON.stringify(marker('other-id')));
      writeFileSync(join(root, 'tok2.marker'), JSON.stringify(marker('../escape')));
      expect(
        store
          .list()
          .map((m) => m.request.id)
          .sort(),
      ).toEqual(['file-key', 'tok2']);
      store.remove('file-key');
      store.remove('tok2');
      expect(readdirSync(root)).toEqual([]);
    });

    // origin/main named a marker file after whatever `request.id` a `before` returned, unchecked ('order:42', 'my report', '.x', an id
    // over 128 chars) and recovered it. Such a file is the application's incident: it is RE-STORED under `legacyMarkerKey(name)` (a
    // deterministic key, written atomically first, then the old file removed) with `supersedes: name` (a blob that SDK staged carries
    // the old key), and listed under it, so recovery uploads it once and frees it. Only a file that cannot be read is purged.
    const LEGACY = ['order:42', 'my report', '.x', '', 'a'.repeat(129), '.hidden'];

    it('a readable file under a name no id can take is re-stored under its legacy key, with the old key as `supersedes`', () => {
      const onError = vi.fn();
      const store = createNodeReportMarkerStore(root, onError);
      store.put(marker('good'));
      for (const name of LEGACY)
        writeFileSync(join(root, `${name}.marker`), JSON.stringify(marker(name)));
      const listed = store.list();
      expect(listed).toHaveLength(LEGACY.length + 1);
      const fresh = listed.filter((m) => m.request.id !== 'good');
      expect(fresh.map((m) => [m.request.id, m.supersedes, m.request.report.id]).sort()).toEqual(
        LEGACY.map((name) => [legacyMarkerKey(name), name, name]).sort(),
      ); // the incident, as it was written, under its deterministic key
      expect(readdirSync(root).sort()).toEqual(
        ['good', ...fresh.map((m) => m.request.id)].map((id) => `${id}.marker`).sort(),
      ); // the old files are gone, and no temp file is left
      const again = store.list();
      expect(again.map((m) => m.request.id).sort()).toEqual(listed.map((m) => m.request.id).sort()); // stable now
      expect(again.find((m) => m.request.id === legacyMarkerKey('order:42'))?.supersedes).toBe(
        'order:42',
      ); // persisted
      for (const m of fresh) store.remove(m.request.id);
      expect(readdirSync(root)).toEqual(['good.marker']);
      expect(onError).not.toHaveBeenCalled();
    });

    // HFS+ stores a file name in Unicode NFD: an older SDK named the file after an NFC id, and the directory now lists its NFD spelling,
    // which a bundle staged under the NFC id never matches. The id written INSIDE the file is an old key too.
    it('a non-ASCII id whose file name the filesystem normalised to NFD: both spellings are old keys', () => {
      const nfc = 'commande-é:1';
      const nfd = nfc.normalize('NFD');
      expect(nfd).not.toBe(nfc);
      writeFileSync(join(root, `${nfd}.marker`), JSON.stringify(marker(nfc)));
      const listed = createNodeReportMarkerStore(root).list();
      const [name] = readdirSync(root);
      expect(listed.map((m) => [m.request.id, m.supersedes])).toEqual([
        [legacyMarkerKey(nfd), [nfd, nfc]],
      ]);
      expect(name).toBe(`${legacyMarkerKey(nfd)}.marker`);
    });

    it('an id inside the file that is its file name, or not a string, is not repeated as an old key', () => {
      writeFileSync(join(root, 'order:42.marker'), JSON.stringify(marker('order:42')));
      const odd = marker('x');
      writeFileSync(
        join(root, 'my report.marker'),
        JSON.stringify({ ...odd, request: { ...odd.request, id: 7 } }),
      );
      const listed = createNodeReportMarkerStore(root).list();
      expect(listed.map((m) => [m.request.id, m.supersedes]).sort()).toEqual(
        [
          [legacyMarkerKey('order:42'), 'order:42'],
          [legacyMarkerKey('my report'), 'my report'],
        ].sort(),
      );
    });

    // A marker file is JSON anyone could have written: an id inside it that a file CAN be named by is another marker's key, never an
    // old spelling of this one (the NFD case is a name no id can take), so it is not registered as an alias.
    it('an id inside the file that is a valid key (another marker’s) is never an old key', () => {
      const hostile = marker('x');
      writeFileSync(
        join(root, 'order:42.marker'),
        JSON.stringify({ ...hostile, request: { ...hostile.request, id: 'inc1' } }),
      );
      const listed = createNodeReportMarkerStore(root).list();
      expect(listed.map((m) => [m.request.id, m.supersedes])).toEqual([
        [legacyMarkerKey('order:42'), 'order:42'],
      ]);
    });

    it('with the real replay and recovery: a hostile legacy marker naming a live marker’s key costs neither incident', async () => {
      const store = createNodeReportMarkerStore(root);
      store.put(marker('inc1', 1));
      const hostile = marker('x', 1);
      writeFileSync(
        join(root, 'order:42.marker'),
        JSON.stringify({ ...hostile, request: { ...hostile.request, id: 'inc1' } }),
      );
      const storage = createInMemoryChunkStorage();
      createFileChunkBackend(storage, { generation: 1, cleanOtherGenerations: false }).closePart(
        { generation: 1, number: 0 },
        1000,
        0,
      );
      const uploads: string[] = [];
      const pipeline = {
        enqueue: async (bundle: Bundle): Promise<UploadResult> => {
          uploads.push(String((bundle as Bundle & { reportId?: string }).reportId));
          return { ok: true };
        },
        flush: async () => true,
        drop: () => {},
      };
      const replay = createMarkerAwareBundleReplay({ markers: store, pipeline });
      // inc1's own blob, staged by the durable queue: it retires inc1's marker, and only that one
      await replay.pipeline.enqueue({
        request: { summary: 'inc1' } as Bundle['request'],
        body: new Uint8Array([1]),
        fileName: 'p.zip',
        reportId: 'inc1',
      } as Bundle);
      await recoverReports({
        backend: createFileChunkBackend(storage, { generation: 2, cleanOtherGenerations: false }),
        currentGeneration: 2,
        markers: store,
        context: () => ({
          appToken: 'tok',
          environment: {
            platform: { type: 'node', version: '1' },
            runtime: { type: 'node', version: '1' },
            sdk: { version: '0', type: 'javascript' },
          } as never,
          clock: { wallNow: () => 0, monotonicNow: () => 0 },
          fileName: () => 'b.zip',
        }),
        uploadPipeline: pipeline,
        skipReportIds: replay.skipReportIds,
      });
      // each incident once: inc1 from its blob, the legacy one from its marker (under its fresh key)
      expect(uploads).toEqual(['inc1', legacyMarkerKey('order:42')]);
      expect(readdirSync(root)).toEqual([]);
    });

    // A process that dies after writing the new file and before removing the old one leaves both: the next launch writes the SAME key
    // again and lists the incident ONCE (a random fresh key listed it twice: 3000 markers, 3001 uploads).
    it('both the old file and its re-stored copy (a crash between the two steps): listed once, the old file removed', () => {
      const onError = vi.fn();
      const key = legacyMarkerKey('order:42');
      writeFileSync(join(root, 'order:42.marker'), JSON.stringify(marker('order:42')));
      writeFileSync(
        join(root, `${key}.marker`),
        JSON.stringify({ ...marker(key), supersedes: 'order:42' }),
      );
      const listed = createNodeReportMarkerStore(root, onError).list();
      expect(listed.map((m) => [m.request.id, m.supersedes])).toEqual([[key, 'order:42']]);
      expect(readdirSync(root)).toEqual([`${key}.marker`]);
      expect(onError).not.toHaveBeenCalled();
    });

    it('the afterRestore seam runs BETWEEN the two steps: the copy written, the old file still there (the e2e kills a process here)', () => {
      const key = legacyMarkerKey('order:42');
      writeFileSync(join(root, 'order:42.marker'), JSON.stringify(marker('order:42')));
      writeFileSync(join(root, 'ok.marker'), JSON.stringify(marker('ok')));
      const seen: Array<[string, string[]]> = [];
      createNodeReportMarkerStore(root, undefined, {
        afterRestore: (fresh) => seen.push([fresh, readdirSync(root).sort()]),
      }).list();
      expect(seen).toEqual([[key, [`${key}.marker`, 'ok.marker', 'order:42.marker'].sort()]]);
      expect(readdirSync(root).sort()).toEqual([`${key}.marker`, 'ok.marker'].sort());
    });

    // A process killed inside the atomic write leaves its temp file (`<key>.marker.<pid>.tmp`): never a marker, so never listed, and
    // otherwise never removed by anything. The next list() removes it; any other file in the directory is not its business.
    it('a temp file a killed re-store left is removed; other files are left alone', () => {
      const onError = vi.fn();
      const key = legacyMarkerKey('order:42');
      writeFileSync(join(root, 'order:42.marker'), JSON.stringify(marker('order:42')));
      writeFileSync(join(root, `${key}.marker.4242.tmp`), '{"gener');
      writeFileSync(join(root, 'notes.tmp'), 'x');
      writeFileSync(join(root, 'a.marker.tmp'), 'x');
      writeFileSync(join(root, 'a.marker..tmp'), 'x');
      const listed = createNodeReportMarkerStore(root, onError).list();
      expect(listed.map((m) => m.request.id)).toEqual([key]);
      expect(readdirSync(root).sort()).toEqual(
        [`${key}.marker`, 'a.marker.tmp', 'a.marker..tmp', 'notes.tmp'].sort(),
      );
      expect(onError).not.toHaveBeenCalled();
    });

    it('an old file that cannot be re-stored while its copy exists: listed once, and removing the copy removes the old file too', () => {
      const onError = vi.fn();
      const key = legacyMarkerKey('order:42');
      writeFileSync(join(root, 'order:42.marker'), JSON.stringify(marker('order:42')));
      writeFileSync(
        join(root, `${key}.marker`),
        JSON.stringify({ ...marker(key), supersedes: 'order:42' }),
      );
      const store = createNodeReportMarkerStore(root, onError);
      chmodSync(root, 0o500); // neither written nor removed
      let listed: ReportMarker[] = [];
      try {
        listed = store.list();
      } finally {
        chmodSync(root, 0o700);
      }
      expect(listed.map((m) => m.request.id)).toEqual([key]);
      expect(onError).toHaveBeenCalledTimes(1);
      store.remove(key); // recovered: the incident is freed under BOTH keys, or the next launch re-uploads it
      expect(readdirSync(root)).toEqual([]);
    });

    // The old file a key frees is the one ITS OWN latest list() read, once: an older SDK sharing the directory can write `order:42.marker`
    // again later, and that is a new incident, which only a list() may claim.
    it('removing a re-stored key frees the old file its latest list() read, once', () => {
      const key = legacyMarkerKey('order:42');
      const store = createNodeReportMarkerStore(root);
      writeFileSync(join(root, 'order:42.marker'), JSON.stringify(marker('order:42')));
      expect(store.list().map((m) => m.request.id)).toEqual([key]);
      store.remove(key);
      expect(readdirSync(root)).toEqual([]);
      writeFileSync(join(root, 'order:42.marker'), 'a new incident');
      store.remove(key); // spent
      expect(readdirSync(root)).toEqual(['order:42.marker']);

      writeFileSync(join(root, 'order:42.marker'), JSON.stringify(marker('order:42')));
      expect(store.list().map((m) => m.request.id)).toEqual([key]);
      remove(join(root, `${key}.marker`)); // recovered elsewhere
      expect(store.list()).toEqual([]); // this list() read no old file
      writeFileSync(join(root, 'order:42.marker'), 'a new incident');
      store.remove(key);
      expect(readdirSync(root)).toEqual(['order:42.marker']);
    });

    // `rmSync` with `force` still throws EACCES / EPERM / EBUSY: one file that cannot be removed must not fail the whole list.
    it('a purge that fails is told, and the list goes on', () => {
      const onError = vi.fn();
      const store = createNodeReportMarkerStore(root, onError);
      store.put(marker('good'));
      const stuck = join(root, 'stuck.marker');
      mkdirSync(stuck); // not a file: unreadable, so purged; its contents cannot be removed
      writeFileSync(join(stuck, 'inner'), 'x');
      chmodSync(stuck, 0o500);
      let listed: ReportMarker[] = [];
      try {
        listed = store.list();
      } finally {
        chmodSync(stuck, 0o700);
      }
      expect(listed.map((m) => m.request.id)).toEqual(['good']);
      expect(onError).toHaveBeenCalledTimes(2); // the unreadable file, then the failed purge
    });

    it.each([
      ['null', 'null'],
      ['a number', '5'],
      ['no request', '{"generation":1}'],
      ['a null request', '{"generation":1,"request":null}'],
    ])('a file that parses to %s (no request) is purged and told, under any name', (_what, text) => {
      const onError = vi.fn();
      const store = createNodeReportMarkerStore(root, onError);
      writeFileSync(join(root, 'ok-key.marker'), text);
      writeFileSync(join(root, 'order:42.marker'), text);
      expect(store.list()).toEqual([]);
      expect(readdirSync(root)).toEqual([]);
      expect(onError).toHaveBeenCalledTimes(2);
      expect(String(onError.mock.calls[0]?.[0])).toMatch(/holds no request/);
    });

    it('an UNREADABLE file under such a name is purged and told', () => {
      const onError = vi.fn();
      const store = createNodeReportMarkerStore(root, onError);
      writeFileSync(join(root, 'order:42.marker'), '{torn');
      expect(store.list()).toEqual([]);
      expect(readdirSync(root)).toEqual([]);
      expect(onError).toHaveBeenCalledTimes(1);
    });

    it('a re-store that cannot be written is STILL listed under its fresh key, keeps the old file, tells; removing the key frees it', () => {
      const onError = vi.fn();
      const store = createNodeReportMarkerStore(root, onError);
      writeFileSync(join(root, 'order:42.marker'), JSON.stringify(marker('order:42')));
      const fresh = legacyMarkerKey('order:42');
      chmodSync(root, 0o500); // no new file can be created
      let listed: ReturnType<typeof store.list>;
      try {
        listed = store.list();
      } finally {
        chmodSync(root, 0o700);
      }
      expect(listed.map((m) => [m.request.id, m.supersedes, m.request.report.id])).toEqual([
        [fresh, 'order:42', 'order:42'],
      ]);
      expect(readdirSync(root)).toEqual(['order:42.marker']); // nothing written, nothing removed
      expect(onError).toHaveBeenCalledTimes(1);
      store.remove(fresh); // recovery uploaded it: the old file goes with the key it was listed under
      expect(readdirSync(root)).toEqual([]);
    });

    it('a re-store that cannot be written and is NOT removed is listed again by the next launch', () => {
      writeFileSync(join(root, 'order:42.marker'), JSON.stringify(marker('order:42')));
      chmodSync(root, 0o500);
      try {
        createNodeReportMarkerStore(root, vi.fn()).list();
      } finally {
        chmodSync(root, 0o700);
      }
      const next = createNodeReportMarkerStore(root, vi.fn());
      expect(next.list().map((m) => m.request.id)).toEqual([legacyMarkerKey('order:42')]);
      expect(readdirSync(root)).toEqual([`${legacyMarkerKey('order:42')}.marker`]);
    });

    it.each(
      LEGACY.filter((n) => n !== ''),
    )('recovery uploads a legacy %j marker ONCE and frees it', async (name) => {
      writeFileSync(join(root, `${name}.marker`), JSON.stringify(marker(name, 1)));
      const storage = createInMemoryChunkStorage();
      createFileChunkBackend(storage, { generation: 1, cleanOtherGenerations: false }).closePart(
        { generation: 1, number: 0 },
        1000,
        0,
      );
      const bundles: Bundle[] = [];
      const launch = async (): Promise<void> =>
        recoverReports({
          backend: createFileChunkBackend(storage, { generation: 2, cleanOtherGenerations: false }),
          currentGeneration: 2,
          markers: createNodeReportMarkerStore(root),
          context: () => ({
            appToken: 'tok',
            environment: {
              platform: { type: 'node', version: '1' },
              runtime: { type: 'node', version: '1' },
              sdk: { version: '0', type: 'javascript' },
            } as never,
            clock: { wallNow: () => 0, monotonicNow: () => 0 },
            fileName: () => 'b.zip',
          }),
          uploadPipeline: {
            enqueue: async (bundle: Bundle): Promise<UploadResult> => {
              bundles.push(bundle);
              return { ok: true };
            },
          },
        });
      await launch();
      await launch();
      expect(bundles).toHaveLength(1);
      expect(readdirSync(root)).toEqual([]);
    });

    it('recovery uploads an `undefined.marker` ONCE: the next launch finds nothing (its generation is freed)', async () => {
      writeFileSync(join(root, 'undefined.marker'), JSON.stringify(legacy));
      const storage = createInMemoryChunkStorage();
      const old = createFileChunkBackend(storage, { generation: 1, cleanOtherGenerations: false });
      old.closePart({ generation: 1, number: 0 }, 1000, 0);
      const bundles: Bundle[] = [];
      const launch = async (): Promise<void> =>
        recoverReports({
          backend: createFileChunkBackend(storage, { generation: 2, cleanOtherGenerations: false }),
          currentGeneration: 2,
          markers: createNodeReportMarkerStore(root),
          context: () => ({
            appToken: 'tok',
            environment: {
              platform: { type: 'node', version: '1' },
              runtime: { type: 'node', version: '1' },
              sdk: { version: '0', type: 'javascript' },
            } as never,
            clock: { wallNow: () => 0, monotonicNow: () => 0 },
            fileName: () => 'b.zip',
          }),
          uploadPipeline: {
            enqueue: async (bundle: Bundle): Promise<UploadResult> => {
              bundles.push(bundle);
              return { ok: true };
            },
          },
        });
      await launch();
      await launch();
      expect(bundles).toHaveLength(1);
      expect(readdirSync(root)).toEqual([]);
    });
  });

  it('put then list round-trips a marker (keyed by request.id), with attributes + user preserved', () => {
    const store = createNodeReportMarkerStore(root);
    const m = marker('inc-1');
    store.put(m);
    expect(store.list()).toEqual([m]);
  });

  it('keys by request.id so distinct markers coexist; remove drops only the named one', () => {
    const store = createNodeReportMarkerStore(root);
    store.put(marker('a'));
    store.put(marker('b'));
    // Both coexist on disk (distinct files keyed by request.id, not one shared file).
    expect(
      store
        .list()
        .map((m) => m.request.id)
        .sort(),
    ).toEqual(['a', 'b']);
    store.remove('a');
    store.remove('missing'); // no-op
    expect(store.list().map((m) => m.request.id)).toEqual(['b']);
  });

  it('replaces the marker for the same report id', () => {
    const store = createNodeReportMarkerStore(root);
    store.put(marker('a', 1));
    store.put(marker('a', 2)); // same id, newer generation
    const listed = store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.generation).toBe(2);
  });

  it('durably persists across a reopen (a new store instance over the same dir)', () => {
    createNodeReportMarkerStore(root).put(marker('x'));
    // A fresh store over the same directory simulates a relaunch.
    expect(
      createNodeReportMarkerStore(root)
        .list()
        .map((m) => m.request.id),
    ).toEqual(['x']);
  });

  it('skips + purges a corrupt marker file and routes the parse error to onError', () => {
    const onError = vi.fn();
    const store = createNodeReportMarkerStore(root, onError);
    store.put(marker('good'));
    writeFileSync(join(root, 'corrupt.marker'), 'not-json'); // a torn/corrupt marker
    writeFileSync(join(root, 'ignore.txt'), 'unrelated'); // not a marker file
    const listed = store.list();
    expect(listed.map((m) => m.request.id)).toEqual(['good']); // corrupt skipped
    expect(onError).toHaveBeenCalledTimes(1);
    expect(() => statSync(join(root, 'corrupt.marker'))).toThrow(); // purged
    expect(statSync(join(root, 'ignore.txt')).isFile()).toBe(true); // foreign file untouched
  });

  it('defaults onError to a no-op (a corrupt marker is silently skipped + purged)', () => {
    const store = createNodeReportMarkerStore(root); // no onError
    writeFileSync(join(root, 'corrupt.marker'), '{bad');
    expect(() => store.list()).not.toThrow();
    expect(store.list()).toEqual([]);
  });
});
