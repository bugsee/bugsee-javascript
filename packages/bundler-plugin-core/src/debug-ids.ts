// The debug-ids `bugsee-cli sourcemaps inject` stamped into a build — the content a JavaScript build's
// registration UUID is derived from (build-id.ts).
//
// Read from the BUNDLES, not the maps. Inject writes the id into both, but the plugin deletes the
// client `.map` files once they are uploaded (privacy), so a registration that read maps would have to
// run before that deletion — an ordering constraint with a privacy failure on the wrong side of it.
// The `//# debugId=` comment in each bundle survives, so registration can run last.
import type { Dirent } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/** The comment inject appends (`src/inject/mod.rs` `DEBUG_ID_COMMENT_PREFIX`). */
const PREFIX = '//# debugId=';

/** A canonical hyphenated UUID — what the CLI's `Uuid::parse_str` accepts and prints. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The simple (undashed) 32-hex spelling `bun build` stamps (`uuid::Uuid::parse_str` accepts it too). */
const SIMPLE_RE = /^[0-9a-f]{32}$/;

/**
 * The canonical (hyphenated, lowercase) spelling of a debug-id, or undefined when it is not a UUID.
 * Bun's bundler writes its own undashed uppercase `//# debugId=` (issue #264); every comparison and
 * registration here uses the dashed lowercase form so the two spellings are one id.
 */
export function normalizeDebugId(raw: string): string | undefined {
  const id = raw.toLowerCase();
  if (UUID_RE.test(id)) {
    return id;
  }
  return SIMPLE_RE.test(id)
    ? `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`
    : undefined;
}

/** The extensions inject stamps (`inject_paths`: `.js`/`.cjs`/`.mjs`). */
const STAMPED = /\.[cm]?js$/i;

/**
 * How much of each bundle's END is read. Inject appends the stamp LAST — a ~300-byte runtime stub,
 * then the comment — so this is generous headroom for anything another tool adds after it, and it
 * keeps a multi-megabyte chunk to one bounded read instead of the whole file.
 */
const TAIL_BYTES = 16 * 1024;

/** Same walk rules as the map-deletion pass (orchestrate.ts), for the same reason: a mis-resolved root. */
const NEVER_WALK = new Set(['node_modules', 'src', 'test', 'tests', '__tests__']);
const MAX_DEPTH = 6;

/**
 * The debug-id a bundle carries, or undefined when it was never stamped.
 *
 * Reads like the CLI's own (`existing_debug_id`): the LAST stamp wins and anything that does not parse as
 * a UUID is no id at all. Unlike the CLI's fixed 36-character window the id is the whole run of hex/hyphen
 * characters after the prefix (36 for inject's hyphenated form, 32 for Bun's simple form), so a run of any
 * other length is refused rather than truncated; a hand-edited or truncated comment must not become an
 * input to the build's identity.
 */
export function readDebugId(content: string): string | undefined {
  const at = content.lastIndexOf(PREFIX);
  if (at === -1) {
    return undefined;
  }
  // Hyphenated (inject) or 32-hex simple (Bun's bundler): take the whole hex/hyphen run so a 33-hex
  // or 37-char run is refused rather than truncated into a plausible id.
  const token = (
    /^[0-9a-fA-F-]*/.exec(content.slice(at + PREFIX.length).trimStart()) as RegExpExecArray
  )[0];
  return normalizeDebugId(token);
}

async function readTail(path: string): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Every debug-id stamped into a bundle under `dir`.
 *
 * Never throws: a missing or unreadable directory yields nothing, because the registration this feeds
 * must not fail a build over a path problem `bugsee-cli` has already reported properly. An unreadable
 * FILE is skipped for the same reason.
 */
export async function collectDebugIds(dir: string, depth = 0): Promise<string[]> {
  if (depth > MAX_DEPTH) {
    return [];
  }
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!NEVER_WALK.has(entry.name) && !entry.name.startsWith('.')) {
        ids.push(...(await collectDebugIds(full, depth + 1)));
      }
    } else if (entry.isFile() && STAMPED.test(entry.name)) {
      try {
        const id = readDebugId(await readTail(full));
        if (id !== undefined) {
          ids.push(id);
        }
      } catch {
        // Unreadable: this bundle contributes nothing, and the build is not failed for it.
      }
    }
  }
  return ids;
}

/** The debug-ids stamped into exactly these files (a build's own outputs): same reading rules as the directory walk. */
export async function collectDebugIdsOf(paths: readonly string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const path of paths) {
    if (!STAMPED.test(path)) {
      continue;
    }
    try {
      const id = readDebugId(await readTail(path));
      if (id !== undefined) {
        ids.push(id);
      }
    } catch {
      // Unreadable: this bundle contributes nothing, and the build is not failed for it.
    }
  }
  return ids;
}
