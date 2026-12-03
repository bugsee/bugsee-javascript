import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join as pathJoin } from 'node:path';
import type {
  CrashpadSessionMarker,
  HarvestedDump,
  HarvestedDumps,
  NativeCrashSource,
} from '@bugsee/core';

// The Electron/Crashpad NativeCrashSource. Crashpad writes a
// finalized minidump per crashed process under `<crashDumpsDir>/{pending,completed,reports}/*.dmp`. With uploadToServer:false
// it never uploads them itself — this source harvests those `.dmp`s on the next launch (the SDK bundles +
// session-stitches each) and claims (deletes) one once its bundle is delivered, so it is never re-uploaded.
// The fs is an injected seam so @bugsee/electron stays runtime-portable + unit-testable with a fake DB.
//
// v1 SCOPE: harvest ALL finalized dumps (completed/pending/reports) and attribute them to the marker's session (its generation ties
// them to the crashed run's capture). Per-dump session matching via minidump annotation parsing (for the
// rare case of several concurrent dead siblings sharing one app-global Crashpad dir) is deferred;
// claim-once (delete on delivery) keeps a dump from being processed twice.

/**
 * The Crashpad database subdirs that hold FINALIZED minidumps. With `uploadToServer:false` Crashpad never
 * uploads, so a dump stays in `pending/` (macOS/Linux) and never reaches `completed/` (measured on Electron 45);
 * `completed/` holds dumps whose upload was attempted; Windows keeps every finalized dump in `reports/`.
 * `new/` holds mid-write dumps and is deliberately NOT scanned.
 */
const DUMP_DIRS = ['completed', 'pending', 'reports'] as const;
const DUMP_SUFFIX = '.dmp';
/**
 * Read errors that are TRANSIENT (a writer holds the file, descriptor pressure): the dump will be readable on
 * a later launch, so the harvest is flagged incomplete and recovery keeps the marker. Anything else (ENOENT:
 * pruned, nothing left to resolve; EACCES / EISDIR / EPERM: on Windows and macOS EPERM is an ACL or TCC denial, not a lock) is skipped WITHOUT the flag,
 * because a permanently unreadable file must not pin every session's marker + capture until the TTL sweep.
 */
const TRANSIENT_READ_ERRORS = new Set(['EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE', 'EINTR']);

/** The minimal filesystem seam the source needs (real impl = node:fs; a fake in tests). */
export interface CrashDumpFs {
  /** File names directly under `dir` (a Crashpad database subdir). */
  readdir(dir: string): string[];
  /** Read a dump file's bytes. */
  readFile(path: string): Uint8Array;
  /** Delete a claimed dump. */
  unlink(path: string): void;
  /** Whether a path exists (a database subdir / a specific dump). */
  exists(path: string): boolean;
}

export interface ElectronNativeCrashSourceOptions {
  /** Filesystem seam. Default node:fs (see {@link createNodeCrashDumpFs}). */
  fs: CrashDumpFs;
  /** Path join. Default node:path `join`. */
  join?: (...parts: string[]) => string;
}

/** The default node:fs-backed {@link CrashDumpFs}. */
export function createNodeCrashDumpFs(): CrashDumpFs {
  return {
    readdir: (dir: string) => readdirSync(dir),
    readFile: (path: string) => new Uint8Array(readFileSync(path)),
    unlink: (path: string) => unlinkSync(path),
    exists: (path: string) => existsSync(path),
  };
}

/** The Electron source harvests synchronously (node:fs) — a narrower shape than the async-capable seam it
 *  satisfies ({@link NativeCrashSource}); a sync `HarvestedDumps` is assignable to the seam's union return. */
export interface ElectronNativeCrashSource {
  harvest(marker: CrashpadSessionMarker): HarvestedDumps;
  claim(marker: CrashpadSessionMarker, name: string): void;
}

export function createElectronNativeCrashSource(
  options: ElectronNativeCrashSourceOptions,
): ElectronNativeCrashSource {
  const join = options.join ?? pathJoin;
  const fs = options.fs;

  return {
    harvest(marker: CrashpadSessionMarker): HarvestedDumps {
      const dumps: HarvestedDump[] = [];
      let incomplete = false;
      for (const sub of DUMP_DIRS) {
        const dir = join(marker.dumpDir, sub);
        if (!fs.exists(dir)) {
          continue; // this subdir does not exist on this platform / yet
        }
        for (const name of fs.readdir(dir)) {
          if (name.endsWith(DUMP_SUFFIX)) {
            try {
              dumps.push({ name, data: fs.readFile(join(dir, name)) });
            } catch (error) {
              // Never lose the other dumps. A TRANSIENT failure (locked by a writer) flags the harvest INCOMPLETE
              // so recovery keeps the marker + capture until it is resolved; a pruned/permanent one does not.
              const code = (error as { code?: string } | null)?.code;
              if (TRANSIENT_READ_ERRORS.has(code as string)) {
                incomplete = true;
              }
            }
          }
        }
      }
      return incomplete ? Object.assign(dumps, { incomplete: true }) : dumps;
    },

    claim(marker: CrashpadSessionMarker, name: string): void {
      // Dump names are Crashpad report UUIDs, unique across the database: remove it wherever it sits.
      for (const sub of DUMP_DIRS) {
        const path = join(marker.dumpDir, sub, name);
        if (fs.exists(path)) {
          fs.unlink(path);
        }
      }
    },
  };
}
