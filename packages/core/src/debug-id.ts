// SM7 — runtime debug-ID attach. A build-time injected stub registers, per bundle,
// `globalThis._bugseeDebugIds[<that script's Error().stack>] = <debugId>`. Each stack's TOP frame is the
// bundle's own file, so we can build a `file → debugId` map and stamp `debugId` onto captured stack frames
// (so a report carries the join key that ties each frame to its uploaded source-map). Runtime-portable:
// reaches the global only via an injectable seam, never imports node/DOM.
import { ArrayIsArray, ObjectEntries, ObjectFromEntries, ObjectKeys } from '@bugsee/util';
import { sharedRegistry } from './shared-registry';
import { isDataFrameFile, parseV8Stack, type StackFrame } from './stack';

/** Shape of the injected registration global. */
interface DebugIdGlobal {
  _bugseeDebugIds?: unknown;
}

/** Safely read the `_bugseeDebugIds` registration map (stackString → debugId) from a global object. */
export function readDebugIds(globalObject: unknown): Record<string, string> {
  if (typeof globalObject !== 'object' || globalObject === null) {
    return {};
  }
  const ids = (globalObject as DebugIdGlobal)._bugseeDebugIds;
  return typeof ids === 'object' && ids !== null ? (ids as Record<string, string>) : {};
}

/** An injected predicate must never take a report down: a throw is a rejection. */
function accepts(
  accept: (file: string, debugId: string) => boolean,
  file: string,
  debugId: string,
): boolean {
  try {
    return accept(file, debugId);
  } catch {
    return false;
  }
}

/**
 * Build a `file → debugId` map from the registration map: parse each registered stack and key the debug-ID
 * by its TOP frame's file (the bundle that registered it). A file two registrations give different ids is left out (and added to `conflicts` when one is passed).
 */
export function buildDebugIdMap(
  debugIds: Record<string, string>,
  parseStack: (stack: string) => StackFrame[],
  accept?: (file: string, debugId: string) => boolean,
  conflicts?: Set<string>,
): Map<string, string> {
  const map = new Map<string, string>();
  // Two registrations can scrub to ONE key (`a.js?token=A` and `a.js?token=B` both read `a.js?token=<redacted>`); with different ids
  // the key is dropped: a missing join is better than another script's id.
  const conflicting = new Set<string>();
  for (const [stack, debugId] of ObjectEntries(debugIds)) {
    const file = parseStack(stack)[0]?.file;
    // the registration global is page-writable: a non-string value is no id and must not cancel a valid one
    if (typeof debugId !== 'string') continue;
    // A `data:` script has no stable identity: every one is redacted to the same file, so joining on it would stamp one script's id onto another's frames.
    if (
      file !== undefined &&
      !isDataFrameFile(file) &&
      (accept === undefined || accepts(accept, file, debugId))
    ) {
      const known = map.get(file);
      if (known !== undefined && known !== debugId) conflicting.add(file);
      map.set(file, debugId);
    }
  }
  for (const file of conflicting) {
    map.delete(file);
    conflicts?.add(file);
  }
  return map;
}

/** Stamp `debugId` onto every frame whose file has one in the map (in place). */
export function attachDebugIds(frames: StackFrame[], debugIdMap: Map<string, string>): void {
  for (const frame of frames) {
    if (frame.file !== undefined) {
      const debugId = debugIdMap.get(frame.file);
      if (debugId !== undefined) {
        frame.debugId = debugId;
      }
    }
  }
}

const FLAG = '--enable-source-maps';

/**
 * Does the runtime already rewrite `Error.stack` through source maps (`node --enable-source-maps`,
 * `process.setSourceMapsEnabled(true)`)? Reads `process.sourceMapsEnabled` ONLY through a `globalThis` cast, so this
 * stays runtime-portable: browsers/workers/edge have no such `process`, Bun does not define the property.
 */
export function runtimeMapsStacks(
  proc: unknown = (globalThis as unknown as { process?: unknown }).process,
): boolean {
  try {
    return probe(proc);
  } catch {
    return false; // a hostile / exotic `process` shim (a throwing getter) is "not mapping"
  }
}

/** `--enable-source-maps`, or its `=true` / `=1` form; `=false` / `=0` / anything else is not on. */
function isFlagOn(token: unknown): boolean {
  return token === FLAG || token === `${FLAG}=true` || token === `${FLAG}=1`;
}

function probe(proc: unknown): boolean {
  if (typeof proc !== 'object' || proc === null) {
    return false;
  }
  const { sourceMapsEnabled, execArgv, env } = proc as {
    sourceMapsEnabled?: unknown;
    execArgv?: unknown;
    env?: { NODE_OPTIONS?: unknown } | null;
  };
  if (sourceMapsEnabled !== undefined) {
    return sourceMapsEnabled === true;
  }
  // Older Node (< 18.19 / 20.7) maps stacks under the flag but has no `process.sourceMapsEnabled`: read the launch flags.
  // Wrongly true here is harmless (the verifier then checks each registration); wrongly false is the #185 bug.
  // A runtime `process.setSourceMapsEnabled(true)` on those versions cannot be observed (documented limit).
  if (ArrayIsArray(execArgv) && execArgv.some(isFlagOn)) {
    return true;
  }
  const options = env?.NODE_OPTIONS;
  return (
    typeof options === 'string' &&
    options
      .split(/\s+/)
      .map((token) => token.replace(/^"|"$/g, '')) // Node strips double quotes only
      .some(isFlagOn)
  );
}

/** Does this registration (its top-frame file + debug-id) really belong to the stamped bundle? */
export type RegistrationVerifier = (file: string, debugId: string) => boolean;

// Held in a shared registry, not a module `let`: the platform installs it through ITS copy of core, and the copy that
// applies debug ids may be another (ESM and CJS builds, an inlined copy).
const INSTALLED = sharedRegistry(
  'debugIdRegistrationVerifier',
  (): { verifier: RegistrationVerifier | undefined } => ({ verifier: undefined }),
);

/**
 * Install the process-wide registration verifier (a platform with a filesystem: `@bugsee/node`). Process state,
 * like `setStackAppRoot`: core is runtime-portable and cannot read files itself. `undefined` removes it.
 */
export function setDebugIdRegistrationVerifier(verifier: RegistrationVerifier | undefined): void {
  INSTALLED.verifier = verifier;
}

/**
 * Resolve + stamp debug-IDs onto `frames` in place, reading the registration global (default `globalThis`)
 * and parsing registered stacks with `parseStack` (default {@link parseV8Stack}). A no-op when no build
 * injected debug-IDs.
 *
 * When the runtime maps stacks itself ({@link runtimeMapsStacks}; override via `options.runtimeMapsStacks`) AND a
 * verifier is available (`options.verifyRegistration`, else the installed one), each registration is checked: one
 * whose top-frame file is NOT the stamped bundle was source-mapped to an ORIGINAL file, and joining on it would
 * stamp the bundle's id onto already-mapped frames (the backend remaps them again: a wrong line, #185). The check is
 * per registration, never a global switch: the flag only says the process CAN map, not that this bundle's map is on
 * disk (the plugin deletes maps after upload by default) or was enabled before the bundle loaded; in those cases
 * the registration is intact and the plain join is correct. Without a verifier every registration is kept.
 */
export function applyDebugIds(frames: StackFrame[], options: DebugIdOptions = {}): void {
  attachDebugIds(frames, resolveDebugIdMap(options));
}

/** Where the registrations come from and how they are parsed and vetted (see {@link applyDebugIds}). */
export interface DebugIdOptions {
  globalObject?: unknown;
  parseStack?: (stack: string) => StackFrame[];
  runtimeMapsStacks?: boolean;
  verifyRegistration?: RegistrationVerifier;
}

/** The `file → debugId` map of the current registrations, vetted by the verifier when the runtime maps stacks. */
function resolveDebugIdMap(options: DebugIdOptions, conflicts?: Set<string>): Map<string, string> {
  const globalObject = options.globalObject ?? (globalThis as unknown);
  const debugIds = readDebugIds(globalObject);
  if (ObjectKeys(debugIds).length === 0) {
    return new Map();
  }
  const parseStack = options.parseStack ?? parseV8Stack;
  const verifier = options.verifyRegistration ?? INSTALLED.verifier;
  // No verifier (browsers, Electron renderers, a node process that never launched): exactly the pre-#185 join, and the
  // runtime is not even probed.
  const verify =
    verifier !== undefined && (options.runtimeMapsStacks ?? runtimeMapsStacks())
      ? verifier
      : undefined;
  return buildDebugIdMap(debugIds, parseStack, verify, conflicts);
}

/**
 * The `debugIds` map of a `profile.json`: `{ <file>: <debugId> }` for the files in `files` that a stamped bundle
 * registered, from the SAME registrations, parser and verifier as the crash-frame stamp (so both share one id space).
 * Each key is the caller's own string, matched by exact equality with the registration's scrubbed top-frame file, and
 * appears once. A file whose registrations conflict (two ids) answers `null`. `undefined`, never `{}`, when no file has an id nor a conflict (no build injected any, or none of these files).
 */
export function debugIdsForFiles(
  files: Iterable<string>,
  options: DebugIdOptions = {},
): Record<string, string | null> | undefined {
  const conflicts = new Set<string>();
  const map = resolveDebugIdMap(options, conflicts);
  const found = new Map<string, string | null>();
  for (const file of files) {
    // `null`: registered, but with ids that disagree. A caller joining through several spellings must not revive it through another.
    const debugId = conflicts.has(file) ? null : map.get(file);
    // the registration global is page-writable: only a string is an id
    if (debugId === null || typeof debugId === 'string') {
      found.set(file, debugId);
    }
  }
  return found.size === 0 ? undefined : ObjectFromEntries(found);
}
