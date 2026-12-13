// The size a JavaScript build reports as its `artifact_size` (docs/design/web-build-registration.md D5).
//
// Definition: the total RAW bytes of the files the build emitted for ONE output directory, counting what
// reaches a user once: no source maps, no build metadata (`.vite/`), and no pre-compressed copy of a file
// that is itself emitted. Measured from the files on disk after the plugin finished (stamp, upload, map
// deletion), so every bundler gets the same answer and a map the plugin deleted is simply not there. The
// debug-id stub `inject` appends is part of the shipped bytes and is counted. Raw, not compressed: that is
// what the mobile `artifact_size` is, and compressed sizes belong to size analysis.
import type { Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/** Source maps (and compressed copies of them) are never shipped to users, so never part of the artifact. */
const SOURCE_MAP = /\.map(\.(gz|br|zst))*$/i;

/** A pre-compressed copy a compression plugin writes beside a file: another encoding of the same asset. */
const COMPRESSED = /\.(gz|br|zst)$/i;

/** Vite's build metadata directory (`manifest.json`, `ssr-manifest.json`): for server integration, not shipped. */
const METADATA_DIR = '.vite';

/** A build output is a shallow tree; the bound only stops a symlink-free pathological one. */
const MAX_DEPTH = 32;

/** Every regular file under `dir` with its size, minus the dependencies a walk must not enter. */
async function walk(dir: string, depth: number, into: Map<string, number>): Promise<void> {
  if (depth > MAX_DEPTH) {
    return;
  }
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return; // unreadable directory: it contributes nothing, and must not fail a registration
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      // Dependencies a server bundler traced next to the output (Nitro's `.output/server/node_modules`) are not
      // the build's own bytes.
      if (entry.name !== 'node_modules') {
        await walk(path, depth + 1, into);
      }
    } else if (entry.isFile()) {
      try {
        into.set(path, (await lstat(path)).size);
      } catch {
        // vanished between the listing and the stat
      }
    }
  }
}

/** Whether `path` is a compressed copy (`.gz`/`.br`/`.zst`, chained or not) of any file that is itself found. */
function isEncodingOfFound(path: string, found: ReadonlyMap<string, number>): boolean {
  for (let base = path; COMPRESSED.test(base); ) {
    base = base.replace(COMPRESSED, '');
    if (found.has(base)) {
      return true;
    }
  }
  return false;
}

/**
 * The artifact size in bytes, or `undefined` when nothing was measured (an empty or missing output: the
 * field is then OMITTED, never sent as 0).
 *
 * With `files` (absolute paths of what the build emitted) exactly those are considered — the precise answer
 * when the output directory is shared with other output (webpack's `.next`, Vite's `ssr` + client in one
 * `dist`). Without it, every regular file under `outDir` is. A symlink, a directory, a missing file, a source
 * map, anything under `.vite/`, and a `.gz`/`.br`/`.zst` file (chained or not) whose uncompressed sibling, or the copy it was made from, is also present count
 * for nothing (a standalone compressed file, with no sibling, is shipped bytes and counts).
 */
export async function measureArtifactSize(
  outDir: string,
  files?: readonly string[],
): Promise<number | undefined> {
  const found = new Map<string, number>();
  if (files === undefined) {
    await walk(outDir, 0, found);
  } else {
    for (const file of files) {
      try {
        const stat = await lstat(file);
        if (stat.isFile()) {
          found.set(file, stat.size);
        }
      } catch {
        // not on disk (deleted, or never written): not shipped
      }
    }
  }
  let total = 0;
  for (const [path, size] of found) {
    if (
      SOURCE_MAP.test(path) ||
      relative(outDir, path).split(sep).slice(0, -1).includes(METADATA_DIR)
    ) {
      continue;
    }
    // `app.js` beside `app.js.gz` (or `app.js.gz.br`) is one asset in several encodings: count only the
    // original.
    if (isEncodingOfFound(path, found)) {
      continue;
    }
    total += size;
  }
  return total > 0 ? total : undefined;
}
