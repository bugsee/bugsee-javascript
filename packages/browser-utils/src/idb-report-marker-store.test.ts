import { legacyMarkerKey, type ReportMarker } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import type { AsyncBlobStore } from './idb';
import { createPersistentReportMarkerStore } from './idb-report-marker-store';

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
      signatures: ['s'],
    },
  },
  attributes: { plan: 'pro' },
  userIdentifier: 'u@e.com',
});
const enc = (m: ReportMarker): Uint8Array => new TextEncoder().encode(JSON.stringify(m));
const decode = (b: Uint8Array): ReportMarker =>
  JSON.parse(new TextDecoder().decode(b)) as ReportMarker;

// A fake AsyncBlobStore over a Map, recording calls; loadAll is overridable for hydration-timing tests.
function fakeBlob(initial: Array<[string, Uint8Array]> = []) {
  const map = new Map(initial);
  const calls = { put: [] as string[], remove: [] as string[] };
  const blob: AsyncBlobStore = {
    loadAll: () => Promise.resolve([...map.entries()]),
    put: (id, b) => {
      calls.put.push(id);
      map.set(id, b);
      return Promise.resolve();
    },
    remove: (id) => {
      calls.remove.push(id);
      map.delete(id);
      return Promise.resolve();
    },
  };
  return { blob, map, calls };
}

describe('createPersistentReportMarkerStore', () => {
  it('serves put/list synchronously (keyed by request.id) and persists the encoded marker through', async () => {
    const { blob, map, calls } = fakeBlob();
    const store = createPersistentReportMarkerStore(blob);
    const m = marker('inc-1');
    store.put(m);
    expect(store.list()).toEqual([m]); // mirror is synchronous, returns the marker
    await store.whenReady;
    expect(calls.put).toEqual(['inc-1']); // persisted under request.id
    expect(map.get('inc-1')).toEqual(enc(m));
  });

  it('removes by id from the mirror and persists the removal', async () => {
    const { blob, map, calls } = fakeBlob();
    const store = createPersistentReportMarkerStore(blob);
    store.put(marker('a'));
    store.put(marker('b'));
    store.remove('a');
    expect(store.list().map((m) => m.request.id)).toEqual(['b']);
    await Promise.resolve();
    expect(calls.remove).toEqual(['a']);
    expect(map.has('a')).toBe(false);
  });

  it('hydrates + decodes durable markers on open (recovery sees a prior run’s incidents)', async () => {
    const { blob } = fakeBlob([
      ['old-1', enc(marker('old-1', 100))],
      ['old-2', enc(marker('old-2', 200))],
    ]);
    const store = createPersistentReportMarkerStore(blob);
    await store.whenReady;
    expect(
      store
        .list()
        .map((m) => [m.request.id, m.generation])
        .sort(),
    ).toEqual([
      ['old-1', 100],
      ['old-2', 200],
    ]);
  });

  // A marker is KEYED by its storage key: recovery removes it by `request.id`, so a persisted marker whose JSON id is missing or differs
  // (written before round 8 by a forwarded report without one) would never be removed and would be rebuilt on every launch.
  it('hydrates a marker under its STORAGE key, whatever id its JSON carries, so removing that key frees it', async () => {
    const legacy = new TextEncoder().encode(
      JSON.stringify({ ...marker('x'), request: { ...marker('x').request, id: undefined } }),
    );
    const { blob, map } = fakeBlob([
      ['undefined', legacy],
      ['file-key', enc(marker('other-id'))],
    ]);
    const store = createPersistentReportMarkerStore(blob);
    await store.whenReady;
    expect(
      store
        .list()
        .map((m) => m.request.id)
        .sort(),
    ).toEqual(['file-key', 'undefined']);
    for (const m of store.list()) store.remove(m.request.id);
    await vi.waitFor(() => expect(map.size).toBe(0));
    expect(store.list()).toEqual([]);
  });

  // origin/main stored a marker under whatever `request.id` a `before` returned, unchecked ('order:42', 'my report', '.x', '', an id
  // over 128 chars) and recovered it. Such a marker is the application's incident: RE-STORED under `legacyMarkerKey(key)` (the new one
  // written, THEN the old removed) and listed under it, so recovery uploads it once and frees it. Only one that cannot be read is purged.
  const LEGACY = ['order:42', 'my report', '.x', '', 'a'.repeat(129), '../escape'];

  it('re-stores a readable marker under a key no id can take: its legacy key, the old one as `supersedes`, the old key removed after', async () => {
    const onError = vi.fn();
    const { blob, map, calls } = fakeBlob([
      ['good', enc(marker('good'))],
      ...LEGACY.map((key) => [key, enc(marker(key))] as [string, Uint8Array]),
    ]);
    const store = createPersistentReportMarkerStore(blob, onError);
    await store.whenReady;
    const listed = store.list();
    expect(listed).toHaveLength(LEGACY.length + 1);
    const fresh = listed.filter((m) => m.request.id !== 'good');
    expect(fresh.map((m) => [m.request.id, m.supersedes, m.request.report.id]).sort()).toEqual(
      LEGACY.map((key) => [legacyMarkerKey(key), key, key]).sort(),
    );
    await vi.waitFor(() => expect([...calls.remove].sort()).toEqual([...LEGACY].sort()));
    expect([...map.keys()].sort()).toEqual(['good', ...fresh.map((m) => m.request.id)].sort());
    for (const m of fresh) expect(decode(map.get(m.request.id) as Uint8Array)).toEqual(m); // persisted re-keyed
    expect(onError).not.toHaveBeenCalled();
    // The next launch reads them under the fresh keys; removing those frees them.
    const next = createPersistentReportMarkerStore(blob, onError);
    await next.whenReady;
    expect(
      next
        .list()
        .map((m) => m.request.id)
        .sort(),
    ).toEqual(listed.map((m) => m.request.id).sort());
    for (const m of fresh) next.remove(m.request.id);
    await vi.waitFor(() => expect([...map.keys()]).toEqual(['good']));
  });

  // Quota: the re-store keeps failing. The marker is still listed (this launch recovers it), and removing it by its new key removes the
  // OLD key too, or every launch would upload the incident again (1, 2, 3 uploads).
  it('a re-store that cannot be written keeps the old key and tells; removing the new key removes the old one', async () => {
    const onError = vi.fn();
    const { blob, map } = fakeBlob([['order:42', enc(marker('order:42'))]]);
    const failing: AsyncBlobStore = { ...blob, put: () => Promise.reject(new Error('quota')) };
    const store = createPersistentReportMarkerStore(failing, onError);
    await store.whenReady;
    const key = legacyMarkerKey('order:42');
    expect(store.list().map((m) => m.request.id)).toEqual([key]); // listed for this launch's recovery (in the mirror)
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(new Error('quota')));
    expect([...map.keys()]).toEqual(['order:42']); // not removed: nothing else holds it
    store.remove(key); // recovered
    await vi.waitFor(() => expect(map.size).toBe(0));
    const next = createPersistentReportMarkerStore(failing, onError);
    await next.whenReady;
    expect(next.list()).toEqual([]); // the next launch does not upload it again
  });

  // A page closed after the new key was written and before the old one was removed leaves both: the SAME key is written again and the
  // incident listed ONCE.
  it('both the old key and its re-stored copy (closed between the two steps): listed once, the old key removed', async () => {
    const onError = vi.fn();
    const key = legacyMarkerKey('order:42');
    const { blob, map } = fakeBlob([
      ['order:42', enc(marker('order:42'))],
      [key, enc({ ...marker(key), supersedes: 'order:42' })],
    ]);
    const store = createPersistentReportMarkerStore(blob, onError);
    await store.whenReady;
    expect(store.list().map((m) => [m.request.id, m.supersedes])).toEqual([[key, 'order:42']]);
    await vi.waitFor(() => expect([...map.keys()]).toEqual([key]));
    expect(onError).not.toHaveBeenCalled();
  });

  it('a live write of the re-stored key during hydration wins: the old key is not re-applied over it', async () => {
    const key = legacyMarkerKey('order:42');
    const { blob, map } = fakeBlob([['order:42', enc(marker('order:42'))]]);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow: AsyncBlobStore = { ...blob, loadAll: () => gate.then(() => blob.loadAll()) };
    const store = createPersistentReportMarkerStore(slow);
    store.remove(key); // e.g. a recovery that already settled it, before hydration finished
    release();
    await store.whenReady;
    expect(store.list()).toEqual([]);
    await vi.waitFor(() => expect(map.size).toBe(0)); // the old key goes with it
  });

  // The old key a new key frees is the one hydration read, once: a tab still running an older SDK can store `order:42` again later,
  // and that is a new incident, which only the next hydration may claim.
  it('removing a re-stored key frees its old key once', async () => {
    const key = legacyMarkerKey('order:42');
    const { blob, map } = fakeBlob([['order:42', enc(marker('order:42'))]]);
    const store = createPersistentReportMarkerStore(blob);
    await store.whenReady;
    await vi.waitFor(() => expect([...map.keys()]).toEqual([key]));
    store.remove(key);
    await vi.waitFor(() => expect(map.size).toBe(0));
    await blob.put('order:42', enc(marker('order:42'))); // a new incident under the old key
    store.remove(key); // spent
    await Promise.resolve();
    await Promise.resolve();
    expect([...map.keys()]).toEqual(['order:42']);
  });

  it('purges an UNREADABLE marker under such a key, and tells', async () => {
    const onError = vi.fn();
    const { blob, map } = fakeBlob([['order:42', new TextEncoder().encode('{torn')]]);
    const store = createPersistentReportMarkerStore(blob, onError);
    await store.whenReady;
    expect(store.list()).toEqual([]);
    await vi.waitFor(() => expect(map.size).toBe(0));
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['null', 'null'],
    ['a number', '5'],
    ['no request', '{"generation":1}'],
    ['a null request', '{"generation":1,"request":null}'],
  ])('purges a marker that parses to %s (no request), under any key, and tells', async (_what, text) => {
    const onError = vi.fn();
    const bytes = new TextEncoder().encode(text);
    const { blob, map } = fakeBlob([
      ['ok-key', bytes],
      ['order:42', bytes],
    ]);
    const store = createPersistentReportMarkerStore(blob, onError);
    await store.whenReady;
    expect(store.list()).toEqual([]);
    await vi.waitFor(() => expect(map.size).toBe(0));
    expect(onError).toHaveBeenCalledTimes(2);
    expect(String(onError.mock.calls[0]?.[0])).toMatch(/holds no request/);
  });

  it('refuses to store a marker under an id that is not a plain token (nothing written)', async () => {
    const { blob, calls } = fakeBlob();
    const store = createPersistentReportMarkerStore(blob);
    for (const id of [undefined, '', '../x', 7]) {
      expect(() => store.put(marker(id as string))).toThrow(
        `Bugsee: a report marker needs an id that is a plain token, not ${JSON.stringify(id) ?? 'undefined'}`,
      );
    }
    await store.whenReady;
    expect(calls.put).toEqual([]);
    expect(store.list()).toEqual([]);
  });

  it('drops + purges a corrupt persisted marker during hydration, routing it to onError', async () => {
    const onError = vi.fn();
    const { blob, map, calls } = fakeBlob([
      ['good', enc(marker('good'))],
      ['bad', new TextEncoder().encode('not-json')],
    ]);
    const store = createPersistentReportMarkerStore(blob, onError);
    await store.whenReady;
    expect(store.list().map((m) => m.request.id)).toEqual(['good']); // corrupt skipped
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
    await vi.waitFor(() => expect(calls.remove).toEqual(['bad'])); // purged from durable storage
    expect(map.has('bad')).toBe(false);
  });

  it('does not decode/purge a corrupt persisted marker for an id a live op already touched', async () => {
    // The `touched` guard must run BEFORE the decode: a live op wins, so a corrupt persisted value for
    // that same id is never decoded (no spurious onError) nor purged out from under the live op.
    const onError = vi.fn();
    let resolveLoad: (entries: Array<[string, Uint8Array]>) => void = () => {};
    const removed: string[] = [];
    const blob: AsyncBlobStore = {
      loadAll: () => new Promise((resolve) => (resolveLoad = resolve)),
      put: () => Promise.resolve(),
      remove: (id) => {
        removed.push(id);
        return Promise.resolve();
      },
    };
    const store = createPersistentReportMarkerStore(blob, onError);
    const live = marker('x', 7);
    store.put(live); // touches 'x' before hydration resolves
    resolveLoad([['x', new TextEncoder().encode('corrupt')]]); // a corrupt persisted 'x' arrives
    await store.whenReady;
    expect(store.list()).toEqual([live]); // the live marker stands
    expect(onError).not.toHaveBeenCalled(); // corrupt 'x' skipped (touched) — never decoded
    expect(removed).toEqual([]); // and not purged out from under the live put
  });

  it('a live put during hydration wins over a stale persisted marker for the same id', async () => {
    let resolveLoad: (entries: Array<[string, Uint8Array]>) => void = () => {};
    const blob: AsyncBlobStore = {
      loadAll: () => new Promise((resolve) => (resolveLoad = resolve)),
      put: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    };
    const store = createPersistentReportMarkerStore(blob);
    const live = marker('x', 999);
    store.put(live); // live put before hydration resolves
    resolveLoad([['x', enc(marker('x', 1))]]); // a stale persisted 'x' arrives during hydration
    await store.whenReady;
    expect(store.list()).toEqual([live]); // the live put is NOT clobbered
  });

  it('a remove during hydration is not undone by a stale persisted marker', async () => {
    let resolveLoad: (entries: Array<[string, Uint8Array]>) => void = () => {};
    const blob: AsyncBlobStore = {
      loadAll: () => new Promise((resolve) => (resolveLoad = resolve)),
      put: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    };
    const store = createPersistentReportMarkerStore(blob);
    store.remove('x'); // remove before hydration resolves
    resolveLoad([['x', enc(marker('x'))]]); // the stale persisted 'x' must NOT resurrect it
    await store.whenReady;
    expect(store.list()).toEqual([]);
  });

  it('surfaces a persistence (put) failure to the CALLER, without throwing synchronously', async () => {
    const onError = vi.fn();
    const blob: AsyncBlobStore = {
      loadAll: () => Promise.resolve([]),
      put: () => Promise.reject(new Error('quota exceeded')),
      remove: () => Promise.resolve(),
    };
    const store = createPersistentReportMarkerStore(blob, onError);
    const written = store.put(marker('a')); // does not throw; the mirror still holds it
    expect(store.list().map((m) => m.request.id)).toEqual(['a']);
    // Reported through the RETURN value now, not swallowed to the sink — the client uses it to tell
    // whether the incident survives the page. `remove` and hydration still route to `onError`, since
    // neither has a caller that can act on the answer.
    await expect(written).rejects.toThrow('quota exceeded');
    expect(onError).not.toHaveBeenCalled();
  });

  it('routes a removal failure to onError without throwing', async () => {
    const onError = vi.fn();
    const blob: AsyncBlobStore = {
      loadAll: () => Promise.resolve([]),
      put: () => Promise.resolve(),
      remove: () => Promise.reject(new Error('remove failed')),
    };
    const store = createPersistentReportMarkerStore(blob, onError);
    store.remove('a'); // no throw
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.any(Error)));
  });

  it('routes a hydration failure to onError, leaving an empty (but usable) mirror', async () => {
    const onError = vi.fn();
    const blob: AsyncBlobStore = {
      loadAll: () => Promise.reject(new Error('hydration failed')),
      put: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    };
    const store = createPersistentReportMarkerStore(blob, onError);
    await store.whenReady; // resolves despite the failure
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
    expect(store.list()).toEqual([]); // empty mirror, still operable
    store.put(marker('a'));
    expect(store.list().map((m) => m.request.id)).toEqual(['a']);
  });

  // Round 19, finding 1: recovery must know whether `list()` is every marker the store holds, or only part of them.
  describe('hydration: whether the mirror is complete', () => {
    it('a load that resolves (a store with no status) is complete', async () => {
      const { blob } = fakeBlob([['a', enc(marker('a'))]]);
      const store = createPersistentReportMarkerStore(blob);
      expect(await store.hydration).toEqual({ complete: true });
      expect(store.list().map((m) => m.request.id)).toEqual(['a']);
    });

    it('a load that fails is NOT complete (the mirror is empty, not "no markers")', async () => {
      const onError = vi.fn();
      const blob: AsyncBlobStore = {
        loadAll: () => Promise.reject(new Error('hydration failed')),
        put: () => Promise.resolve(),
        remove: () => Promise.resolve(),
      };
      const store = createPersistentReportMarkerStore(blob, onError);
      expect(await store.hydration).toEqual({ complete: false });
      expect(onError).toHaveBeenCalledTimes(1);
    });

    it("a store's own status is passed on: partial, with when it answers late; the entries it had are hydrated", async () => {
      const late = Promise.resolve();
      const loadAll = vi.fn(() => Promise.resolve([]));
      const blob: AsyncBlobStore = {
        loadAll,
        loadAllStatus: () =>
          Promise.resolve({ entries: [['a', enc(marker('a'))]], complete: false, late }),
        put: () => Promise.resolve(),
        remove: () => Promise.resolve(),
      };
      const store = createPersistentReportMarkerStore(blob);
      const hydration = await store.hydration;
      expect(hydration.complete).toBe(false);
      expect(hydration.late).toBe(late);
      expect(store.list().map((m) => m.request.id)).toEqual(['a']);
      expect(loadAll).not.toHaveBeenCalled(); // ONE load, the one with a status
    });

    it('a complete status carries nothing late', async () => {
      const blob: AsyncBlobStore = {
        loadAll: () => Promise.resolve([]),
        loadAllStatus: () => Promise.resolve({ entries: [], complete: true }),
        put: () => Promise.resolve(),
        remove: () => Promise.resolve(),
      };
      expect(await createPersistentReportMarkerStore(blob).hydration).toEqual({ complete: true });
    });

    it('`whenReady` settles with the hydration', async () => {
      let answer: (entries: Array<[string, Uint8Array]>) => void = () => {};
      const blob: AsyncBlobStore = {
        loadAll: () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
        put: () => Promise.resolve(),
        remove: () => Promise.resolve(),
      };
      const store = createPersistentReportMarkerStore(blob);
      let ready = false;
      void store.whenReady.then(() => {
        ready = true;
      });
      await Promise.resolve();
      expect(ready).toBe(false);
      answer([['a', enc(marker('a'))]]);
      await store.whenReady;
      expect(store.list()).toHaveLength(1);
    });
  });

  it('defaults onError to a no-op (a failure does not crash without an onError)', async () => {
    const blob: AsyncBlobStore = {
      loadAll: () => Promise.resolve([]),
      put: () => Promise.reject(new Error('boom')),
      remove: () => Promise.resolve(),
    };
    const store = createPersistentReportMarkerStore(blob); // no onError
    expect(() => store.put(marker('a'))).not.toThrow();
    await Promise.resolve();
  });
});

describe('createPersistentReportMarkerStore — a failed marker write reaches the CALLER', () => {
  // The marker is the only trace of an incident whose bundle never reached durable storage, and it also
  // pins that incident's capture generation against the recovery sweep. Swallowing its write failure to
  // `onError` meant the client kept a marker that existed only in the in-memory mirror — which dies with
  // the page. On the browser tier the dominant failure is quota exhaustion, and the marker lives in the
  // SAME database as the bundle, so it is exactly the case where both writes fail together.
  const failing = (error: Error): AsyncBlobStore => ({
    loadAll: () => Promise.resolve([]),
    put: () => Promise.reject(error),
    remove: () => Promise.resolve(),
  });

  it('returns a promise that REJECTS when the durable marker write fails', async () => {
    const onError = vi.fn();
    const store = createPersistentReportMarkerStore(
      failing(new Error('QuotaExceededError')),
      onError,
    );
    await expect(store.put(marker('a'))).rejects.toThrow('QuotaExceededError');
    expect(onError).not.toHaveBeenCalled(); // reported by the caller, once, not twice
    expect(store.list()).toEqual([marker('a')]); // the mirror still serves this run
  });

  it('resolves once the marker is durable — the positive control', async () => {
    const store = createPersistentReportMarkerStore({
      loadAll: () => Promise.resolve([]),
      put: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    });
    await expect(store.put(marker('a'))).resolves.toBeUndefined();
  });

  it('survives put AND remove failures with no onError supplied', async () => {
    // Two things, and only one of them is an assertion. (1) `put` is public API on an injectable store,
    // so a caller that IGNORES the returned promise must not have the SDK emit an `unhandledrejection`
    // into the host page — that property is enforced by the runner's unhandled-rejection reporter, not
    // by the `not.toThrow()` below, which cannot fail because neither fake throws synchronously.
    // (2) `remove` has no caller that can act on its failure, so it still routes to the sink — and with
    // no `onError` supplied that is the DEFAULTED no-op, which is the only path that reaches it now that
    // `put` reports through its return value.
    const store = createPersistentReportMarkerStore({
      loadAll: () => Promise.resolve([]),
      put: () => Promise.reject(new Error('boom')),
      remove: () => Promise.reject(new Error('remove boom')),
    });
    expect(() => store.put(marker('a'))).not.toThrow();
    expect(() => store.remove('a')).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    // The put rejection IS observable to a caller that keeps it — that half is a real assertion.
    await expect(store.put(marker('b'))).rejects.toThrow('boom');
  });
});
