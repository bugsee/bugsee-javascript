import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  debugIdsForFiles,
  isDataFrameFile,
  redactHomePath,
  sanitizeQueryTail,
  scrubFramePath,
} from '@bugsee/core';
import { NumberIsFinite, ObjectFromEntries } from '@bugsee/util';
import type { CpuProfile } from './cpu-profiler';

// The `profile.json` DOCUMENT on node/bun (spec: `sdk/reporting/bundle/profile.md`): the merged V8 `.cpuprofile` plus a
// top-level `debugIds` map and a `bugsee` header (the wall-clock anchor, and the truncation marker when chunks were
// dropped). DevTools and speedscope ignore the two extra keys.
//
// Frame urls are scrubbed by the SAME rules as a crash frame's `file` (`file://` stripped, a dependency cut at its first
// `node_modules/`, an application path relative to the app root), so the profile carries the same data class as a crash
// report and the `debugIds` keys (the crash-frame registrations, scrubbed the same way, or a script's own stamp: #649) equal the urls the frames carry.
// Going further than crash frames, decided by the owner (#558 question 2, #713): an absolute path OUTSIDE the app root that sits in a home directory
// (`/home/<user>/…`, `C:\Users\<user>\…`, or the process's own home) is written `~/…` (`redactHomePath`), so neither the home directory nor the
// user name ships. That is applied HERE only, to the written url and so to the `debugIds` keys; the registrations are still looked up by their own
// (crash-frame) spelling. A crash frame's `file` is unchanged (applying it there is a grouping decision, bugsee-javascript#713). On a Windows host a file under the
// app root (outside `node_modules/`) is written relative with forward slashes, as an ES module crash frame is (bugsee-javascript#657); a dependency under the root is written here as `./node_modules\\…` (or, when its path holds `?`, `#` or `%`, as `./node_modules/…` with encoded segments) where its crash frame is cut to `node_modules/…`, and the join covers both spellings.

/** The top-level `bugsee` key of `profile.json`. */
export interface ProfileHeader {
  /** Epoch ms at which the profile's clock read 0, measured when the newest chunk was collected (absent when it could not be). */
  timeOriginEpochMs?: number;
  truncated?: true;
  /** The budget that tripped (the most recent drop's). */
  reason?: 'samples' | 'stacks';
  droppedChunks?: number;
  droppedSamples?: number;
}

export type ProfileDocument = CpuProfile & {
  debugIds?: Record<string, string>;
  bugsee: ProfileHeader;
};

export interface ProfileDocumentOptions {
  /** Epoch ms of the profile clock's zero; omitted from the header when not a finite number. */
  timeOriginEpochMs: number;
  /** Present when the memory backstop dropped chunks that were still in the window. */
  truncation?: {
    reason: 'samples' | 'stacks';
    droppedChunks: number;
    droppedSamples: number;
  };
  /** The `debugIds` of the (scrubbed) urls; default: the crash-frame stamp's registrations. */
  debugIds?: (urls: string[]) => Record<string, string | null> | undefined;
  /**
   * The debug id a script carries in its own `//# debugId=` stamp, by its original `file://` url: the fallback for a script no
   * registration joined (#649: under `--enable-source-maps` the registration's top frame is the ORIGINAL file, while a profile
   * frame always names the generated script). Asked only for `file://` urls, once per distinct script.
   */
  stampedDebugId?: (fileUrl: string) => string | undefined;
  /** The home directory whose paths outside the app root are written `~/…`; default the process's own (`os.homedir()`). Well-known `/home/<user>`, `/Users/<user>`, `C:\\Users\\<user>` homes are always redacted. */
  homeDir?: string;
  /** `file://` url to local path; default `node:url`'s `fileURLToPath` (injectable so the Windows spelling is testable anywhere). */
  fileUrlToPath?: (url: string) => string;
  /** Told when the resolver throws (the map is then left out; the profile is kept). */
  onError?: (error: unknown) => void;
}

interface FrameNode {
  callFrame?: { url?: unknown };
}

/**
 * Whether a decoded spelling could be the written url of ANOTHER module: it holds `?`, `#` or `%` (a query, a fragment or an escape),
 * unless a backslash comes first. An ES module's written url has a `\` only inside its query or fragment (the URL parser turns one in a
 * file path into `/`), so a spelling whose first backslash precedes its first `?`, `#` or `%` is a CommonJS path that no ES module shares.
 */
function readsAsModuleKey(decoded: string): boolean {
  const special = decoded.search(/[?#%]/);
  if (special < 0) return false;
  const backslash = decoded.indexOf('\\');
  return backslash < 0 || backslash > special;
}

/**
 * The url a frame is written with (`shown`) and, for a `file://` url, the other spelling a registration may be keyed by (the `alts`).
 * V8's profile spells every script as a URL (`file:///srv/my%20app/a.cjs`), but a CommonJS stack frame, and so its crash-frame
 * `file` and its debug-id registration, is the decoded path (`/srv/my app/a.cjs`), while an ES module's stays the encoded URL (outside the application root; under it, it is decoded as the CommonJS one is unless the remainder holds `?`, `#`, `%` or `\`, which keeps every segment encoded, #660).
 * The frame is written with the DECODED form (what the application root is compared against, so a path under it ships relative
 * however it is spelled) and a registration under either spelling joins it. A module URL's `?query` and `#fragment` are kept
 * (they tell two instances of one file apart). On a host whose paths use backslashes (Windows) a file under a drive-letter application root is
 * written as an ES module crash frame is (relative, forward slashes; the decoded backslash form only serves the join); a file under a `\\server\share` root likewise (#660); any other
 * path (outside the root) keeps the encoded spelling (an ES module crash frame's), and the decoded form then only serves the join. The encoded spelling
 * is likewise kept when the decoded path (as written, below the application root or `node_modules/`) holds a `?`, `#` or `%` (the decoded spelling of two different files could collide); such a file UNDER the application root (drive-letter, UNC or POSIX; #657/#660) is written as the ES module crash frame is: relative with each segment encoded (`./src/C%23/util.js`, no volume or user name), the decoded spelling then only serving the join; a decoded spelling holding `?`, `#` or `%` is not a join alternate when it could read as another module's key (see `readsAsModuleKey`).
 */
function formsOf(url: string, toPath: (url: string) => string): { shown: string; alts: string[] } {
  const encoded = scrubFramePath(url);
  if (!url.startsWith('file://')) return { shown: encoded, alts: [] };
  const cut = url.search(/[?#]/);
  // The suffix is sanitized exactly as an ES module crash frame sanitizes it (its `?token=…` must not ship, and the written url is the join key).
  const suffix = cut < 0 ? '' : sanitizeQueryTail(url.slice(cut));
  let path: string;
  try {
    path = toPath(cut < 0 ? url : url.slice(0, cut));
  } catch {
    return { shown: encoded, alts: [] }; // not a local path (a remote host, a malformed escape)
  }
  // A path with a backslash (a Windows host; a POSIX file with a `\\` in its name takes this route too, and gets the same, injective spelling) under the application root: an ES module crash frame of this very url is written relative too
  // (`./src/a.js`, forward slashes, no volume or user name; #657), so that is what the frame shows. The decoded backslash spelling is what
  // a CommonJS frame (and its registration) has and only serves the join.
  if (path.includes('\\') && encoded.startsWith('./')) {
    const decodedPath = scrubFramePath(path);
    const decodedSpelling = decodedPath + suffix;
    // Never a join alternate when it holds `?`, `#` or `%` (`./a#b.mjs` is also the written url of the distinct module `a` + fragment `#b.mjs`).
    const ambiguous = readsAsModuleKey(decodedPath);
    return {
      shown: encoded,
      alts: ambiguous ? [] : [decodedSpelling],
    };
  }
  // The path alone is scrubbed and the suffix appended after: a `?next=https://…` in the suffix would otherwise read as a url and
  // skip the application-root cut (an ES module crash frame of the same url takes the same route, the scheme being stripped before the url test; a suffix that itself holds `/node_modules/` is the one case where a crash frame cuts differently, the join still works through the alternate spelling).
  const scrubbed = scrubFramePath(path) + suffix;
  // A backslash path that did not take the route above and is not under the root (or whose decoded path holds `?`, `#` or `%`) is shown with the encoded crash-frame spelling below (the decoded form then only serves the join). A Windows dependency under the root without those characters is shown decoded by the final return (the scrubber cuts only at a forward-slash `/node_modules/`).
  // A decoded `?`, `#` or `%` in the path (`a%3Fb.mjs`, a directory `d%3F/`, a file literally named `a%3Fb.mjs`) would read as a url
  // suffix or as another file's escape and collide with a different module's frame: keep an encoded spelling, which is
  // injective (the absolute one outside the root; under it, the relative one with each segment encoded). Only what the scrubber WRITES counts: everything before the first `node_modules/` (or the application root) is cut off, so it cannot make two frames collide.
  const decoded = scrubbed.slice(0, scrubbed.length - suffix.length);
  if (/[?#%]/.test(decoded) || (path.includes('\\') && !scrubbed.startsWith('./'))) {
    // The frame shows the url's own crash-frame spelling (`encoded`): a file under the application root already carries the relative,
    // segment-encoded one (`./src/C%23/util.js`, #657/#660), a dependency its `node_modules/…` cut, anything else the encoded absolute path.
    const shown = encoded;
    // The decoded spelling is a join alternate only where it cannot read as another module's key: `a%3Fb.mjs` decodes to `a?b.mjs`,
    // which is ALSO the written url of the distinct module `file:///srv/app/a?b.mjs` (file `a`, query `?b.mjs`), so it must not supply
    // that module's id (a CommonJS file with such a name loses its join: a missing id beats a wrong one). A backslash path is exempt
    // here: an ES module crash frame under the root encodes a backslash of its PATH (handled above; one in its query or fragment is kept, which `readsAsModuleKey` guards) and a dependency's
    // is cut to `node_modules/…`, so a `./…` spelling holding a backslash has no module key to collide with.
    const ambiguous = /[?#%]/.test(decoded) && !path.includes('\\');
    return { shown, alts: [encoded, ...(ambiguous ? [] : [scrubbed])].filter((f) => f !== shown) };
  }
  return { shown: scrubbed, alts: encoded === scrubbed ? [] : [encoded] };
}

/** The process's own home directory and its real path (module urls are realpaths); empty when the host cannot say (the well-known homes are redacted regardless). */
function ownHomeDirs(): string[] {
  let home: string;
  try {
    home = os.homedir();
  } catch {
    return [];
  }
  try {
    const real = fs.realpathSync.native(home);
    return real === home ? [home] : [home, real];
  } catch {
    return [home];
  }
}

/** Build the document from a merged profile, WITHOUT touching it (a lone retained chunk comes back from the merge as is). */
export function buildProfileDocument(
  profile: CpuProfile,
  options: ProfileDocumentOptions,
): ProfileDocument {
  const toPath = options.fileUrlToPath ?? fileURLToPath;
  const ownHomes = options.homeDir !== undefined ? [options.homeDir] : ownHomeDirs();
  // At least one pass, so the well-known homes are redacted even when the host cannot name its own.
  const homes: Array<string | undefined> = ownHomes.length === 0 ? [undefined] : ownHomes;
  const forms = new Map<string, { shown: string; alts: string[]; written: string }>();
  const owners = new Map<string, string | null>(); // written -> the raw url written with it (any scheme); null: several (ambiguous)
  const asked = new Set<string>();
  const shownOf = new Map<string, string>(); // written -> the spelling before redaction
  const merged = new Set<string>(); // written urls that more than one shown spelling was redacted to
  const nodes = profile.nodes.map((raw) => {
    const node = raw as FrameNode;
    // `positionTicks` (per-line ticks, which a lone retained chunk still carries) is not part of the document (the merge drops it
    // from a rebuilt one): it would cost size for a viewer that reads only `hitCount`, and it names source lines.
    const { positionTicks: _ticks, ...rest } = raw as FrameNode & { positionTicks?: unknown };
    const url = node.callFrame?.url;
    if (typeof url !== 'string') return rest;
    let form = forms.get(url);
    if (form === undefined) {
      const parts = formsOf(url, toPath);
      form = {
        ...parts,
        written: homes.reduce<string>((path, home) => redactHomePath(path, home), parts.shown),
      };
      forms.set(url, form);
    }
    if (form.shown !== '') asked.add(form.shown);
    for (const alt of form.alts) asked.add(alt);
    // Two different raw urls written with one key (copies of a dependency under different roots, one file imported with different secret
    // queries, a `file://` script and a `vm.Script` named like its scrubbed path) cannot both own its entry: no stamp is joined to an
    // ambiguous key, rather than one script's id to the other's frames.
    const known = owners.get(form.written);
    if (known === undefined) owners.set(form.written, url);
    else if (known !== url) owners.set(form.written, null);
    // Redaction merged two DIFFERENT shown spellings into one written url (two homes -> `~/cli.js`): their registrations cannot be told apart.
    const was = shownOf.get(form.written);
    if (was === undefined) shownOf.set(form.written, form.shown);
    else if (was !== form.shown) merged.add(form.written);
    return { ...rest, callFrame: { ...node.callFrame, url: form.written } };
  });
  const doc: ProfileDocument = {
    ...profile,
    nodes,
    bugsee: {
      ...(NumberIsFinite(options.timeOriginEpochMs)
        ? { timeOriginEpochMs: options.timeOriginEpochMs }
        : {}),
      ...(options.truncation !== undefined
        ? { truncated: true as const, ...options.truncation }
        : {}),
    },
  };
  const report = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {
      // a throwing host sink must not cost the profile
    }
  };
  // Keyed by the url each frame is WRITTEN with (exact equality is the contract), valued by whichever spelling was registered.
  const found = new Map<string, string>();
  // Written urls whose registrations CONFLICT: no join at all, the stamp fallback included (a missing id beats a possibly wrong one).
  const blocked = new Set<string>();
  try {
    const resolve = options.debugIds ?? ((files: string[]) => debugIdsForFiles(files));
    const ids = resolve([...asked]);
    if (ids !== undefined) {
      // String values only: a url named like an inherited member (`constructor`) has no id. `null` is a CONFLICT (two registrations, two
      // ids): the file has no join at all, so no other spelling of it may revive one.
      const own = (key: string): string | null | undefined => {
        const id = ids[key];
        return id === null || typeof id === 'string' ? id : undefined;
      };
      // A written url several raw urls share is blocked as soon as ANY of them is conflicted (whatever the iteration order).
      const answered: Array<[string, string | undefined]> = [];
      for (const { shown, alts, written } of forms.values()) {
        const answers = [shown, ...alts].map(own);
        if (answers.includes(null)) blocked.add(written);
        else
          answered.push([
            written,
            answers.find((candidate) => candidate !== undefined) as string | undefined,
          ]);
      }
      for (const [shown, id] of answered) {
        // A written url several raw urls share (two homes redacted to one `~/cli.js`) has no registration joined either.
        if (id !== undefined && !blocked.has(shown) && !merged.has(shown)) found.set(shown, id);
      }
    }
  } catch (error) {
    report(error); // the registrations are lost; the scripts' own stamps below still apply
  }
  // The script's own stamp joins what no registration did (#649). A failing reader stops the stamps (reported once) and
  // keeps what was already joined.
  if (options.stampedDebugId !== undefined) {
    try {
      for (const [written, fileUrl] of owners) {
        if (
          fileUrl === null ||
          !fileUrl.startsWith('file://') ||
          // A data: script (Bun spells the eval inside one `file:///data:…`) has no file: its body must not be read as a path (#654).
          isDataFrameFile(written) ||
          found.has(written) ||
          blocked.has(written)
        )
          continue;
        const id = options.stampedDebugId(fileUrl);
        if (typeof id === 'string') found.set(written, id);
      }
    } catch (error) {
      report(error);
    }
  }
  if (found.size > 0) doc.debugIds = ObjectFromEntries(found);
  return doc;
}
