import { debugIdsForFiles, scrubFramePath } from '@bugsee/core';
import type { CpuProfile } from './cpu-profiler';

// The `profile.json` DOCUMENT on node/bun (spec: `sdk/reporting/bundle/profile.md`): the merged V8 `.cpuprofile` plus a
// top-level `debugIds` map and a `bugsee` header (the wall-clock anchor, and the truncation marker when chunks were
// dropped). DevTools and speedscope ignore the two extra keys.
//
// Frame urls are scrubbed by the SAME rules as a crash frame's `file` (`file://` stripped, a dependency cut at its first
// `node_modules/`, an application path relative to the app root), so the profile carries the same data class as a crash
// report and the `debugIds` keys (the crash-frame registrations, scrubbed the same way) equal the urls the frames carry.
// Whether to go further than crash frames is an open product question (bugsee-javascript#558, question 2).

/** The top-level `bugsee` key of `profile.json`. */
export interface ProfileHeader {
  /** Epoch ms at which the profile's monotonic clock read 0. */
  timeOriginEpochMs: number;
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
  timeOriginEpochMs: number;
  /** Present when the memory backstop dropped chunks that were still in the window. */
  truncation?: {
    reason: 'samples' | 'stacks';
    droppedChunks: number;
    droppedSamples: number;
  };
  /** The `debugIds` of the (scrubbed) urls; default: the crash-frame stamp's registrations. */
  debugIds?: (urls: string[]) => Record<string, string> | undefined;
  /** Told when the resolver throws (the map is then left out; the profile is kept). */
  onError?: (error: unknown) => void;
}

interface FrameNode {
  callFrame?: { url?: unknown };
}

/** Build the document from a merged profile, WITHOUT touching it (a lone retained chunk comes back from the merge as is). */
export function buildProfileDocument(
  profile: CpuProfile,
  options: ProfileDocumentOptions,
): ProfileDocument {
  const scrubbed = new Map<string, string>();
  const urls = new Set<string>();
  const nodes = profile.nodes.map((raw) => {
    const node = raw as FrameNode;
    // `positionTicks` (per-line ticks, which a lone retained chunk still carries) is not part of the document (the merge drops it
    // from a rebuilt one): it would cost size for a viewer that reads only `hitCount`, and it names source lines.
    const { positionTicks: _ticks, ...rest } = raw as FrameNode & { positionTicks?: unknown };
    const url = node.callFrame?.url;
    if (typeof url !== 'string') return rest;
    let clean = scrubbed.get(url);
    if (clean === undefined) {
      clean = scrubFramePath(url);
      scrubbed.set(url, clean);
    }
    if (clean !== '') urls.add(clean);
    return { ...rest, callFrame: { ...node.callFrame, url: clean } };
  });
  const doc: ProfileDocument = {
    ...profile,
    nodes,
    bugsee: {
      timeOriginEpochMs: options.timeOriginEpochMs,
      ...(options.truncation !== undefined
        ? { truncated: true as const, ...options.truncation }
        : {}),
    },
  };
  try {
    const resolve = options.debugIds ?? ((files: string[]) => debugIdsForFiles(files));
    const ids = resolve([...urls]);
    if (ids !== undefined) doc.debugIds = ids;
  } catch (error) {
    try {
      options.onError?.(error);
    } catch {
      // a throwing host sink must not cost the profile
    }
  }
  return doc;
}
