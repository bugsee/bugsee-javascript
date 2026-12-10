import {
  isReportId,
  legacyMarkerKey,
  type ReportMarker,
  type ReportMarkerStore,
} from '@bugsee/core';
import { JSONParse, JSONStringify } from '@bugsee/util';
import type { AsyncBlobStore, BlobLoad } from './idb';

// The durable ReportMarkerStore for browser capture recovery (the detected-incident gap). Core's
// contract is SYNCHRONOUS (put/list/remove) but IndexedDB is async, so — exactly like the bundle queue
// (createPersistentBundleStore) — an in-memory mirror serves every sync call immediately while writes
// persist through off the hot path, and `whenReady` resolves once the mirror has hydrated from durable
// storage on open. The browser launch defers capture recovery until whenReady so list() reflects the
// markers a prior (crashed) run left behind. A corrupt persisted marker is dropped + routed to onError.

/** A {@link ReportMarkerStore} backed by an async blob store via an in-memory mirror. */
export interface PersistentReportMarkerStore extends ReportMarkerStore {
  /** Resolves once the mirror has hydrated from durable storage (recovery reads it after). */
  readonly whenReady: Promise<void>;
  /**
   * Settles with {@link whenReady}, saying whether the mirror holds EVERY marker the store holds (round 19). It does not after a load that
   * failed, nor after one the marker journal answered alone because IndexedDB was silent (`late` then settles once it has answered: the
   * mirror does not merge that answer, a new store's load reads it). Recovery acts on an incomplete mirror only where it cannot upload
   * an incident twice.
   */
  readonly hydration: Promise<MarkerHydration>;
}

/** Whether a marker store's mirror is all its durable store holds; see {@link PersistentReportMarkerStore.hydration}. */
export interface MarkerHydration {
  complete: boolean;
  late?: Promise<void>;
}

const encode = (marker: ReportMarker): Uint8Array =>
  new TextEncoder().encode(JSONStringify(marker));
const decode = (bytes: Uint8Array): ReportMarker =>
  JSONParse(new TextDecoder().decode(bytes)) as ReportMarker;

/**
 * Adapt an async {@link AsyncBlobStore} to the sync {@link ReportMarkerStore} contract. The mirror
 * serves reads/writes synchronously (keyed by `request.id`); writes persist through asynchronously;
 * hydration loads durable markers into the mirror on open (a live op during hydration wins). A corrupt
 * persisted marker is purged. Persistence/hydration failures route to `onError` and never throw.
 */
export function createPersistentReportMarkerStore(
  blob: AsyncBlobStore,
  onError: (error: unknown) => void = (): void => {},
): PersistentReportMarkerStore {
  const mirror = new Map<string, ReportMarker>();
  // Ids written or removed before hydration finishes: a live op always wins over the persisted value,
  // so hydration must not re-apply (put) NOR resurrect (remove) them.
  const touched = new Set<string>();
  /** The old key each re-stored marker (by its new key) was hydrated from. */
  const aliases = new Map<string, string>();
  // ONE load: the store's own status when it has one (the marker journal), else a load that resolved is complete.
  const load: Promise<BlobLoad> =
    blob.loadAllStatus?.() ?? blob.loadAll().then((entries) => ({ entries, complete: true }));
  const hydration = load.then(
    ({ entries, complete, late }): MarkerHydration => {
      hydrate(entries);
      return late === undefined ? { complete } : { complete, late };
    },
    (error: unknown): MarkerHydration => {
      onError(error); // hydration failure → empty mirror, and NOT a complete one; launch still proceeds
      return { complete: false };
    },
  );
  const whenReady = hydration.then(() => {});

  function hydrate(entries: Array<[string, Uint8Array]>): void {
    for (const [id, bytes] of entries) {
      if (touched.has(id)) {
        continue;
      }
      let marker: ReportMarker;
      try {
        marker = decode(bytes);
        if (typeof marker?.request !== 'object' || marker.request === null) {
          throw new Error(
            `Bugsee: purged a report marker that holds no request: ${JSONStringify(id)}`,
          );
        }
      } catch (error) {
        onError(error);
        blob.remove(id).catch(onError); // purge an unparseable leftover
        continue;
      }
      if (isReportId(id)) {
        // KEYED BY ITS STORAGE KEY: recovery removes a marker by `request.id`, so it must be the key it is stored under (a marker
        // written without an id, or with another, was otherwise rebuilt and uploaded on every launch).
        mirror.set(
          id,
          marker.request.id === id ? marker : { ...marker, request: { ...marker.request, id } },
        );
        continue;
      }
      // A key no id can take (origin/main stored a marker under whatever id a `before` returned: `order:42`, `my report`, `.x`, one
      // over 128 chars). No `remove` could ever free it, but it is the application's incident: RE-STORED under `legacyMarkerKey(id)`,
      // DETERMINISTIC so a page closed between the steps rewrites the same entry instead of a second copy, with the old key as
      // `supersedes` (a bundle that SDK staged carries it), and listed under it. The old key goes once the new one is written, and
      // removing the new key removes it too: a write that keeps failing (quota) must not have the incident uploaded on every launch.
      const fresh = legacyMarkerKey(id);
      aliases.set(fresh, id);
      if (touched.has(fresh)) {
        // Settled (removed) by a live op before hydration finished: the old key goes with it.
        blob.remove(id).catch(onError);
        continue;
      }
      const rekeyed: ReportMarker = {
        ...marker,
        request: { ...marker.request, id: fresh },
        supersedes: id,
      };
      mirror.set(fresh, rekeyed);
      blob
        .put(fresh, encode(rekeyed))
        .then(() => blob.remove(id))
        .catch(onError);
    }
  }

  return {
    whenReady,
    hydration,
    put(marker) {
      const id: unknown = marker.request.id;
      // Stored only under a plain token: a marker without an id (or a shared one) could never be told apart, nor removed.
      if (!isReportId(id)) {
        throw new Error(
          `Bugsee: a report marker needs an id that is a plain token, not ${JSONStringify(id) ?? 'undefined'}`,
        );
      }
      touched.add(id);
      mirror.set(id, marker);
      // RETURNED, not swallowed — see `ReportMarkerStore.put`. A `.catch(onError)` here hid the one
      // fact the client needs: whether this incident survives the page.
      const written = blob.put(id, encode(marker));
      // Handled, so a caller that ignores the return cannot leak an `unhandledrejection` into the host
      // page; `written` still rejects for a caller that keeps it.
      written.catch(() => {});
      return written;
    },
    list() {
      return [...mirror.values()];
    },
    remove(id) {
      touched.add(id);
      mirror.delete(id);
      blob.remove(id).catch(onError);
      const old = aliases.get(id);
      if (old !== undefined) {
        aliases.delete(id);
        blob.remove(old).catch(onError); // the key it was re-stored from, if a failed write (quota) left it
      }
    },
  };
}
