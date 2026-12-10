import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join as pathJoin } from 'node:path';
import type {
  CrashpadSessionMarker,
  HarvestedDump,
  HarvestedDumps,
  NativeCrashSource,
} from '@bugsee/core';
import { ObjectAssign } from '@bugsee/util';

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
 * `completed/` holds dumps whose upload was attempted; Windows keeps its dumps in `reports/`, written IN PLACE, so those are only released once stable (see below).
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

/**
 * Windows Crashpad creates `reports/<uuid>.dmp` DIRECTLY (no `new/` stage, no atomic rename), so a dump there
 * may still be being written. Such a dump is only handed out once it is STABLE: unchanged (size + mtime) for at
 * least STABLE_MS of MONOTONIC time across this source's harvests. Only on FIRST sight (a finished dump from a dead
 * run, met once by next-launch recovery) is the file's mtime trusted: at least QUIET_MS old, or more than QUIET_MS
 * ahead of the clock (it was set back; a smaller lead is rounding of a live write). An EMPTY file follows neither
 * window: see EMPTY_MAX_AGE_MS. Withheld names are reported on the result (`withheld`) so recovery keeps its marker
 * and the live handler never mistakes them for new dumps.
 */
const REPORTS_DIR = 'reports';
const QUIET_MS = 1000;
const STABLE_MS = 200;
/**
 * Crashpad CREATES the (empty) `reports/<uuid>.dmp` and only later, after converting the snapshot, writes the
 * minidump into it, so an empty file that merely sits unchanged is NOT stable. It is released only by this much
 * mtime age (or clock-set-back lead), so a stale empty leftover cannot hold the recovery marker until the
 * 7-day sweep.
 */
const EMPTY_MAX_AGE_MS = 30_000;

/** The minimal filesystem seam the source needs (real impl = node:fs; a fake in tests). */
export interface CrashDumpFs {
  /** File names directly under `dir` (a Crashpad database subdir). */
  readdir(dir: string): string[];
  /** Read a dump file's bytes. */
  readFile(path: string): Uint8Array;
  /** Delete a claimed dump. */
  unlink(path: string): void;
  /** Size and modification time (ms) of a file, to tell a dump still being written from a finished one. */
  stat(path: string): { size: number; mtimeMs: number };
  /** Whether a path exists (a database subdir / a specific dump). */
  exists(path: string): boolean;
}

export interface ElectronNativeCrashSourceOptions {
  /** Filesystem seam. Default node:fs (see {@link createNodeCrashDumpFs}). */
  fs: CrashDumpFs;
  /** Path join. Default node:path `join`. */
  join?: (...parts: string[]) => string;
  /** Wall clock in ms for the stability rule. Default `Date.now`. */
  now?: () => number;
  /** Monotonic clock in ms for the stability window (immune to wall-clock jumps). Default `performance.now`. */
  monotonicNow?: () => number;
}

/** The default node:fs-backed {@link CrashDumpFs}. */
export function createNodeCrashDumpFs(): CrashDumpFs {
  return {
    readdir: (dir: string) => readdirSync(dir),
    readFile: (path: string) => new Uint8Array(readFileSync(path)),
    unlink: (path: string) => unlinkSync(path),
    stat: (path: string) => {
      const st = statSync(path);
      return { size: st.size, mtimeMs: st.mtimeMs };
    },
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
  const now = options.now ?? Date.now;
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  // `reports/` dumps seen on the previous harvest (path -> signature "size:mtime" + when that signature was
  // first seen, on the monotonic clock). A path being present here means this source is WATCHING it. A harvest rebuilds its own dump dir's `reports/` entries
  // (so a vanished dump is forgotten) and keeps the other dirs'.
  let observed = new Map<string, { signature: string; since: number }>();

  return {
    harvest(marker: CrashpadSessionMarker): HarvestedDumps {
      const dumps: HarvestedDump[] = [];
      let incomplete = false;
      // keep other dump dirs' observations: only this dir's `reports/` is re-observed by this harvest
      // (with the trailing separator, so `reports-old/` is not mistaken for `reports/`)
      const reportsPrefix = join(marker.dumpDir, REPORTS_DIR, 'x').slice(0, -1);
      const seen = new Map([...observed].filter(([path]) => !path.startsWith(reportsPrefix)));
      const withheld: string[] = [];
      for (const sub of DUMP_DIRS) {
        const dir = join(marker.dumpDir, sub);
        if (!fs.exists(dir)) {
          continue; // this subdir does not exist on this platform / yet
        }
        for (const name of fs.readdir(dir)) {
          if (name.endsWith(DUMP_SUFFIX)) {
            const path = join(dir, name);
            try {
              if (sub === REPORTS_DIR) {
                const { size, mtimeMs } = fs.stat(path);
                const signature = `${size}:${mtimeMs}`;
                const at = now(); // wall clock: only to compare with the file's mtime
                const tick = monotonicNow(); // monotonic: the observation window
                const previous = observed.get(path);
                const since = previous?.signature === signature ? previous.since : tick;
                seen.set(path, { signature, since });
                // The file's mtime is trusted ONLY on first sight (next-launch recovery meets a finished dump from a
                // dead run once, in a fresh process, with nothing else to go on). Once this source is watching the
                // dump, only its own MONOTONIC observation counts: a wall-clock jump (suspend/resume, a clock set
                // back) must not release a dump that has barely been watched, and NTFS may not update the mtime
                // during an in-place write anyway. An mtime AHEAD of the clock by more than the limit (clock set
                // back) is as uninformative as an old one; a smaller lead is sub-millisecond rounding of a live
                // write (mtimeMs is fractional, Date.now() is not), so it is withheld like any fresh dump.
                const age = at - mtimeMs;
                const stale = (limit: number): boolean => age >= limit || age < -limit;
                // An EMPTY file is never "stable" nor "quiet" (the writer has not begun): only the long cap.
                const window = size === 0 ? EMPTY_MAX_AGE_MS : STABLE_MS;
                const releasable =
                  tick - since >= window ||
                  (previous === undefined && stale(size === 0 ? EMPTY_MAX_AGE_MS : QUIET_MS));
                if (!releasable) {
                  withheld.push(name); // possibly still being written: not final until it stops changing
                  continue;
                }
              }
              dumps.push({ name, data: fs.readFile(path) });
            } catch (error) {
              // Never lose the other dumps. A TRANSIENT failure (locked by a writer) flags the harvest INCOMPLETE
              // so recovery keeps the marker + capture until it is resolved; a pruned/permanent one does not.
              const code = (error as { code?: string } | null)?.code;
              if (TRANSIENT_READ_ERRORS.has(code as string)) {
                incomplete = true;
                // keep what was learned about this dump (e.g. that it was seen growing): a failed stat must not
                // make the next harvest treat it as a first sighting
                const previous = observed.get(path);
                if (previous !== undefined) {
                  seen.set(path, previous);
                }
              }
            }
          }
        }
      }
      observed = seen;
      return ObjectAssign(
        dumps,
        incomplete ? { incomplete: true } : {},
        withheld.length > 0 ? { withheld } : {},
      );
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
