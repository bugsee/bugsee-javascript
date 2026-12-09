import { join } from 'node:path';
import {
  isReportId,
  legacyMarkerKey,
  type ReportMarker,
  type ReportMarkerStore,
} from '@bugsee/core';
import { ensureDir, listFiles, readFileBytes, remove, writeFileAtomic } from './fs-storage';

// Node implementation of core's ReportMarkerStore (capture recovery, the detected-incident gap) — one
// owner-only (0o600) JSON file per pending incident under `dir`, named `<reportId>.marker`. The
// directory must be STABLE across launches (not per-generation) so the next launch can read what a
// crashed run left. A corrupt/torn marker is skipped, routed to onError, and purged (mirroring the
// durable bundle queue's recover()). @bugsee/node points capture recovery at this; bun/electron reuse it.

const SUFFIX = '.marker';
/** The temp file `writeFileAtomic` writes a marker through (a put, a re-store): `<key>.marker.<pid>.tmp`. */
const STALE_TEMP = /\.marker\.\d+\.tmp$/;

/** Test seams of {@link createNodeReportMarkerStore}. @internal */
export interface NodeReportMarkerStoreSeams {
  /** Runs BETWEEN the two steps of a legacy marker's re-store (its copy written, the old file not yet removed): the e2e kills there. */
  afterRestore?: (fresh: string) => void;
}

export function createNodeReportMarkerStore(
  dir: string,
  onError: (error: unknown) => void = (): void => {},
  seams: NodeReportMarkerStoreSeams = {},
): ReportMarkerStore {
  ensureDir(dir);
  const pathFor = (id: string): string => join(dir, `${id}${SUFFIX}`);
  /** The old file each re-stored marker (by its new key) was listed from: a path read from the directory, never built from data. */
  const aliases = new Map<string, string>();
  /** `rmSync` with `force` still throws (EACCES, EPERM, EBUSY): one file that cannot go never fails the whole list. */
  const removeTold = (path: string): void => {
    try {
      remove(path);
    } catch (error) {
      onError(error);
    }
  };
  return {
    put(marker: ReportMarker): void {
      const id: unknown = marker.request.id;
      // A file is named only by a plain token: `undefined.marker` would be shared by every report without an id, and `../x` is a path.
      if (!isReportId(id)) {
        throw new Error(
          `Bugsee: a report marker needs an id that is a plain token, not ${JSON.stringify(id) ?? 'undefined'}`,
        );
      }
      // ATOMIC (review on #346): a rewrite (a crash upgrade, `after`) replaces a complete marker, and one truncated in place by a killed
      // process was torn, then purged by the next list(), the incident with it. The temp file it leaves when killed is removed by list().
      writeFileAtomic(pathFor(id), new TextEncoder().encode(JSON.stringify(marker)));
    },

    list(): ReportMarker[] {
      // By key: a re-stored marker and the old file it came from (a crash between the two steps) are ONE incident.
      const markers = new Map<string, ReportMarker>();
      aliases.clear();
      for (const name of listFiles(dir)) {
        if (STALE_TEMP.test(name)) {
          // A put or re-store killed inside its atomic write (`writeFileAtomic`'s temp): never a marker, and nothing else removes it.
          removeTold(join(dir, name));
          continue;
        }
        if (!name.endsWith(SUFFIX)) {
          continue;
        }
        const path = join(dir, name);
        let marker: ReportMarker;
        try {
          // A torn/corrupt marker — or one removed between list and read (decode(undefined) → '') —
          // throws on parse and is purged.
          marker = JSON.parse(new TextDecoder().decode(readFileBytes(path))) as ReportMarker;
          if (typeof marker?.request !== 'object' || marker.request === null) {
            throw new Error(
              `Bugsee: purged a report marker file that holds no request: ${JSON.stringify(name)}`,
            );
          }
        } catch (error) {
          onError(error);
          removeTold(path); // purge an unparseable leftover
          continue;
        }
        const key = name.slice(0, -SUFFIX.length);
        if (isReportId(key)) {
          // KEYED BY ITS FILE: recovery removes a marker by `request.id`, so it must be the file's key. Before round 8 Electron's main
          // wrote every forwarded renderer report to `undefined.marker` with no `request.id`: listed as written, it was removed by
          // `undefined`, which removes nothing, and rebuilt and uploaded on every launch.
          markers.set(
            key,
            marker.request.id === key
              ? marker
              : { ...marker, request: { ...marker.request, id: key } },
          );
          continue;
        }
        // A name no id can take (origin/main named the file after whatever id a `before` returned: `order:42`, `my report`, `.x`, one over
        // 128 chars). No `remove` could ever free it, but it is the application's incident: RE-STORED under `legacyMarkerKey(key)`,
        // DETERMINISTIC so a crash between the steps rewrites the same file on the next launch instead of a second copy, written
        // ATOMICALLY first, then the old file removed. The old key rides along as `supersedes` (a bundle that SDK staged carries it),
        // and removing the new key removes the old file too. Unwritable now (a full disk): told, and STILL listed under the fresh key, the
        // old file kept, as the IndexedDB store does. Recovery then uploads it and removing the fresh key removes the old file; a caller
        // that frees what it sees emptied (a dead sibling's subtree) never takes an incident it was never shown.
        const fresh = legacyMarkerKey(key);
        aliases.set(fresh, path);
        // The id written INSIDE the file is an old key too: a filesystem may have rewritten the NAME (HFS+ stores names in Unicode NFD),
        // and a bundle that SDK staged carries the id as it was.
        const written: unknown = marker.request.id;
        const rekeyed: ReportMarker = {
          ...marker,
          request: { ...marker.request, id: fresh },
          // Only an id no file can be named by (the NFD case): a valid key is ANOTHER marker's (the file is JSON anyone could write).
          supersedes:
            typeof written === 'string' && written !== key && !isReportId(written)
              ? [key, written]
              : key,
        };
        markers.set(fresh, rekeyed);
        try {
          writeFileAtomic(pathFor(fresh), new TextEncoder().encode(JSON.stringify(rekeyed)));
        } catch (error) {
          onError(error);
          continue;
        }
        seams.afterRestore?.(fresh);
        removeTold(path);
      }
      return [...markers.values()];
    },

    remove(id: string): void {
      if (isReportId(id)) remove(pathFor(id)); // no file is ever named by anything else
      const old = aliases.get(id);
      if (old !== undefined) {
        aliases.delete(id);
        remove(old); // the file it was re-stored from, if a crash or a failed removal left it
      }
    },
  };
}
