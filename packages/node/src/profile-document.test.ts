import fs from 'node:fs';
import os from 'node:os';
import { parseV8Stack, setStackAppRoot } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

  it('redacts a data: module url exactly as its crash frame does (#654)', () => {
    const bodies = [
      'data:text/javascript,globalThis.s="SECRET"',
      'data:text/javascript;base64,U0VDUkVU',
      'DATA:text/javascript,SECRET()',
      'file:///data:text/javascript,const%20s=%22SECRET%22;%20eval(...)?token=SECRET#SECRET2', // Bun's spelling of an eval inside a data: module
    ];
    const doc = buildProfileDocument(profile(bodies), { timeOriginEpochMs: 0 });
    bodies.forEach((body, i) => {
      const crashFile = parseV8Stack(`Error\n    at f (${body}:1:2)`)[0]?.file;
      expect(frameUrls(doc)[i + 1]).toBe(crashFile);
      expect(crashFile).toBe('data:%3Credacted%3E');
    });
    expect(JSON.stringify(doc)).not.toContain('SECRET');
  });

  it('writes no debugIds entry for a data: script, even one that registered (the real crash-frame stamp)', () => {
    const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
    const prev = g._bugseeDebugIds;
    g._bugseeDebugIds = {
      'Error\n    at <anonymous> (data:text/javascript,one():1:2)': 'id-one',
    };
    try {
      const doc = buildProfileDocument(profile(['data:text/javascript,one()']), {
        timeOriginEpochMs: 0,
      });
      expect(frameUrls(doc)[1]).toBe('data:%3Credacted%3E');
      expect('debugIds' in doc).toBe(false);
    } finally {
      g._bugseeDebugIds = prev;
    }
  });

  it('omits the anchor when it is not a finite number (a profiler with no usable endTime)', () => {
    const doc = buildProfileDocument(profile([]), { timeOriginEpochMs: Number.NaN });
    expect(doc.bugsee).toEqual({});
    expect(JSON.stringify(doc.bugsee)).toBe('{}');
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

  describe('the script stamp (#649)', () => {
    it('fills a file:// script no registration joined, keyed by the url the frame is written with', () => {
      setStackAppRoot('/srv/app');
      const asked: string[] = [];
      const doc = buildProfileDocument(
        profile(['file:///srv/app/dist/a.js', 'file:///srv/app/dist/b.js', 'node:internal/timers']),
        {
          timeOriginEpochMs: 0,
          debugIds: () => ({ './dist/a.js': 'registered' }),
          stampedDebugId: (url) => {
            asked.push(url);
            return url.endsWith('b.js') ? 'stamped-b' : 'stamped-other';
          },
        },
      );
      // a registration wins; the stamp is asked only for what it did not join, with the ORIGINAL file url
      expect(asked).toEqual(['file:///srv/app/dist/b.js']);
      expect(doc.debugIds).toEqual({ './dist/a.js': 'registered', './dist/b.js': 'stamped-b' });
      const urls = new Set(frameUrls(doc));
      for (const key of Object.keys(doc.debugIds ?? {})) expect(urls.has(key)).toBe(true);
    });

    it("is never asked for a data: script (Bun's file:///data: spelling), whose body would be read as a path (#654)", () => {
      const asked: string[] = [];
      const doc = buildProfileDocument(
        profile(['file:///data:text/javascript,const%20s=1;eval(x)', 'file:///srv/x.js']),
        {
          timeOriginEpochMs: 0,
          debugIds: () => undefined,
          stampedDebugId: (url) => {
            asked.push(url);
            return 'STAMP';
          },
        },
      );
      expect(asked).toEqual(['file:///srv/x.js']);
      expect(doc.debugIds).toEqual({ '/srv/x.js': 'STAMP' });
      expect(JSON.stringify(doc.debugIds)).not.toContain('data:');
    });

    it('is asked once per distinct script, and never for a non-file url', () => {
      const asked: string[] = [];
      const doc = buildProfileDocument(
        profile(['file:///srv/x.js', 'file:///srv/x.js', '/plain/path.js', 'https://h/a.js']),
        {
          timeOriginEpochMs: 0,
          debugIds: () => undefined,
          stampedDebugId: (url) => {
            asked.push(url);
            return 'id';
          },
        },
      );
      expect(asked).toEqual(['file:///srv/x.js']);
      expect(doc.debugIds).toEqual({ '/srv/x.js': 'id' });
    });

    it('a throwing reader costs the stamps (reported once), not the profile or what the registrations joined', () => {
      const errors: unknown[] = [];
      let reads = 0;
      const doc = buildProfileDocument(
        profile(['file:///srv/a.js', 'file:///srv/b.js', 'file:///srv/c.js']),
        {
          timeOriginEpochMs: 0,
          debugIds: () => ({ '/srv/a.js': 'reg-a' }),
          stampedDebugId: () => {
            reads++;
            throw new Error('disk');
          },
          onError: (e) => errors.push(e),
        },
      );
      expect(doc.debugIds).toEqual({ '/srv/a.js': 'reg-a' });
      expect(reads).toBe(1); // the first failure stops the stamps
      expect(errors).toHaveLength(1);
      expect(doc.nodes).toHaveLength(4);
    });

    it('a throwing registry costs the registrations only: the stamps still join (reported once)', () => {
      const errors: unknown[] = [];
      const doc = buildProfileDocument(profile(['file:///srv/a.js']), {
        timeOriginEpochMs: 0,
        debugIds: () => {
          throw new Error('hostile');
        },
        stampedDebugId: () => 'stamp-a',
        onError: (e) => errors.push(e),
      });
      expect(doc.debugIds).toEqual({ '/srv/a.js': 'stamp-a' });
      expect(errors).toHaveLength(1);
    });

    it('two different files scrubbing to one key: neither stamp is joined (one id must not describe both)', () => {
      setStackAppRoot('/srv/a');
      const asked: string[] = [];
      buildProfileDocument(
        profile(['file:///srv/a/node_modules/x/i.js', 'file:///srv/b/node_modules/x/i.js']),
        {
          timeOriginEpochMs: 0,
          debugIds: () => undefined,
          stampedDebugId: (url) => {
            asked.push(url);
            return 'id';
          },
        },
      );
      expect(asked).toEqual([]);
    });

    it('a file:// script and a non-file script written with the same key are ambiguous too (a vm.Script named like the scrubbed path)', () => {
      setStackAppRoot('/srv/a');
      const asked: string[] = [];
      for (const order of [
        ['file:///srv/a/node_modules/x/i.js', 'node_modules/x/i.js'],
        ['node_modules/x/i.js', 'file:///srv/a/node_modules/x/i.js'],
      ]) {
        const doc = buildProfileDocument(profile(order), {
          timeOriginEpochMs: 0,
          debugIds: () => undefined,
          stampedDebugId: (url) => {
            asked.push(url);
            return 'id';
          },
        });
        expect(asked).toEqual([]);
        expect('debugIds' in doc).toBe(false);
      }
    });

    it('an ambiguous key does not stop the other scripts from joining (and reports no error)', () => {
      setStackAppRoot('/srv/a');
      const errors: unknown[] = [];
      const doc = buildProfileDocument(
        profile([
          'file:///srv/a/node_modules/x/i.js',
          'file:///srv/b/node_modules/x/i.js',
          'file:///srv/a/dist/ok.js',
        ]),
        {
          timeOriginEpochMs: 0,
          debugIds: () => undefined,
          stampedDebugId: () => 'id-ok',
          onError: (e) => errors.push(e),
        },
      );
      expect(doc.debugIds).toEqual({ './dist/ok.js': 'id-ok' });
      expect(errors).toEqual([]);
    });

    it('an ambiguous key stays ambiguous however often its urls repeat (A, B, A and B, A, A)', () => {
      setStackAppRoot('/srv/a');
      const A = 'file:///srv/a/node_modules/x/i.js';
      const B = 'file:///srv/b/node_modules/x/i.js';
      for (const order of [
        [A, B, A],
        [B, A, A],
        [A, A, B, A],
      ]) {
        const asked: string[] = [];
        const doc = buildProfileDocument(profile(order), {
          timeOriginEpochMs: 0,
          debugIds: () => undefined,
          stampedDebugId: (url) => {
            asked.push(url);
            return 'id';
          },
        });
        expect(asked).toEqual([]);
        expect('debugIds' in doc).toBe(false);
      }
    });

    it('a file whose registrations CONFLICT (null) gets no stamp either: no join at all', () => {
      const asked: string[] = [];
      const doc = buildProfileDocument(profile(['file:///srv/a.js', 'file:///srv/b.js']), {
        timeOriginEpochMs: 0,
        debugIds: () => ({ '/srv/a.js': null }),
        stampedDebugId: (url) => {
          asked.push(url);
          return 'stamp';
        },
      });
      expect(asked).toEqual(['file:///srv/b.js']);
      expect(doc.debugIds).toEqual({ '/srv/b.js': 'stamp' });
    });

    it('only a string is an id (a reader answering anything else joins nothing)', () => {
      const doc = buildProfileDocument(profile(['file:///srv/a.js']), {
        timeOriginEpochMs: 0,
        debugIds: () => undefined,
        stampedDebugId: (() => 42) as unknown as (url: string) => string | undefined,
      });
      expect('debugIds' in doc).toBe(false);
    });

    it('no reader, no stamp: the registrations alone decide', () => {
      const doc = buildProfileDocument(profile(['file:///srv/a.js']), {
        timeOriginEpochMs: 0,
        debugIds: () => undefined,
      });
      expect('debugIds' in doc).toBe(false);
    });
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

  it('a throwing onError sink does not cost the profile either', () => {
    const doc = buildProfileDocument(profile(['/a.js']), {
      timeOriginEpochMs: 0,
      debugIds: () => {
        throw new Error('registry');
      },
      onError: () => {
        throw new Error('sink');
      },
    });
    expect(doc.samples).toHaveLength(1);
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

  // The default decoder is the host's `fileURLToPath`: the POSIX-path cases run on POSIX hosts only (the Windows spelling is
  // exercised through the injected decoder).
  const posixIt = it.skipIf(process.platform === 'win32');

  describe('home directories outside the application root (#713)', () => {
    const withIds = (ids: Record<string, string>, run: () => void): void => {
      const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
      const prev = g._bugseeDebugIds;
      g._bugseeDebugIds = ids;
      try {
        run();
      } finally {
        if (prev === undefined) delete g._bugseeDebugIds;
        else g._bugseeDebugIds = prev;
      }
    };
    const stack = (file: string) => `Error\n    at <anonymous> (${file}:1:2)`;

    posixIt(
      'writes a file:// url under a home directory outside the root as ~/…, and keeps the in-root and system paths',
      () => {
        setStackAppRoot('/srv/app');
        const doc = buildProfileDocument(
          profile([
            'file:///home/alice/tools/cli.js',
            'file:///Users/bob/x/y.mjs',
            'file:///root/job.js',
            'file:///srv/app/src/a.js',
            'file:///usr/lib/x.js',
          ]),
          { timeOriginEpochMs: 0, debugIds: () => undefined },
        );
        expect(frameUrls(doc)).toEqual([
          '',
          '~/tools/cli.js',
          '~/x/y.mjs',
          '~/job.js',
          './src/a.js',
          '/usr/lib/x.js',
        ]);
        expect(JSON.stringify(doc)).not.toMatch(/alice|bob/);
      },
    );

    posixIt('redacts a plain (non file://) absolute path, as a vm.Script named by its path', () => {
      const doc = buildProfileDocument(profile(['/home/alice/vm.js']), {
        timeOriginEpochMs: 0,
        debugIds: () => undefined,
      });
      expect(frameUrls(doc)[1]).toBe('~/vm.js');
    });

    it('redacts a Windows profile outside the root, as an ES module and as a CommonJS path', () => {
      setStackAppRoot('C:\\proj\\');
      const doc = buildProfileDocument(
        profile(['file:///C:/Users/alice/tools/cli.mjs', 'C:\\Users\\alice\\tools\\cli.cjs']),
        {
          timeOriginEpochMs: 0,
          debugIds: () => undefined,
          fileUrlToPath: (u) => u.replace('file:///', '').replace(/\//g, '\\'),
        },
      );
      expect(frameUrls(doc).slice(1)).toEqual(['~/tools/cli.mjs', '~\\tools\\cli.cjs']);
    });

    posixIt('treats the supplied home directory as a home too', () => {
      const doc = buildProfileDocument(profile(['file:///srv/svc/tools/cli.js']), {
        timeOriginEpochMs: 0,
        debugIds: () => undefined,
        homeDir: '/srv/svc',
      });
      expect(frameUrls(doc)[1]).toBe('~/tools/cli.js');
    });

    posixIt("defaults the home directory to the process's own", () => {
      const spy = vi.spyOn(os, 'homedir').mockReturnValue('/srv/svc');
      try {
        const doc = buildProfileDocument(profile(['file:///srv/svc/x/y.js']), {
          timeOriginEpochMs: 0,
          debugIds: () => undefined,
        });
        expect(frameUrls(doc)[1]).toBe('~/x/y.js');
      } finally {
        spy.mockRestore();
      }
    });

    posixIt('also redacts the real path of a symlinked home (module urls are realpaths)', () => {
      const home = vi.spyOn(os, 'homedir').mockReturnValue('/srv/link/alice');
      const real = vi.spyOn(fs.realpathSync, 'native').mockReturnValue('/srv/real/alice');
      try {
        const doc = buildProfileDocument(
          profile(['file:///srv/real/alice/x.js', 'file:///srv/link/alice/y.js']),
          { timeOriginEpochMs: 0, debugIds: () => undefined },
        );
        expect(frameUrls(doc).slice(1)).toEqual(['~/x.js', '~/y.js']);
        expect(real).toHaveBeenCalledWith('/srv/link/alice');
      } finally {
        home.mockRestore();
        real.mockRestore();
      }
    });

    posixIt(
      'a home symlinked under another built-in layout is redacted by its realpath, whole (no user name left)',
      () => {
        const home = vi.spyOn(os, 'homedir').mockReturnValue('/home/alice');
        const real = vi.spyOn(fs.realpathSync, 'native').mockReturnValue('/media/data/alice');
        try {
          const doc = buildProfileDocument(profile(['file:///media/data/alice/tools/cli.mjs']), {
            timeOriginEpochMs: 0,
            debugIds: () => undefined,
          });
          expect(frameUrls(doc)[1]).toBe('~/tools/cli.mjs');
        } finally {
          home.mockRestore();
          real.mockRestore();
        }
      },
    );

    posixIt('keeps the home itself when its real path cannot be resolved', () => {
      const home = vi.spyOn(os, 'homedir').mockReturnValue('/srv/link/alice');
      const real = vi.spyOn(fs.realpathSync, 'native').mockImplementation(() => {
        throw new Error('ENOENT');
      });
      try {
        const doc = buildProfileDocument(profile(['file:///srv/link/alice/y.js']), {
          timeOriginEpochMs: 0,
          debugIds: () => undefined,
        });
        expect(frameUrls(doc)[1]).toBe('~/y.js');
      } finally {
        home.mockRestore();
        real.mockRestore();
      }
    });

    posixIt(
      'does not let a failing home lookup cost the profile (the well-known homes are still redacted)',
      () => {
        const spy = vi.spyOn(os, 'homedir').mockImplementation(() => {
          throw new Error('no home');
        });
        try {
          const doc = buildProfileDocument(profile(['file:///home/alice/x.js']), {
            timeOriginEpochMs: 0,
            debugIds: () => undefined,
          });
          expect(frameUrls(doc)[1]).toBe('~/x.js');
        } finally {
          spy.mockRestore();
        }
      },
    );

    posixIt(
      "joins the debugIds by the registration's own spelling and keys them by the REDACTED url the frame carries",
      () => {
        withIds({ [stack('/home/alice/tools/cli.js')]: 'id-cli' }, () => {
          const doc = buildProfileDocument(profile(['file:///home/alice/tools/cli.js']), {
            timeOriginEpochMs: 0,
          });
          expect(frameUrls(doc)[1]).toBe('~/tools/cli.js');
          expect(doc.debugIds).toEqual({ '~/tools/cli.js': 'id-cli' });
          expect(JSON.stringify(doc)).not.toContain('alice');
        });
      },
    );

    posixIt(
      'asks the resolver for the spellings crash registrations use, never the redacted one',
      () => {
        const seen: string[][] = [];
        buildProfileDocument(profile(['file:///home/alice/cli.js']), {
          timeOriginEpochMs: 0,
          debugIds: (urls) => {
            seen.push(urls);
            return undefined;
          },
        });
        expect(seen).toEqual([['/home/alice/cli.js']]);
      },
    );

    posixIt('joins no id to a redacted key two different homes share, nor does a stamp', () => {
      withIds(
        { [stack('/home/alice/cli.js')]: 'id-a', [stack('/home/bob/cli.js')]: 'id-b' },
        () => {
          const doc = buildProfileDocument(
            profile(['file:///home/alice/cli.js', 'file:///home/bob/cli.js']),
            { timeOriginEpochMs: 0, stampedDebugId: () => 'id-stamp' },
          );
          expect(frameUrls(doc).slice(1)).toEqual(['~/cli.js', '~/cli.js']);
          expect(doc.debugIds).toBeUndefined();
        },
      );
    });

    posixIt(
      'a conflicting registration (two ids) of a redacted path blocks the join, the stamp fallback included',
      () => {
        const doc = buildProfileDocument(profile(['file:///home/alice/cli.js']), {
          timeOriginEpochMs: 0,
          debugIds: () => ({ '/home/alice/cli.js': null }),
          stampedDebugId: () => 'id-stamp',
        });
        expect(doc.debugIds).toBeUndefined();
      },
    );

    posixIt(
      'still joins one id to a written url several raw urls share when no redaction merged them (two copies of a dependency, two queries)',
      () => {
        const doc = buildProfileDocument(
          profile([
            'file:///srv/app/node_modules/dep/i.js',
            'file:///opt/g/node_modules/dep/i.js',
            'file:///opt/a.mjs?token=1',
            'file:///opt/a.mjs?token=2',
          ]),
          {
            timeOriginEpochMs: 0,
            debugIds: () => ({
              'node_modules/dep/i.js': 'id-dep',
              '/opt/a.mjs?token=%3Credacted%3E': 'id-a',
            }),
          },
        );
        expect(doc.debugIds).toEqual({
          'node_modules/dep/i.js': 'id-dep',
          '/opt/a.mjs?token=%3Credacted%3E': 'id-a',
        });
      },
    );

    posixIt('the stamp fallback keys by the redacted url', () => {
      const doc = buildProfileDocument(profile(['file:///home/alice/cli.js']), {
        timeOriginEpochMs: 0,
        debugIds: () => undefined,
        stampedDebugId: (u) => (u === 'file:///home/alice/cli.js' ? 'id-stamp' : undefined),
      });
      expect(doc.debugIds).toEqual({ '~/cli.js': 'id-stamp' });
    });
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

    posixIt(
      'writes the decoded, app-root-relative path (as a CommonJS crash frame does) for a path with a space',
      () => {
        setStackAppRoot('/srv/my app');
        const doc = withRegistry({ [stack('/srv/my app/dist/a.cjs')]: 'id-cjs' }, [
          'file:///srv/my%20app/dist/a.cjs',
        ]);
        expect(frameUrls(doc)).toEqual(['', './dist/a.cjs']);
        expect(doc.debugIds).toEqual({ './dist/a.cjs': 'id-cjs' });
      },
    );

    posixIt(
      'still joins a registration keyed by the encoded URL form (an ESM crash frame), under the frame url shown',
      () => {
        setStackAppRoot('/srv/my app');
        const doc = withRegistry({ [stack('file:///srv/my%20app/dist/b.mjs')]: 'id-esm' }, [
          'file:///srv/my%20app/dist/b.mjs',
        ]);
        expect(frameUrls(doc)).toEqual(['', './dist/b.mjs']);
        expect(doc.debugIds).toEqual({ './dist/b.mjs': 'id-esm' });
      },
    );

    posixIt(
      'a file outside the root prefers the decoded registration when both forms are registered',
      () => {
        setStackAppRoot('/srv/app');
        const doc = withRegistry(
          {
            [stack('/srv/my dir/dist/c.js')]: 'decoded',
            [stack('file:///srv/my%20dir/dist/c.js')]: 'encoded',
          },
          ['file:///srv/my%20dir/dist/c.js'],
        );
        expect(doc.debugIds).toEqual({ '/srv/my dir/dist/c.js': 'decoded' });
      },
    );

    posixIt(
      'under a root with a space, a CommonJS and an ES module registration of one file are one key: a conflict, no join (#660)',
      () => {
        setStackAppRoot('/srv/my app');
        const doc = withRegistry(
          {
            [stack('/srv/my app/dist/c.js')]: 'decoded',
            [stack('file:///srv/my%20app/dist/c.js')]: 'encoded',
          },
          ['file:///srv/my%20app/dist/c.js'],
        );
        expect(doc.debugIds).toBeUndefined();
      },
    );

    posixIt('keeps the scrubbed encoded form when the URL cannot be turned into a path', () => {
      const doc = buildProfileDocument(profile(['file://remote-host/share/x.js']), {
        timeOriginEpochMs: 0,
        debugIds: () => undefined,
      });
      expect(frameUrls(doc)).toEqual(['', 'remote-host/share/x.js']);
    });

    posixIt(
      'keeps a query string or fragment of a module URL: two cache-busted instances stay two frames with their own ids',
      () => {
        setStackAppRoot('/srv/app');
        const doc = withRegistry(
          {
            [stack('file:///srv/app/dist/a.mjs?v=1')]: 'v1',
            [stack('file:///srv/app/dist/a.mjs?v=2#top')]: 'v2',
          },
          ['file:///srv/app/dist/a.mjs?v=1', 'file:///srv/app/dist/a.mjs?v=2#top'],
        );
        expect(frameUrls(doc)).toEqual(['', './dist/a.mjs?v=1', './dist/a.mjs?v=2#top']);
        expect(doc.debugIds).toEqual({ './dist/a.mjs?v=1': 'v1', './dist/a.mjs?v=2#top': 'v2' });
      },
    );

    posixIt('decodes a non-ASCII path', () => {
      setStackAppRoot('/srv/café');
      const doc = withRegistry({ [stack('/srv/café/a.cjs')]: 'id-nonascii' }, [
        'file:///srv/caf%C3%A9/a.cjs',
      ]);
      expect(frameUrls(doc)).toEqual(['', './a.cjs']);
      expect(doc.debugIds).toEqual({ './a.cjs': 'id-nonascii' });
    });

    // A Windows host: `fileURLToPath` answers with backslashes, which the scrubber's `/node_modules/` cut and its app-root match
    // (`/`-spelled) cannot see, so the frame keeps the ENCODED url's scrubbed spelling (the one an ES module crash frame has) and
    // the decoded path only serves the join (a CommonJS registration is `C:\...`).
    it('a Windows dependency whose decoded path holds a # is shown as its ES module crash frame is (cut at node_modules, encoded)', () => {
      setStackAppRoot('C:\\proj');
      const url = 'file:///C:/proj/node_modules/p%23/a.js';
      const crash = parseV8Stack(`Error\n    at f (${url}:1:2)`)[0]?.file;
      const doc = buildProfileDocument(profile([url]), {
        timeOriginEpochMs: 0,
        fileUrlToPath: () => 'C:\\proj\\node_modules\\p#\\a.js',
      });
      expect(crash).toBe('node_modules/p%23/a.js');
      expect(frameUrls(doc)).toEqual(['', crash]);
    });

    it('on a backslash-path host keeps the encoded spelling for the frame and joins a decoded registration', () => {
      const doc = (() => {
        const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
        const prev = g._bugseeDebugIds;
        g._bugseeDebugIds = { [stack('C:\\proj\\node_modules\\pkg\\a.js')]: 'win-id' };
        try {
          return buildProfileDocument(profile(['file:///C:/proj/node_modules/pkg/a.js']), {
            timeOriginEpochMs: 0,
            fileUrlToPath: () => 'C:\\proj\\node_modules\\pkg\\a.js',
          });
        } finally {
          if (prev === undefined) delete g._bugseeDebugIds;
          else g._bugseeDebugIds = prev;
        }
      })();
      // the dependency path is cut (no absolute `C:` path ships), exactly as an ES module crash frame
      expect(frameUrls(doc)).toEqual(['', 'node_modules/pkg/a.js']);
      expect(doc.debugIds).toEqual({ 'node_modules/pkg/a.js': 'win-id' });
    });

    it('on a backslash-path host a file under the application root is written relative, as its ES module crash frame is (#657)', () => {
      setStackAppRoot('C:\\proj');
      const doc = buildProfileDocument(
        profile(['file:///C:/proj/src/a.js', 'file:///D:/other/b.js']),
        {
          timeOriginEpochMs: 0,
          debugIds: () => undefined,
          fileUrlToPath: (u) => u.replace('file:///', '').replace(/\//g, '\\'),
        },
      );
      // under the root: relative with forward slashes, as an ES module crash frame; elsewhere: the encoded absolute one
      expect(frameUrls(doc)).toEqual(['', './src/a.js', '/D:/other/b.js']);
    });

    it.each([
      ['/Users/John Smith/app', 'file:///Users/John%20Smith/app/dist/main.mjs', 'John'],
      ['/Users/Jos\u00e9/app', 'file:///Users/Jos%C3%A9/app/dist/main.mjs', 'Jos'],
      ['\\\\corp-srv\\share\\app', 'file://corp-srv/share/app/dist/main.mjs', 'corp-srv'],
    ])('a POSIX/UNC ES module file under %s: crash file, registration key and profile url are one string (#660)', (root, url, leak) => {
      setStackAppRoot(root);
      const crash = parseV8Stack(`Error\n    at f (${url}:9:9)`)[0]?.file;
      const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
      const prev = g._bugseeDebugIds;
      g._bugseeDebugIds = { [`Error\n    at <anonymous> (${url}:1:234)`]: 'esm-x' };
      try {
        const doc = buildProfileDocument(profile([url]), { timeOriginEpochMs: 0 });
        expect(crash).toBe('./dist/main.mjs');
        expect(frameUrls(doc)).toEqual(['', crash]);
        expect(doc.debugIds).toEqual({ [crash as string]: 'esm-x' });
        expect(JSON.stringify(doc)).not.toContain(leak);
      } finally {
        if (prev === undefined) delete g._bugseeDebugIds;
        else g._bugseeDebugIds = prev;
      }
    });

    it('a Windows ES module file: the crash frame file, the registration key and the profile url are one string (#657)', () => {
      setStackAppRoot('C:\\Users\\alice\\app');
      const url = 'file:///C:/Users/alice/app/dist/main.mjs';
      const crash = parseV8Stack(`Error\n    at f (${url}:9:9)`)[0]?.file;
      const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
      const prev = g._bugseeDebugIds;
      g._bugseeDebugIds = { [`Error\n    at <anonymous> (${url}:1:234)`]: 'esm-win' };
      try {
        const doc = buildProfileDocument(profile([url]), {
          timeOriginEpochMs: 0,
          fileUrlToPath: (u) => decodeURIComponent(u.replace('file:///', '')).replace(/\//g, '\\'),
        });
        expect(crash).toBe('./dist/main.mjs');
        expect(frameUrls(doc)).toEqual(['', crash]);
        expect(doc.debugIds).toEqual({ [crash as string]: 'esm-win' });
        expect(JSON.stringify(doc)).not.toContain('alice');
      } finally {
        if (prev === undefined) delete g._bugseeDebugIds;
        else g._bugseeDebugIds = prev;
      }
    });

    it('a Windows CommonJS file named a#b.mjs at the root does not take the id of the ES module a + fragment #b.mjs', () => {
      setStackAppRoot('C:\\app');
      const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
      const prev = g._bugseeDebugIds;
      // registered by the ES module `file:///C:/app/a#b.mjs` (file `a`, fragment `#b.mjs`): its key is `./a#b.mjs`
      g._bugseeDebugIds = {
        'Error\n    at <anonymous> (file:///C:/app/a#b.mjs:1:234)': 'esm-fragment',
      };
      try {
        const doc = buildProfileDocument(profile(['file:///C:/app/a%23b.mjs']), {
          timeOriginEpochMs: 0,
          fileUrlToPath: (u) => decodeURIComponent(u.replace('file:///', '')).replace(/\//g, '\\'),
        });
        expect(frameUrls(doc)).toEqual(['', './a%23b.mjs']);
        expect(doc.debugIds).toBeUndefined();
      } finally {
        if (prev === undefined) delete g._bugseeDebugIds;
        else g._bugseeDebugIds = prev;
      }
    });

    it('a root-level Windows file whose name holds a % does not take the id registered for the ES module a#b.mjs', () => {
      setStackAppRoot('C:\\app');
      const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
      const prev = g._bugseeDebugIds;
      // a CommonJS file literally named `a%23b.mjs`: decoded path `C:\app\a%23b.mjs`, spelled `./a%23b.mjs` (the ES module `a#b.mjs`'s key)
      g._bugseeDebugIds = {
        'Error\n    at <anonymous> (file:///C:/app/a%23b.mjs:1:2)': 'esm-hash',
      };
      try {
        const doc = buildProfileDocument(profile(['file:///C:/app/a%2523b.mjs']), {
          timeOriginEpochMs: 0,
          fileUrlToPath: (u) => decodeURIComponent(u.replace('file:///', '')).replace(/\//g, '\\'),
        });
        expect(frameUrls(doc)).toEqual(['', './a%2523b.mjs']);
        expect(doc.debugIds).toBeUndefined();
      } finally {
        if (prev === undefined) delete g._bugseeDebugIds;
        else g._bugseeDebugIds = prev;
      }
    });

    it('a Windows file under the root with a ?query asks for both spellings, each with the query', () => {
      setStackAppRoot('C:\\app');
      const seen: string[][] = [];
      buildProfileDocument(profile(['file:///C:/app/src/a.js?v=2']), {
        timeOriginEpochMs: 0,
        debugIds: (urls) => {
          seen.push(urls);
          return undefined;
        },
        fileUrlToPath: (u) => decodeURIComponent(u.replace('file:///', '')).replace(/\//g, '\\'),
      });
      expect(seen[0]).toEqual(['./src/a.js?v=2', './src\\a.js?v=2']);
    });

    it('a CommonJS path whose first # comes before its first backslash is not offered as the key of an ES module with a fragment', () => {
      setStackAppRoot('C:\\app');
      const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
      const prev = g._bugseeDebugIds;
      // the ES module `x` + fragment `#y\z.mjs`: a backslash is legal in a url fragment, its key is `./x#y\z.mjs`
      g._bugseeDebugIds = {
        'Error\n    at <anonymous> (file:///C:/app/x#y\\z.mjs:1:2)': 'esm-frag',
      };
      try {
        const doc = buildProfileDocument(profile(['file:///C:/app/x%23y/z.mjs']), {
          timeOriginEpochMs: 0,
          fileUrlToPath: (u) => decodeURIComponent(u.replace('file:///', '')).replace(/\//g, '\\'),
        });
        expect(doc.debugIds).toBeUndefined();
      } finally {
        if (prev === undefined) delete g._bugseeDebugIds;
        else g._bugseeDebugIds = prev;
      }
    });

    it('a file under a UNC root is written as its decoded relative path, and a CommonJS registration joins it', () => {
      setStackAppRoot('\\\\server\\share\\app');
      const doc = buildProfileDocument(profile(['file://server/share/app/src/a.js']), {
        timeOriginEpochMs: 0,
        debugIds: () => ({ './src\\a.js': 'unc-id' }),
        fileUrlToPath: () => '\\\\server\\share\\app\\src\\a.js',
      });
      // an ES module crash frame under a UNC root is written relative with forward slashes (#660), as under a drive-letter root (#657);
      // the decoded backslash spelling a CommonJS frame has only serves the join
      expect(frameUrls(doc)).toEqual(['', './src/a.js']);
      expect(doc.debugIds).toEqual({ './src/a.js': 'unc-id' });
    });

    it('under a UNC root a CommonJS file in a directory holding a # does not join (its decoded key could be another module key)', () => {
      setStackAppRoot('\\\\server\\share\\app');
      const doc = buildProfileDocument(profile(['file://server/share/app/x%23y/z.js']), {
        timeOriginEpochMs: 0,
        debugIds: () => ({ './x#y\\z.js': 'unc-hash' }),
        fileUrlToPath: () => '\\\\server\\share\\app\\x#y\\z.js',
      });
      // `./x#y\z.js` could be the key of the ES module `x` + fragment `#y\z.js`: no join beats a wrong one (as under a drive-letter root)
      expect(Object.values(doc.debugIds ?? {})).toEqual([]);
    });

    it('a POSIX file with a backslash and a ? in its name is not offered as the key of an ES module with a query', () => {
      setStackAppRoot('/srv/app');
      const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
      const prev = g._bugseeDebugIds;
      // the ES module `a` + query `?b\\c.js` has the key `./a?b\\c.js`
      g._bugseeDebugIds = {
        'Error\n    at <anonymous> (file:///srv/app/a?b\\c.js:1:2)': 'esm-query',
      };
      try {
        const doc = buildProfileDocument(profile(['file:///srv/app/a%3Fb%5Cc.js']), {
          timeOriginEpochMs: 0,
          fileUrlToPath: () => '/srv/app/a?b\\c.js',
        });
        expect(doc.debugIds).toBeUndefined();
      } finally {
        if (prev === undefined) delete g._bugseeDebugIds;
        else g._bugseeDebugIds = prev;
      }
    });

    it('a Windows file under the root joins a CommonJS registration and an ES module one', () => {
      setStackAppRoot('C:\\app');
      const seen: string[][] = [];
      const doc = buildProfileDocument(profile(['file:///C:/app/src/a.js']), {
        timeOriginEpochMs: 0,
        debugIds: (urls) => {
          seen.push(urls);
          return { './src\\a.js': 'cjs-id' };
        },
        fileUrlToPath: (u) => decodeURIComponent(u.replace('file:///', '')).replace(/\//g, '\\'),
      });
      expect(doc.debugIds).toEqual({ './src/a.js': 'cjs-id' });
      expect(seen[0]).toEqual(['./src/a.js', './src\\a.js']);
      // a root-level file has one spelling: nothing is asked twice
      const flat = buildProfileDocument(profile(['file:///C:/app/a.js']), {
        timeOriginEpochMs: 0,
        debugIds: (urls) => {
          seen.push(urls);
          return undefined;
        },
        fileUrlToPath: (u) => decodeURIComponent(u.replace('file:///', '')).replace(/\//g, '\\'),
      });
      expect(flat.debugIds).toBeUndefined();
      expect(seen[1]).toEqual(['./a.js']);
    });

    it('the backslash test looks at the path only, not at a backslash in the query', () => {
      setStackAppRoot('/srv/app');
      const doc = buildProfileDocument(profile(['file:///srv/app/a.mjs?p=a\\b']), {
        timeOriginEpochMs: 0,
        debugIds: () => undefined,
        fileUrlToPath: (u) => u.replace('file://', ''),
      });
      expect(frameUrls(doc)).toEqual(['', './a.mjs?p=a\\b']);
    });

    it('keeps the encoded spelling when decoding would put a ? or # into the file name, so it never collides with a url suffix', () => {
      setStackAppRoot('/srv/app');
      const doc = buildProfileDocument(
        profile([
          'file:///srv/app/a%3Fb.mjs',
          'file:///srv/app/c%23d.mjs',
          'file:///srv/app/a?b.mjs',
          'file:///srv/app/a%253Fb.mjs',
        ]),
        {
          timeOriginEpochMs: 0,
          debugIds: () => ({ './a?b.mjs': 'id-query', './a%3Fb.mjs': 'id-name' }),
          fileUrlToPath: (u) => decodeURIComponent(u.replace('file://', '').replace(/[?#].*/, '')),
        },
      );
      // the name-with-? module is NOT written as the query spelling of another module
      // (a file literally named `a%3Fb.mjs` is `a%253Fb.mjs` in a url: its encoded spelling stays distinct from the `?` one)
      expect(frameUrls(doc)).toEqual([
        '',
        './a%3Fb.mjs',
        './c%23d.mjs',
        './a?b.mjs',
        './a%253Fb.mjs',
      ]);
      // each frame is keyed by its own written url; the decoded spelling of an encoded name is NOT a join alternate (it would read as
      // another module's key), so the literal `a%3Fb.mjs` file (written `./a%253Fb.mjs`) gets no id from the `./a%3Fb.mjs` registration
      expect(doc.debugIds).toEqual({
        './a%3Fb.mjs': 'id-name',
        './a?b.mjs': 'id-query',
      });
    });

    it('a ?, # or % in the APPLICATION ROOT does not stop the file being written relative to the application root', () => {
      setStackAppRoot('/srv/C#/100%/app');
      const doc = buildProfileDocument(profile(['file:///srv/C%23/100%25/app/src/a.cjs']), {
        timeOriginEpochMs: 0,
        debugIds: () => undefined,
        fileUrlToPath: (u) => decodeURIComponent(u.replace('file://', '')),
      });
      expect(frameUrls(doc)).toEqual(['', './src/a.cjs']);
    });

    it('on a backslash-path host a # in a directory does not stop the file being written relative either', () => {
      setStackAppRoot('C:\\C#\\proj');
      const doc = buildProfileDocument(profile(['file:///C:/C%23/proj/src/a.js']), {
        timeOriginEpochMs: 0,
        debugIds: () => undefined,
        fileUrlToPath: (u) => decodeURIComponent(u.replace('file:///', '')).replace(/\//g, '\\'),
      });
      expect(frameUrls(doc)).toEqual(['', './src/a.js']);
    });

    it("a ? or # in a directory (below the root) stays encoded, so it never collides with another module's query", () => {
      setStackAppRoot('/srv/app');
      const doc = buildProfileDocument(
        profile([
          'file:///srv/app/d%3F/b.mjs',
          'file:///srv/app/d?/b.mjs',
          'file:///srv/app/e%23/b.mjs',
        ]),
        {
          timeOriginEpochMs: 0,
          debugIds: () => undefined,
          fileUrlToPath: (u) => decodeURIComponent(u.replace('file://', '').replace(/[?#].*/, '')),
        },
      );
      expect(frameUrls(doc)).toEqual(['', './d%3F/b.mjs', './d?/b.mjs', './e%23/b.mjs']);
    });

    it('a backslash-path file under the root whose NAME or directory holds a # stays encoded AND relative (no volume path, no user name)', () => {
      setStackAppRoot('C:\\Users\\alice\\app');
      const seen: string[][] = [];
      const doc = buildProfileDocument(
        profile([
          'file:///C:/Users/alice/app/src/a%23b.js?v=2',
          'file:///C:/Users/alice/app/src/C%23/util%20x.js',
        ]),
        {
          timeOriginEpochMs: 0,
          // an ES module registration is keyed by its crash-frame spelling, which is relative to the root (#657)
          debugIds: (urls) => {
            seen.push(urls);
            return { './src/C%23/util%20x.js': 'esm-id' };
          },
          fileUrlToPath: (u) =>
            decodeURIComponent(u.replace('file:///', '').replace(/[?#].*/, '')).replace(
              /\//g,
              '\\',
            ),
        },
      );
      expect(frameUrls(doc)).toEqual(['', './src/a%23b.js?v=2', './src/C%23/util%20x.js']);
      expect(JSON.stringify(doc)).not.toContain('alice');
      // joined through the relative spelling a Windows ES module crash frame carries
      expect(doc.debugIds).toEqual({ './src/C%23/util%20x.js': 'esm-id' });
      expect(seen[0]).toContain('./src/C%23/util%20x.js');
      // a CommonJS registration (the decoded, backslash spelling) joins the same frame
      const cjs = buildProfileDocument(
        profile(['file:///C:/Users/alice/app/src/C%23/util%20x.js']),
        {
          timeOriginEpochMs: 0,
          debugIds: () => ({ './src\\C#\\util x.js': 'cjs-id' }),
          fileUrlToPath: (u) => decodeURIComponent(u.replace('file:///', '')).replace(/\//g, '\\'),
        },
      );
      expect(cjs.debugIds).toEqual({ './src/C%23/util%20x.js': 'cjs-id' });
    });

    it('a backslash-path file OUTSIDE the root whose name holds a # keeps the encoded absolute spelling', () => {
      setStackAppRoot('C:\\proj');
      const doc = buildProfileDocument(profile(['file:///D:/other/a%23b.js']), {
        timeOriginEpochMs: 0,
        debugIds: () => undefined,
        fileUrlToPath: (u) => decodeURIComponent(u.replace('file:///', '')).replace(/\//g, '\\'),
      });
      expect(frameUrls(doc)).toEqual(['', '/D:/other/a%23b.js']);
    });

    it('an ordinary ?query or #fragment on a module url is kept and does not force the encoded spelling', () => {
      setStackAppRoot('/srv/app');
      const doc = buildProfileDocument(
        profile(['file:///srv/app/a%20b.mjs?v=2', 'file:///srv/app/b%20c.mjs#frag']),
        {
          timeOriginEpochMs: 0,
          debugIds: () => undefined,
          fileUrlToPath: (u) => decodeURIComponent(u.replace('file://', '').replace(/[?#].*/, '')),
        },
      );
      // decoded (the spaces), query and fragment kept
      expect(frameUrls(doc)).toEqual(['', './a b.mjs?v=2', './b c.mjs#frag']);
    });

    it('a ? # or % in the application root does not stop a dependency under it being written decoded either', () => {
      setStackAppRoot('/srv/100%/C#/app');
      const doc = buildProfileDocument(
        profile(['file:///srv/100%25/C%23/app/node_modules/my%20pkg/a.cjs']),
        {
          timeOriginEpochMs: 0,
          debugIds: () => undefined,
          fileUrlToPath: (u) => decodeURIComponent(u.replace('file://', '')),
        },
      );
      expect(frameUrls(doc)).toEqual(['', 'node_modules/my pkg/a.cjs']);
    });

    it('a ?query holding a url does not defeat the application-root cut, and the frame equals the crash-frame file of the same url', () => {
      setStackAppRoot('/srv/app');
      const url = 'file:///srv/app/a.mjs?next=https://cdn.example/x';
      const doc = buildProfileDocument(profile([url]), {
        timeOriginEpochMs: 0,
        debugIds: () => undefined,
        fileUrlToPath: (u) => u.replace('file://', '').replace(/[?#].*/, ''),
      });
      // what an ES module's crash frame carries for the same url
      const crashFile = parseV8Stack(`Error\n    at <anonymous> (${url}:1:2)`)[0]?.file;
      expect(crashFile).toBe('./a.mjs?next=https://cdn.example/x');
      expect(frameUrls(doc)).toEqual(['', crashFile]);
    });

    it('a sensitive query on a module url is redacted exactly as its ES module crash frame redacts it, and joins its registration', () => {
      setStackAppRoot('/srv/app');
      const url = 'file:///srv/app/a%20b.mjs?token=SECRET&v=2#frag';
      const crashFile = parseV8Stack(`Error\n    at <anonymous> (${url}:1:2)`)[0]?.file as string;
      expect(crashFile).not.toContain('SECRET');
      const doc = buildProfileDocument(profile([url]), {
        timeOriginEpochMs: 0,
        debugIds: () => ({ [crashFile]: 'esm-id' }),
        fileUrlToPath: (u) => decodeURIComponent(u.replace('file://', '').replace(/[?#].*/, '')),
      });
      expect(JSON.stringify(doc)).not.toContain('SECRET');
      expect(frameUrls(doc)[1]).toBe(`./a b.mjs${crashFile.slice(crashFile.indexOf('?'))}`);
      expect(doc.debugIds).toEqual({ [frameUrls(doc)[1] as string]: 'esm-id' });
    });

    posixIt(
      'skips the join when ANY spelling of a file is conflicted (null), never reviving it through another spelling',
      () => {
        setStackAppRoot('/srv/app');
        const doc = buildProfileDocument(
          profile(['file:///srv/my%20dir/a.cjs', 'file:///srv/my%20dir/b.cjs']),
          {
            timeOriginEpochMs: 0,
            // the decoded spelling conflicted (null); the encoded one has an id (it would win through the fallback)
            debugIds: () => ({
              '/srv/my dir/a.cjs': null,
              '/srv/my%20dir/a.cjs': 'C',
              '/srv/my dir/b.cjs': 'B',
            }),
          },
        );
        expect(doc.debugIds).toEqual({ '/srv/my dir/b.cjs': 'B' });
        // a conflict on ANOTHER spelling than the first one asked also cancels the join
        const other = buildProfileDocument(profile(['file:///srv/my%20dir/a.cjs']), {
          timeOriginEpochMs: 0,
          debugIds: () => ({ '/srv/my dir/a.cjs': 'X', '/srv/my%20dir/a.cjs': null }),
        });
        expect('debugIds' in other).toBe(false);
      },
    );

    posixIt(
      "a decoded alternate holding ? # or % never joins another module's id (a%3Fb.mjs vs a?b.mjs)",
      () => {
        setStackAppRoot('/srv/app');
        const doc = buildProfileDocument(profile(['file:///srv/app/a%3Fb.mjs']), {
          timeOriginEpochMs: 0,
          // only the DISTINCT module `a?b.mjs` registered (the decoded alternate of the profiled one reads the same)
          debugIds: () => ({ './a?b.mjs': 'other-module' }),
        });
        expect('debugIds' in doc).toBe(false);
      },
    );

    posixIt(
      'two raw urls sharing one written url: a conflict on either blocks the shared key, in any order',
      () => {
        setStackAppRoot('/srv/app');
        // `/srv/o/a b.cjs` decoded from an encoded and from a raw-space spelling: both are written `/srv/o/a b.cjs`
        const urls = ['file:///srv/o/a%20b.cjs', 'file:///srv/o/a b.cjs'];
        for (const order of [urls, [...urls].reverse()]) {
          const doc = buildProfileDocument(profile(order), {
            timeOriginEpochMs: 0,
            debugIds: () => ({ '/srv/o/a%20b.cjs': null, '/srv/o/a b.cjs': 'ID' }),
          });
          expect('debugIds' in doc).toBe(false);
        }
      },
    );

    posixIt(
      'a CommonJS file named x\\y.js?q does not take the id of the ES module x\\y.js + ?q (#660)',
      () => {
        setStackAppRoot('/srv/app');
        const esmKey = parseV8Stack('Error\n    at f (file:///srv/app/x%5Cy.js?q:1:2)')[0]?.file;
        const doc = buildProfileDocument(profile(['file:///srv/app/x%5Cy.js%3Fq']), {
          timeOriginEpochMs: 0,
          debugIds: () => ({ [esmKey as string]: 'esm-id' }),
        });
        expect('debugIds' in doc).toBe(false);
      },
    );

    posixIt('asks the resolver for each distinct form once', () => {
      setStackAppRoot('/srv/my app');
      const seen: string[][] = [];
      buildProfileDocument(
        profile([
          'file:///srv/my%20app/dist/a.cjs',
          'file:///srv/my%20app/dist/a.cjs',
          'file:///srv/o%20x/b.cjs',
          'file:///srv/o%20x/b.cjs',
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
      expect(seen).toEqual([['./dist/a.cjs', '/srv/o x/b.cjs', '/srv/o%20x/b.cjs', '/plain.js']]);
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
