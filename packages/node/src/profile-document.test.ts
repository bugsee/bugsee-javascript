import { setStackAppRoot } from '@bugsee/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { CpuProfile } from './cpu-profiler';
import { buildProfileDocument, type ProfileDocument } from './profile-document';

const node = (id: number, url: string, children: number[] = []) => ({
  id,
  callFrame: { functionName: `f${id}`, scriptId: '1', url, lineNumber: 0, columnNumber: 0 },
  hitCount: 1,
  children,
});

const profile = (urls: string[]): CpuProfile => ({
  nodes: [
    node(
      1,
      '',
      urls.map((_, i) => i + 2),
    ),
    ...urls.map((u, i) => node(i + 2, u)),
  ],
  startTime: 5_000_000,
  endTime: 5_003_000,
  samples: urls.map((_, i) => i + 2),
  timeDeltas: urls.map(() => 1000),
});

const frameUrls = (doc: ProfileDocument): string[] =>
  (doc.nodes as { callFrame: { url: string } }[]).map((n) => n.callFrame.url);

afterEach(() => setStackAppRoot(undefined));

describe('buildProfileDocument', () => {
  it('writes the anchor, and the truncation fields only when there is a truncation', () => {
    const plain = buildProfileDocument(profile([]), { timeOriginEpochMs: 1234 });
    expect(plain.bugsee).toEqual({ timeOriginEpochMs: 1234 });
    const cut = buildProfileDocument(profile([]), {
      timeOriginEpochMs: 1234,
      truncation: { reason: 'stacks', droppedChunks: 2, droppedSamples: 9 },
    });
    expect(cut.bugsee).toEqual({
      timeOriginEpochMs: 1234,
      truncated: true,
      reason: 'stacks',
      droppedChunks: 2,
      droppedSamples: 9,
    });
  });

  it('scrubs frame urls by the crash-frame rules, on a copy (the retained profile is untouched)', () => {
    setStackAppRoot('/srv/app');
    const input = profile([
      'file:///srv/app/src/main.js',
      'file:///srv/app/node_modules/dep/index.js',
      'node:internal/timers',
      'file:///opt/other/x.js',
    ]);
    const before = JSON.stringify(input);
    const doc = buildProfileDocument(input, { timeOriginEpochMs: 0, debugIds: () => undefined });
    expect(frameUrls(doc)).toEqual([
      '',
      './src/main.js',
      'node_modules/dep/index.js',
      'node:internal/timers',
      '/opt/other/x.js',
    ]);
    expect(JSON.stringify(input)).toBe(before);
    expect(doc).not.toBe(input);
    // everything but the urls is carried over
    expect(doc.samples).toEqual(input.samples);
    expect(doc.timeDeltas).toEqual(input.timeDeltas);
    expect(doc.startTime).toBe(input.startTime);
    expect(doc.endTime).toBe(input.endTime);
  });

  it('drops positionTicks from every node, with or without a url, without touching the input', () => {
    const input: CpuProfile = {
      nodes: [
        { id: 1, positionTicks: [{ line: 1, ticks: 2 }] },
        { ...node(2, '/a.js'), positionTicks: [{ line: 3, ticks: 4 }] },
      ],
      startTime: 0,
      endTime: 1,
    };
    const doc = buildProfileDocument(input, { timeOriginEpochMs: 0, debugIds: () => undefined });
    expect(JSON.stringify(doc.nodes)).not.toContain('positionTicks');
    expect(JSON.stringify(input.nodes)).toContain('positionTicks');
    expect((doc.nodes[1] as ReturnType<typeof node>).callFrame.url).toBe('/a.js');
  });

  it('keeps nodes without a callFrame url as they are', () => {
    const doc = buildProfileDocument(
      { nodes: [{ id: 1 }, { id: 2, callFrame: { functionName: 'x' } }], startTime: 0, endTime: 0 },
      { timeOriginEpochMs: 0 },
    );
    expect(doc.nodes).toEqual([{ id: 1 }, { id: 2, callFrame: { functionName: 'x' } }]);
  });

  it('passes the resolver the SCRUBBED urls: unique, non-empty, in first-seen order', () => {
    setStackAppRoot('/srv/app');
    const seen: string[][] = [];
    const doc = buildProfileDocument(
      profile(['file:///srv/app/a.js', 'file:///srv/app/a.js', 'file:///srv/app/b.js']),
      {
        timeOriginEpochMs: 0,
        debugIds: (urls) => {
          seen.push([...urls]);
          return { './a.js': 'id-a' };
        },
      },
    );
    expect(seen).toEqual([['./a.js', './b.js']]);
    expect(doc.debugIds).toEqual({ './a.js': 'id-a' });
  });

  it('omits debugIds when there are none (never an empty map)', () => {
    const doc = buildProfileDocument(profile(['/a.js']), {
      timeOriginEpochMs: 0,
      debugIds: () => undefined,
    });
    expect('debugIds' in doc).toBe(false);
  });

  it('a url named like an inherited member (constructor, __proto__) is not given an id', () => {
    const doc = buildProfileDocument(profile(['constructor', '__proto__', 'real.js']), {
      timeOriginEpochMs: 0,
      debugIds: () => ({ 'real.js': 'id' }),
    });
    expect(doc.debugIds).toEqual({ 'real.js': 'id' });
  });

  it('writes no debugIds when the resolver answers only for urls the profile does not reference', () => {
    const doc = buildProfileDocument(profile(['/a.js']), {
      timeOriginEpochMs: 0,
      debugIds: () => ({ '/other.js': 'id' }),
    });
    expect('debugIds' in doc).toBe(false);
  });

  it('a throwing resolver costs the map, never the profile', () => {
    const failures: unknown[] = [];
    const doc = buildProfileDocument(profile(['/a.js']), {
      timeOriginEpochMs: 0,
      debugIds: () => {
        throw new Error('registry');
      },
      onError: (e) => failures.push(e),
    });
    expect('debugIds' in doc).toBe(false);
    expect(doc.samples).toHaveLength(1);
    expect(failures).toHaveLength(1);
  });

  it('keys equal the callFrame.url set against real registrations (the crash-frame stamp), incl. a query', () => {
    setStackAppRoot('/srv/app');
    const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
    const prev = g._bugseeDebugIds;
    const stack = (file: string) => `Error\n    at <anonymous> (${file}:1:234)`;
    g._bugseeDebugIds = {
      [stack('/srv/app/dist/main.js')]: 'id-main',
      [stack('/srv/app/node_modules/dep/index.js')]: 'id-dep',
      [stack('/srv/app/dist/unused.js')]: 'id-unused',
    };
    try {
      const doc = buildProfileDocument(
        profile([
          'file:///srv/app/dist/main.js',
          'file:///srv/app/node_modules/dep/index.js',
          'file:///srv/app/dist/other.js',
        ]),
        { timeOriginEpochMs: 0 },
      );
      expect(doc.debugIds).toEqual({
        './dist/main.js': 'id-main',
        'node_modules/dep/index.js': 'id-dep',
      });
      const urls = new Set(frameUrls(doc));
      for (const key of Object.keys(doc.debugIds ?? {})) expect(urls.has(key)).toBe(true);
    } finally {
      if (prev === undefined) delete g._bugseeDebugIds;
      else g._bugseeDebugIds = prev;
    }
  });

  describe('file:// urls (the profile carries the URL form, a CommonJS stack the decoded path)', () => {
    const stack = (file: string) => `Error\n    at <anonymous> (${file}:1:234)`;
    const withRegistry = (registry: Record<string, string>, urls: string[]) => {
      const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
      const prev = g._bugseeDebugIds;
      g._bugseeDebugIds = registry;
      try {
        return buildProfileDocument(profile(urls), { timeOriginEpochMs: 0 });
      } finally {
        if (prev === undefined) delete g._bugseeDebugIds;
        else g._bugseeDebugIds = prev;
      }
    };

    it('writes the decoded, app-root-relative path (as a CommonJS crash frame does) for a path with a space', () => {
      setStackAppRoot('/srv/my app');
      const doc = withRegistry({ [stack('/srv/my app/dist/a.cjs')]: 'id-cjs' }, [
        'file:///srv/my%20app/dist/a.cjs',
      ]);
      expect(frameUrls(doc)).toEqual(['', './dist/a.cjs']);
      expect(doc.debugIds).toEqual({ './dist/a.cjs': 'id-cjs' });
    });

    it('still joins a registration keyed by the encoded URL form (an ESM crash frame), under the frame url shown', () => {
      setStackAppRoot('/srv/my app');
      const doc = withRegistry({ [stack('file:///srv/my%20app/dist/b.mjs')]: 'id-esm' }, [
        'file:///srv/my%20app/dist/b.mjs',
      ]);
      expect(frameUrls(doc)).toEqual(['', './dist/b.mjs']);
      expect(doc.debugIds).toEqual({ './dist/b.mjs': 'id-esm' });
    });

    it('prefers the decoded registration when both forms are registered', () => {
      setStackAppRoot('/srv/my app');
      const doc = withRegistry(
        {
          [stack('/srv/my app/dist/c.js')]: 'decoded',
          [stack('file:///srv/my%20app/dist/c.js')]: 'encoded',
        },
        ['file:///srv/my%20app/dist/c.js'],
      );
      expect(doc.debugIds).toEqual({ './dist/c.js': 'decoded' });
    });

    it('keeps the scrubbed encoded form when the URL cannot be turned into a path', () => {
      const doc = buildProfileDocument(profile(['file://remote-host/share/x.js']), {
        timeOriginEpochMs: 0,
        debugIds: () => undefined,
      });
      expect(frameUrls(doc)).toEqual(['', 'remote-host/share/x.js']);
    });

    it('asks the resolver for each distinct form once', () => {
      setStackAppRoot('/srv/my app');
      const seen: string[][] = [];
      buildProfileDocument(
        profile([
          'file:///srv/my%20app/dist/a.cjs',
          'file:///srv/my%20app/dist/a.cjs',
          '/plain.js',
        ]),
        {
          timeOriginEpochMs: 0,
          debugIds: (urls) => {
            seen.push([...urls]);
            return undefined;
          },
        },
      );
      expect(seen).toEqual([['./dist/a.cjs', '/srv/my%20app/dist/a.cjs', '/plain.js']]);
    });
  });

  it('the result is still a valid .cpuprofile for DevTools/speedscope (extra top-level keys only)', () => {
    const doc = buildProfileDocument(profile(['/a.js']), {
      timeOriginEpochMs: 1,
      debugIds: () => ({ '/a.js': 'x' }),
    });
    const roundTripped = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
    expect(Object.keys(roundTripped).sort()).toEqual(
      ['bugsee', 'debugIds', 'endTime', 'nodes', 'samples', 'startTime', 'timeDeltas'].sort(),
    );
  });
});
