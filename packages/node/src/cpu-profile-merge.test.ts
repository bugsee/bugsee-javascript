import { describe, expect, it } from 'vitest';
import { mergeCpuProfiles } from './cpu-profile-merge';
import type { CpuProfile } from './cpu-profiler';

// root(1) -> a(2) -> b(3); sampled at the given absolute times (microseconds).
const seg = (
  startTime: number,
  times: number[],
  ids = [3, 2, 3],
  over: Partial<CpuProfile> = {},
): CpuProfile => {
  let prev = startTime;
  return {
    nodes: [
      { id: 1, hitCount: 0, children: [2], callFrame: { functionName: '(root)' } },
      { id: 2, hitCount: 1, children: [3], callFrame: { functionName: 'a' } },
      { id: 3, hitCount: 2, children: [], callFrame: { functionName: 'b' } },
    ],
    startTime,
    endTime: (times[times.length - 1] ?? startTime) + 5,
    samples: ids.slice(0, times.length),
    timeDeltas: times.map((t) => {
      const d = t - prev;
      prev = t;
      return d;
    }),
    ...over,
  };
};

type N = { id: number; children: number[]; hitCount: number; callFrame: { functionName: string } };

describe('mergeCpuProfiles', () => {
  it('is undefined for nothing, and for no sample left', () => {
    expect(mergeCpuProfiles([])).toBeUndefined();
    expect(mergeCpuProfiles([seg(0, [])], 1)).toBeUndefined();
    expect(mergeCpuProfiles([seg(0, [10, 20, 30]), seg(100, [110])], 1000)).toBeUndefined();
  });

  it('a lone profile with no samples is no profile, like several of them', () => {
    expect(mergeCpuProfiles([seg(0, [])])).toBeUndefined();
    expect(mergeCpuProfiles([seg(0, [], [], { samples: undefined })])).toBeUndefined();
  });

  it('a lone profile with samples but no timeDeltas is no profile (no timeline)', () => {
    expect(
      mergeCpuProfiles([seg(0, [1, 2, 3], [3, 2, 3], { timeDeltas: undefined })]),
    ).toBeUndefined();
  });

  it('a lone profile whose timeDeltas do not match its samples is rebuilt: only the timed samples stay', () => {
    const out = mergeCpuProfiles([seg(0, [1, 2, 3], [3, 2, 3], { timeDeltas: [1, 1] })]);
    expect(out?.samples).toEqual([3, 2]);
    expect(out?.timeDeltas).toEqual([1, 1]);
  });

  it('a lone profile with more timeDeltas than samples is returned as-is', () => {
    const one = seg(0, [1, 2, 3], [3, 2, 3], { samples: [3, 2], timeDeltas: [1, 1, 1] });
    expect(mergeCpuProfiles([one])).toBe(one);
  });

  it('returns a lone profile as-is, but not when the cutoff trims it', () => {
    const one = seg(0, [10, 20, 30]);
    expect(mergeCpuProfiles([one])).toBe(one);
    expect(mergeCpuProfiles([one], 0)).toBe(one);
    expect(mergeCpuProfiles([one], 1)).not.toBe(one);
  });

  it('puts every chunk under ONE root with unique ids; samples, children and hit counts stay consistent', () => {
    const m = mergeCpuProfiles([seg(0, [10, 20, 30]), seg(100, [110, 120])]);
    const nodes = m?.nodes as N[];
    expect(nodes.map((n) => n.id)).toEqual([1, 2, 3, 4, 5]);
    expect(nodes.map((n) => n.callFrame.functionName)).toEqual(['(root)', 'a', 'b', 'a', 'b']);
    expect(nodes[0]?.children).toEqual([2, 4]); // both chunks' trees hang off the single root
    expect(nodes[1]?.children).toEqual([3]);
    expect(nodes[3]?.children).toEqual([5]); // remapped, not left pointing at the first chunk's ids
    expect(m?.samples).toEqual([3, 2, 3, 5, 4]);
    expect(nodes.map((n) => n.hitCount)).toEqual([0, 1, 2, 1, 1]); // recomputed, not the stale V8 counts
  });

  it('re-times samples on the shared clock: a gap between chunks is one real interval', () => {
    const m = mergeCpuProfiles([seg(0, [10, 20, 30]), seg(1000, [1010, 1020])]);
    expect(m?.startTime).toBe(0);
    expect(m?.endTime).toBe(1025);
    expect(m?.timeDeltas).toEqual([10, 10, 10, 980, 10]);
  });

  it('drops samples before the cutoff and starts the profile at the first kept one', () => {
    const m = mergeCpuProfiles([seg(0, [10, 20, 30]), seg(1000, [1010, 1020])], 20);
    expect(m?.samples).toEqual([2, 3, 5, 4]);
    expect(m?.startTime).toBe(20);
    expect(m?.timeDeltas).toEqual([0, 10, 980, 10]);
    expect((m?.nodes as N[]).map((n) => n.hitCount)).toEqual([0, 1, 1, 1, 1]);
  });

  it('drops the call frames only the trimmed samples used (no function names from outside the window)', () => {
    // b(3) is sampled only before the cutoff; a(2) survives
    const merged = mergeCpuProfiles([seg(0, [10, 20, 30], [3, 2, 2])], 15);
    expect(merged?.samples).toHaveLength(2);
    const nodes = (merged?.nodes ?? []) as N[];
    const names = nodes.map((n) => (n.callFrame as { functionName: string }).functionName);
    expect(names).toEqual(['(root)', 'a']);
    expect(nodes[0]?.children).toEqual([2]);
    expect(nodes[1]?.children).toEqual([]);
    expect(merged?.samples).toEqual([2, 2]);
    // a deep sample keeps its whole ancestor chain, even when other samples were trimmed
    const deep = mergeCpuProfiles([seg(0, [10, 20, 30], [2, 2, 3])], 25);
    expect((deep?.nodes as N[]).map((n) => [n.id, n.children])).toEqual([
      [1, [2]],
      [2, [3]],
      [3, []],
    ]);
    // an untrimmed merge keeps the whole tree
    expect(mergeCpuProfiles([seg(0, [10, 20, 30], [3, 2, 2])], 5)?.nodes).toHaveLength(3);
  });

  it('renumbers across chunks: a wholly trimmed first chunk leaves no gap in the ids, deep ancestors stay', () => {
    // each chunk: root(1) -> a(2) -> {b(3), c(4)}; first chunk samples at 10, 20 (cut), second at 110, 120
    const chunkOf = (start: number, times: number[], ids: number[]): CpuProfile => ({
      nodes: [
        { id: 1, hitCount: 0, children: [2], callFrame: { functionName: '(root)' } },
        { id: 2, hitCount: 0, children: [3, 4], callFrame: { functionName: 'a' } },
        { id: 3, hitCount: 0, children: [], callFrame: { functionName: 'b' } },
        { id: 4, hitCount: 0, children: [], callFrame: { functionName: 'c' } },
      ],
      startTime: start,
      endTime: (times[times.length - 1] ?? start) + 5,
      samples: ids,
      timeDeltas: times.map((t, i) => t - (i === 0 ? start : (times[i - 1] as number))),
    });
    const merged = mergeCpuProfiles(
      [chunkOf(0, [10, 20], [3, 4]), chunkOf(100, [110, 120], [1, 4])],
      50,
    );
    const nodes = (merged?.nodes ?? []) as N[];
    expect(nodes.map((n) => [n.id, n.callFrame.functionName, n.children, n.hitCount])).toEqual([
      [1, '(root)', [2], 1], // a sample on the root keeps the root as id 1
      [2, 'a', [3], 0],
      [3, 'c', [], 1],
    ]);
    expect(merged?.samples).toEqual([1, 3]);
  });

  it('prunes a huge node list without overflowing the call stack', () => {
    const count = 300_000;
    const nodes = Array.from({ length: count + 1 }, (_, i) => ({
      id: i + 1,
      hitCount: 0,
      children: [] as number[],
      callFrame: { functionName: 'f' },
    }));
    (nodes[0] as { children: number[] }).children = nodes.slice(1).map((n) => n.id);
    const big: CpuProfile = {
      nodes,
      startTime: 0,
      endTime: count + 100,
      samples: [count + 1, ...Array.from({ length: count - 1 }, (_, i) => i + 2)],
      timeDeltas: [10, ...Array.from({ length: count - 1 }, () => 1)],
    };
    // the first sample (node count+1) is before the cutoff; every other node is kept
    expect(mergeCpuProfiles([big], 10.5)?.nodes).toHaveLength(count); // root + count-1 sampled nodes
  });

  it('keeps the first chunk start when the cutoff trims nothing', () => {
    expect(mergeCpuProfiles([seg(5, [10]), seg(100, [110])], 5)?.startTime).toBe(5);
  });

  it('tolerates a segment without samples/deltas, and a sample of an unknown node', () => {
    const bare = seg(0, [], [], { samples: undefined, timeDeltas: undefined });
    const m = mergeCpuProfiles([bare, seg(100, [110, 120], [3, 99])]);
    expect(m?.samples).toEqual([5]); // b of the second chunk (the bare chunk's tree holds ids 1-3), remapped; 99 has no node
    expect(m?.nodes).toHaveLength(5);
  });

  it('drops per-line positionTicks, which would still count samples the cutoff trims', () => {
    const a = seg(0, [10, 20, 30]);
    (a.nodes[2] as Record<string, unknown>).positionTicks = [{ line: 1, ticks: 2 }];
    const m = mergeCpuProfiles([a, seg(100, [110])], 15);
    expect((m?.nodes as Array<Record<string, unknown>>).every((n) => !('positionTicks' in n))).toBe(
      true,
    );
  });

  it('does not mutate its inputs', () => {
    const a = seg(0, [10, 20, 30]);
    const copy = JSON.stringify(a);
    mergeCpuProfiles([a, seg(100, [110])], 15);
    expect(JSON.stringify(a)).toBe(copy);
  });
});
