import type { CpuProfile } from './cpu-profiler';

// Merge several V8 cpuprofile SEGMENTS (the chunks the rolling controller retains) into ONE cpuprofile.
//
// Each segment is a complete profile with its own node ids (1-based, root first) and its own `startTime`, but all
// segments of one inspector session share V8's monotonic microsecond clock. So the merge is: one root, every
// segment's call tree hung off it under fresh ids; every sample re-timed to an ABSOLUTE microsecond and the deltas
// recomputed over the whole, which keeps real gaps between chunks (nothing is invented across them).

interface NodeLike {
  id: number;
  hitCount?: number;
  children?: number[];
  [key: string]: unknown;
}

/** The top-level `bugsee` key of a truncated `profile.json` (same shape as the browser's). */
export interface TruncationMarker {
  truncated: true;
  /** The budget that tripped (the most recent drop's). */
  reason: 'samples' | 'stacks';
  droppedChunks: number;
  droppedSamples: number;
}

export type MergedCpuProfile = CpuProfile & { bugsee?: TruncationMarker };

/** Absolute (microsecond) time of every sample of one segment. */
function sampleTimes(profile: CpuProfile): number[] {
  let t = profile.startTime;
  return (profile.timeDeltas ?? []).map((delta) => {
    t += delta;
    return t;
  });
}

/**
 * Drop the call frames no kept sample reaches (a frame only a trimmed sample used would still ship its function name
 * and script location from outside the window), keeping each kept sample's ancestors. Re-numbers `nodes` (in place)
 * sequentially and rewrites `samples` and `children` to match; the root stays id 1.
 */
function pruneUnsampled(nodes: NodeLike[], samples: number[]): void {
  const keep = new Set<number>();
  for (const id of samples) keep.add(id);
  // children come after their parent id-wise within a segment, but not across the merged list: walk from the leaves
  const parent = new Map<number, number>();
  for (const node of nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  for (const id of samples) {
    for (let up = parent.get(id); up !== undefined && !keep.has(up); up = parent.get(up))
      keep.add(up);
  }
  const renumbered = new Map<number, number>();
  const kept = nodes.filter((n) => keep.has(n.id));
  kept.forEach((n, i) => {
    renumbered.set(n.id, i + 1);
  });
  for (const n of kept) {
    n.children = (n.children ?? []).flatMap((c) => {
      const mapped = renumbered.get(c);
      return mapped === undefined ? [] : [mapped];
    });
    n.id = renumbered.get(n.id) as number;
  }
  nodes.length = 0;
  for (const node of kept) nodes.push(node);
  samples.forEach((id, i) => {
    samples[i] = renumbered.get(id) as number;
  });
}

/**
 * Merge `profiles` (oldest first) into one. Samples before `cutoffUs` (an absolute microsecond on the shared clock)
 * are dropped. With one profile with timestamped samples (`samples`, and a `timeDeltas` entry for each) and nothing cut it is returned as-is; with fewer `timeDeltas` than `samples` it is rebuilt and the untimed samples are dropped. `undefined` for no profiles or no samples left.
 */
export function mergeCpuProfiles(
  profiles: readonly CpuProfile[],
  cutoffUs = -Infinity,
): CpuProfile | undefined {
  const first = profiles[0];
  const last = profiles[profiles.length - 1];
  if (first === undefined || last === undefined) return undefined;
  // As-is only when it carries timestamped samples (samples without one `timeDeltas` entry each have no timeline to place).
  if (
    profiles.length === 1 &&
    first.startTime >= cutoffUs &&
    (first.samples?.length ?? 0) > 0 &&
    (first.timeDeltas?.length ?? 0) >= (first.samples?.length ?? 0)
  )
    return first;

  const root = { ...((first.nodes[0] ?? { id: 1 }) as NodeLike) } as NodeLike;
  root.id = 1;
  root.hitCount = 0;
  root.children = [];
  const nodes: NodeLike[] = [root];
  const samples: number[] = [];
  const times: number[] = [];
  let trimmed = false;

  for (const profile of profiles) {
    const source = profile.nodes as NodeLike[];
    const rootId = source[0]?.id;
    // Fresh sequential ids: the segment's root maps to the merged root (1), every other node to the next free id.
    const ids = new Map<number, number>();
    let next = nodes.length + 1;
    for (const node of source) ids.set(node.id, node.id === rootId ? 1 : next++);
    for (const node of source) {
      const children: number[] = [];
      for (const child of node.children ?? []) {
        const mapped = ids.get(child);
        if (mapped !== undefined) children.push(mapped);
      }
      if (node.id === rootId) {
        for (const child of children) (root.children as number[]).push(child);
      } else {
        // `positionTicks` (per-line ticks) is dropped: it would still count samples the cutoff trims, and hitCount is recounted.
        const { positionTicks: _ticks, ...rest } = node;
        nodes.push({ ...rest, id: ids.get(node.id) as number, hitCount: 0, children });
      }
    }
    const profileSamples = profile.samples ?? [];
    const at = sampleTimes(profile);
    profileSamples.forEach((id, i) => {
      const t = at[i];
      if (t === undefined || t < cutoffUs) {
        trimmed = true;
        return;
      }
      const mapped = ids.get(id);
      if (mapped === undefined) return;
      samples.push(mapped);
      times.push(t);
    });
  }

  if (samples.length === 0) return undefined;
  if (trimmed) pruneUnsampled(nodes, samples);
  for (const id of samples)
    (nodes[id - 1] as NodeLike).hitCount = ((nodes[id - 1] as NodeLike).hitCount ?? 0) + 1;
  // The window began at the first kept sample when the cutoff trimmed the oldest chunk, else when the first chunk did.
  const startTime = cutoffUs > first.startTime ? (times[0] as number) : first.startTime;
  return {
    nodes,
    startTime,
    endTime: last.endTime,
    samples,
    timeDeltas: times.map((t, i) => t - (i === 0 ? startTime : (times[i - 1] as number))),
  };
}
