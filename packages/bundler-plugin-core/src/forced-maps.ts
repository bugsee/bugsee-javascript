// Source maps the PLUGIN turned on. When the user's config had source maps off (Vite `build.sourcemap` unset or
// false, esbuild `sourcemap` unset, an environment pinned to `false`), the plugin enables them only so it can upload
// them, and a confirmed upload deletes them. They are the plugin's own temporary files: whatever the upload's outcome,
// they must not stay in the build output, where a static host would serve them and publish the original source.
// Maps the user enabled are never touched here (the callers only name a build as `forced` when the plugin did it).

import { unlink } from 'node:fs/promises';
import { listOutputMaps, ownedBy } from './stamp-files';

export interface DiscardForcedMapsOptions {
  outDir: string;
  /** A caller that knows its own files exactly (esbuild's metafile): precisely these are removed. */
  files?: {
    maps: readonly string[];
    stylesheetMaps?: readonly string[];
    /** Maps the upload never handles (no stampable bundle): removed here only. */
    strayMaps?: readonly string[];
  };
  /** The names this output emitted, relative to `outDir`: with them, never a sibling's or a stale map. */
  ownFiles?: readonly string[];
  /** Whether the maps reached Bugsee. Only changes the wording of the warning. */
  uploaded: boolean;
  deleteMaps: boolean;
  /** A later build step reads this output back (Nitro v3 service): the maps stay for it, said without blaming `deleteMaps`. */
  intermediate?: boolean;
  dryRun: boolean;
  failOnError: boolean;
  notice: (message: string) => void;
  onError?: (error: unknown) => void;
  /** Test seams. */
  list?: (dir: string) => Promise<string[]>;
  remove?: (path: string) => Promise<void>;
}

/** The same, for a catch path that must never replace the error it is already propagating (a throwing `onError` too). */
export function containRemovalFailure(error: unknown, onError?: (error: unknown) => void): void {
  try {
    reportRemovalFailure(error, onError);
  } catch {
    // the cause being reported matters more than the reporter
  }
}

/** Where a failed removal goes: `onError`, else a console warning. Also for a caller that must contain the throw. */
export function reportRemovalFailure(error: unknown, onError?: (error: unknown) => void): void {
  (
    onError ??
    ((e: unknown) =>
      console.warn(`[bugsee] could not remove the source maps the plugin turned on: ${String(e)}`))
  )(error);
}

const removeFile = (path: string): Promise<void> => unlink(path);

/**
 * Remove the maps the plugin forced on that are still in the output. Returns the removed paths. Not on a dry run
 * and not with `deleteMaps: false` (both explicit "leave things alone", said). A removal that fails is reported
 * through `onError` (thrown under `failOnError`); the other removals are still attempted.
 */
export async function discardForcedMaps(options: DiscardForcedMapsOptions): Promise<string[]> {
  const { outDir, uploaded, notice } = options;
  if (options.dryRun) {
    notice(
      `dry run: nothing was deleted, so the source maps the plugin turned on stay in ${outDir}; a static host would serve them.`,
    );
    return [];
  }
  if (options.intermediate === true) {
    notice(
      `a later build step reads ${outDir} back, so the source maps the plugin turned on stay there; it is a build directory, not what ships.`,
    );
    return [];
  }
  if (!options.deleteMaps) {
    notice(
      `\`deleteMaps: false\` keeps the source maps the plugin turned on in ${outDir}; a static host would serve them.`,
    );
    return [];
  }
  let targets: string[];
  if (options.files !== undefined) {
    targets = [
      ...options.files.maps,
      ...(options.files.stylesheetMaps ?? []),
      ...(options.files.strayMaps ?? []),
    ];
  } else {
    const own = ownedBy(outDir, options.ownFiles);
    const listed = await (options.list ?? listOutputMaps)(outDir);
    // (without `ownFiles`, `ownedBy` fences off node_modules, src, dot-directories: never this build's files)
    targets = listed.filter((map) => own(map));
  }
  const removed: string[] = [];
  const failures: unknown[] = [];
  for (const map of targets) {
    try {
      await (options.remove ?? removeFile)(map);
      removed.push(map);
    } catch (error) {
      // already gone: a confirmed upload deleted it
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        failures.push(error);
      }
    }
  }
  // (a stylesheet map has no stack traces to symbolicate: a build whose only maps were those loses nothing.) What is
  // still here after a CONFIRMED upload is what it did not take (a map with no debug-ID): also never uploaded.
  if (removed.some((map) => !map.endsWith('.css.map'))) {
    notice(
      `${uploaded ? 'some source maps' : 'source maps'} were not uploaded and have been removed from ${outDir} (the plugin turned them on only to upload them); stack traces ${uploaded ? 'for those bundles' : 'for this build'} won't be symbolicated.`,
    );
  }
  if (failures.length > 0 && options.failOnError) {
    throw failures[0];
  }
  for (const error of failures) {
    reportRemovalFailure(error, options.onError);
  }
  return removed;
}
