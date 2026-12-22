// The page `legacy-cleanup.browser.e2e.ts` drives, in REAL Chromium / Firefox / WebKit, one origin at a time. It is a toolbox, not a story:
// `window.__LC__` seeds the layout a pre-#591 SDK left in the origin's DEFAULT IndexedDB, plays an OLDER tab (a raw connection to that
// database, optionally the older SDK's Web Lock, a journal it rewrites), runs the REAL `createCoexistence` of this branch the way a
// launch does (real IndexedDB, real Web Locks, real localStorage), and reports what the page's storage holds. Several pages of one browser
// context are several tabs of one origin.
//
// The three BUCKET modes of a run: `real` (`navigator.storageBuckets`, Chromium 122+), `sim` (a factory that maps every database name into the
// DEFAULT IndexedDB under a `sim-bucket:` prefix: the same two-universe shape on an engine with no buckets, the legacy databases stay
// the origin's own), and `none` (`storageBuckets: null`: the SDK writes the default database itself, as in Firefox and WebKit).

import { launch } from '@bugsee/browser';
import {
  captureDatabaseName,
  coexistenceDatabaseName,
  createCoexistence,
  createIdbBlobStore,
  createIdbKeyedStore,
  type DeadSiblingRecovery,
  hashToken,
  instanceLockName,
  type LegacyCleanupOutcome,
  markerDatabaseName,
} from '@bugsee/browser-utils';
import {
  assembleBundle,
  createReportingRequest,
  encodeRequestForMarker,
  serializeBundle,
} from '@bugsee/core';

export type BucketMode = 'real' | 'sim' | 'none';

export interface RunSpec {
  bucket: BucketMode;
  minAgeMs: number;
  /** Whether the upload pipeline accepts a bundle (false: the upload failed, the bundle stays queued). Default true. */
  uploadOk?: boolean;
  /** Stay alive after the run (hold the instance locks), as an open new-SDK tab does. */
  hold?: boolean;
  /** Skip the cleanup option (the default of a shipped SDK). */
  cleanup?: boolean;
}
export interface RunResult {
  outcome: LegacyCleanupOutcome | undefined;
  /** The summaries delivered (`bundle:` staged, `marker:` rebuilt from a marker), in order. */
  delivered: string[];
  errors: string[];
}
export interface Inspection {
  defaultDatabases: string[];
  /** Keys of each legacy database that exists. */
  legacyKeys: Record<string, string[]>;
  held: string[];
  storage: string[];
}

const TOKEN = 'legacy-cleanup-e2e';
const HASH = hashToken(TOKEN);
const enc = new TextEncoder();

const environment = {
  platform: { type: 'web' as const, version: '1' },
  runtime: { type: 'web' as const, version: '' },
  sdk: { version: '0.0.0', type: 'javascript' as const },
};
const bundleBytes = (summary: string): Uint8Array => {
  const request = createReportingRequest({
    source: { type: 'crash', mechanism: 'uncaught' },
    id: summary,
    summary,
  });
  const bundle = assembleBundle(request, new Map(), {
    appToken: TOKEN,
    environment,
    attributes: {},
    clock: { wallNow: () => Date.now(), monotonicNow: () => performance.now() },
  });
  return serializeBundle({ ...bundle, reportId: summary });
};
const markerBytes = (summary: string): Uint8Array =>
  enc.encode(
    JSON.stringify({
      generation: 9,
      request: encodeRequestForMarker(
        createReportingRequest({
          source: { type: 'crash', mechanism: 'uncaught' },
          id: summary,
          summary,
        }),
      ),
      attributes: {},
      userIdentifier: null,
    }),
  );

const defaultBundles = () => createIdbBlobStore({ databaseName: coexistenceDatabaseName(TOKEN) });
const defaultMarkers = () =>
  createIdbBlobStore({ databaseName: markerDatabaseName(TOKEN), storeName: 'markers' });
const defaultChunks = () =>
  createIdbKeyedStore({ databaseName: captureDatabaseName(TOKEN), storeName: 'capture' });

let oldConnection: IDBDatabase | undefined;
let releaseOldLock: (() => void) | undefined;
let live: ReturnType<typeof createCoexistence> | undefined;
const extraLocks: Array<() => void> = [];

const api = {
  token: TOKEN,

  /** What a pre-#591 SDK left, in the DEFAULT database: a staged bundle, and/or a marker with its chunk. */
  async seed(spec: { id: string; bundle?: string; marker?: string; chunk?: boolean }) {
    if (spec.bundle !== undefined) {
      const store = defaultBundles();
      await store.put(`${spec.id}/staged-1`, bundleBytes(spec.bundle));
      store.close?.();
    }
    if (spec.marker !== undefined) {
      const store = defaultMarkers();
      await store.put(`${spec.id}/${spec.marker}`, markerBytes(spec.marker));
      store.close?.();
    }
    if (spec.chunk === true) {
      const store = defaultChunks();
      await store.put(`${spec.id}/m/9/0`, new Uint8Array([1]));
      store.close?.();
    }
  },

  /** An OLDER tab: an open connection to the default bundle database, optionally its Web Lock (the older SDK's). */
  async oldTab(spec: { id: string; ignoreVersionChange?: boolean; takeLock?: boolean }) {
    oldConnection = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(coexistenceDatabaseName(TOKEN), 1);
      request.onupgradeneeded = () => request.result.createObjectStore('bundles');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        // The older SDK's own handler closes on versionchange; a still older build, or a tab mid-transaction, may not.
        if (spec.ignoreVersionChange !== true) db.onversionchange = () => db.close();
        resolve(db);
      };
    });
    if (spec.takeLock !== false) {
      await new Promise<void>((granted) => {
        void navigator.locks.request(instanceLockName(TOKEN, spec.id), () => {
          granted();
          return new Promise<void>((release) => {
            releaseOldLock = release;
          });
        });
      });
    }
  },
  /** The older tab writes a staged bundle through its open connection. */
  oldWrite(spec: { id: string; summary: string; key?: string }): Promise<void> {
    const db = oldConnection as IDBDatabase;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('bundles', 'readwrite');
      tx.objectStore('bundles').put(
        bundleBytes(spec.summary),
        `${spec.id}/${spec.key ?? 'staged-late'}`,
      );
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  },
  /** The older tab journals a pending marker in localStorage (what it does before its IndexedDB commit). */
  oldJournal(spec: { id: string; marker: string }) {
    localStorage.setItem(
      `${markerDatabaseName(TOKEN)}:p:${spec.id}/${spec.marker}`,
      `${Date.now()}|${new TextDecoder().decode(markerBytes(spec.marker))}`,
    );
  },
  oldClose() {
    oldConnection?.close();
    oldConnection = undefined;
    releaseOldLock?.();
    releaseOldLock = undefined;
  },
  /** Hold a Web Lock by name for the life of the page (an instance of any SDK generation). */
  holdLock(name: string): Promise<void> {
    return new Promise<void>((granted) => {
      void navigator.locks.request(name, () => {
        granted();
        return new Promise<void>((release) => extraLocks.push(release));
      });
    });
  },
  /** An instance of the NEW SDK that stays alive: both of its locks (what `createCoexistence` takes), no data. */
  async newTabAlive() {
    await api.holdLock(instanceLockName(TOKEN, 'newtab'));
    await api.holdLock(`bugsee/bucket/${HASH}/newtab`);
  },

  /** One launch's coexistence: scan, recover, (opt-in) cleanup. */
  async run(spec: RunSpec): Promise<RunResult> {
    const delivered: string[] = [];
    const errors: string[] = [];
    const bucketManager =
      spec.bucket === 'none'
        ? null
        : spec.bucket === 'sim'
          ? {
              open: () =>
                Promise.resolve({
                  indexedDB: {
                    open: (name: string, version?: number) =>
                      indexedDB.open(`sim-bucket:${name}`, version),
                  } as unknown as IDBFactory,
                }),
            }
          : undefined; // the real `navigator.storageBuckets`
    const coex = createCoexistence({
      appToken: TOKEN,
      persist: true,
      captureRecovery: true,
      ...(bucketManager !== undefined ? { storageBuckets: bucketManager } : {}),
      onError: (error) => errors.push(String(error)),
      journal: { loadTimeoutMs: 2000 },
      ...(spec.cleanup === false
        ? {}
        : { deleteDrainedLegacyDatabases: { minAgeMs: spec.minAgeMs } }),
    });
    const ok = spec.uploadOk !== false;
    await coex.recoverDeadSiblings({
      uploadPipeline: {
        enqueue: (bundle) => {
          // survives the page: a delivery counted here cannot be lost to a close or reload (best effort: a page with no usable localStorage keeps none)
          const mark = `lc-delivered:${(bundle as { request: { summary?: string } }).request.summary}`;
          try {
            if (ok)
              localStorage.setItem(mark, String(Number(localStorage.getItem(mark) ?? '0') + 1));
          } catch {
            // no localStorage to count in
          }
          if (ok)
            delivered.push(
              `bundle:${(bundle as { request: { summary?: string } }).request.summary}`,
            );
          return Promise.resolve({ ok });
        },
        flush: () => Promise.resolve(true),
        drop: () => {},
      },
      recoverReportsForSibling: async ({ markers, captureView }: DeadSiblingRecovery) => {
        for (const marker of markers.list()) {
          delivered.push(`marker:${String(marker.request.id)}`);
          markers.remove(String(marker.request.id));
        }
        await captureView.deletePrefix('');
        await new Promise((resolve) => setTimeout(resolve, 30)); // the retire commits
      },
    });
    await coex.lateRecovery();
    const outcome = await coex.legacyCleanup();
    if (spec.hold === true) live = coex;
    else coex.release();
    return { outcome, delivered, errors };
  },
  /** The REAL SDK, launched the way an integrator does, with the opt-in. Resolves once its recovery had time to run. */
  async launchSdk(spec: { minAgeMs: number; enable: boolean }): Promise<{ errors: string[] }> {
    const errors: string[] = [];
    const endpoint = (window as unknown as { __E2E_COLLECTOR__?: string })
      .__E2E_COLLECTOR__ as string;
    const client = await launch(TOKEN, {
      endpoint,
      appVersion: '1.0.0',
      appBuild: '1',
      persist: true,
      ...(spec.enable ? { deleteDrainedLegacyDatabases: { minAgeMs: spec.minAgeMs } } : {}),
      onError: (error: unknown) => errors.push(String(error)),
    });
    await new Promise((resolve) => setTimeout(resolve, 1500)); // the launch recovery, and the cleanup behind it
    await client.flush();
    return { errors };
  },
  releaseLive() {
    live?.release();
    live = undefined;
  },

  async inspect(): Promise<Inspection> {
    const defaultDatabases = (await indexedDB.databases()).map((d) => d.name ?? '').sort();
    const legacyKeys: Record<string, string[]> = {};
    if (defaultDatabases.includes(coexistenceDatabaseName(TOKEN))) {
      const store = defaultBundles();
      legacyKeys[coexistenceDatabaseName(TOKEN)] = (await store.loadAll()).map(([k]) => k);
      store.close?.();
    }
    if (defaultDatabases.includes(markerDatabaseName(TOKEN))) {
      const store = defaultMarkers();
      legacyKeys[markerDatabaseName(TOKEN)] = (await store.loadAll()).map(([k]) => k);
      store.close?.();
    }
    if (defaultDatabases.includes(captureDatabaseName(TOKEN))) {
      const store = defaultChunks();
      legacyKeys[captureDatabaseName(TOKEN)] = await store.keys('');
      store.close?.();
    }
    const state = await navigator.locks.query();
    let storage: string[] = [];
    try {
      storage = Object.keys(localStorage).sort();
    } catch {
      storage = ['<localStorage unreadable>'];
    }
    return {
      defaultDatabases,
      legacyKeys,
      held: (state.held ?? []).map((l) => l.name ?? '').sort(),
      storage,
    };
  },
  /** Fill localStorage until it throws (the origin's ~5 MB), keeping what was there. Returns the bytes written. */
  fillLocalStorage(): number {
    let written = 0;
    const chunk = 'x'.repeat(64 * 1024);
    let size = chunk.length;
    for (let i = 0; size >= 1 && i < 4096; i += 1) {
      try {
        localStorage.setItem(`filler-${i}`, 'x'.repeat(size));
        written += size;
      } catch {
        size = Math.floor(size / 2); // the quota: fill the remaining space with smaller pieces, down to nothing
      }
    }
    return written;
  },
  /** Every delivery any run made (summary -> times), kept in localStorage so it survives a closed page. */
  deliveredLog(): Record<string, number> {
    const log: Record<string, number> = {};
    for (const key of Object.keys(localStorage))
      if (key.startsWith('lc-delivered:'))
        log[key.slice('lc-delivered:'.length)] = Number(localStorage.getItem(key));
    return log;
  },
  /** localStorage keys alone: reading them opens no database. */
  localKeys(): string[] {
    return Object.keys(localStorage).sort();
  },
  /** `indexedDB.databases()` alone: it never opens (and so never queues behind) a database. */
  async listDatabases(): Promise<string[]> {
    return (await indexedDB.databases()).map((d) => d.name ?? '').sort();
  },
  clearFiller() {
    for (const key of Object.keys(localStorage))
      if (key.startsWith('filler-')) localStorage.removeItem(key);
  },

  /** RESEARCH PROBES, no SDK: what this engine does with a blocked/queued delete and with Web Locks. */
  async probeBlockedDelete(): Promise<Record<string, unknown>> {
    const name = `probe-${Math.random().toString(36).slice(2)}`;
    const log: string[] = [];
    const t0 = performance.now();
    const stamp = (what: string): void =>
      void log.push(`${Math.round(performance.now() - t0)}ms ${what}`);
    const opened = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('s');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    let versionChange = false;
    opened.onversionchange = (event) => {
      versionChange = true;
      stamp(`versionchange newVersion=${String((event as IDBVersionChangeEvent).newVersion)}`);
      // deliberately NOT closing: an old tab that ignores it
    };
    const events: string[] = [];
    const deletion = indexedDB.deleteDatabase(name);
    const done = new Promise<string>((resolve) => {
      deletion.onblocked = () => {
        events.push('blocked');
        stamp('blocked');
      };
      deletion.onsuccess = () => {
        events.push('success');
        stamp('delete success');
        resolve('success');
      };
      deletion.onerror = () => {
        events.push('error');
        resolve('error');
      };
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    const beforeClose = [...events];
    // while the delete is queued: may the open connection still WRITE, and may a NEW open proceed?
    let writeWhileQueued = 'n/a';
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = opened.transaction('s', 'readwrite');
        tx.objectStore('s').put('v', 'k');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
      writeWhileQueued = 'ok';
    } catch (error) {
      writeWhileQueued = String(error);
    }
    let newOpenSettledWhileQueued = 'pending';
    const newOpen = new Promise<string>((resolve) => {
      const request = indexedDB.open(name, 1);
      request.onsuccess = () => {
        request.result.close();
        resolve('opened');
      };
      request.onerror = () => resolve('error');
      request.onblocked = () => resolve('blocked');
    });
    const race = await Promise.race([
      newOpen,
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 400)),
    ]);
    newOpenSettledWhileQueued = race;
    opened.close();
    stamp('connection closed');
    const final = await Promise.race([
      done,
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 4000)),
    ]);
    const survived = (await indexedDB.databases()).some((d) => d.name === name);
    // the write the old connection made while the delete was queued: is it still there?
    return {
      versionChange,
      eventsBeforeClose: beforeClose,
      writeWhileQueued,
      newOpenWhileQueued: newOpenSettledWhileQueued,
      finalDelete: final,
      newOpenAfter: await Promise.race([
        newOpen,
        new Promise((r) => setTimeout(() => r('still pending'), 1500)),
      ]),
      databaseSurvived: survived,
      log,
    };
  },
  async probeLocks(): Promise<Record<string, unknown>> {
    const name = `probe-lock-${Math.random().toString(36).slice(2)}`;
    let release!: () => void;
    const granted = new Promise<void>((resolve) => {
      void navigator.locks.request(name, () => {
        resolve();
        return new Promise<void>((r) => {
          release = r;
        });
      });
    });
    await granted;
    const ifAvailableWhileHeld = await navigator.locks.request(
      name,
      { ifAvailable: true },
      (lock) => lock === null,
    );
    const state = await navigator.locks.query();
    const names = (state.held ?? []).map((l) => l.name);
    const entry = (state.held ?? []).find((l) => l.name === name);
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const after = await navigator.locks.request(
      name,
      { ifAvailable: true },
      (lock) => lock !== null,
    );
    return {
      ifAvailableNullWhileHeld: ifAvailableWhileHeld,
      queryListsHeld: names.includes(name),
      queryEntryKeys: Object.keys(entry ?? {}).sort(),
      acquirableAfterRelease: after,
    };
  },
};

export type LegacyCleanupApi = typeof api;
(window as unknown as { __LC__: typeof api }).__LC__ = api;
