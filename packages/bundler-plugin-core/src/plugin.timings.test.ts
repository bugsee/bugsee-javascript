import type { UnpluginOptions } from 'unplugin';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BugseePluginOptions } from './resolve';
import type { BuildTimer } from './timings';

// The timing hooks of each bundler (timings.ts, design doc §7): what each one lets us OBSERVE, and nothing more.
// The upload is stubbed, so the timer handed to it is read as the run would read it.
// The timer is snapshotted when the upload RECEIVES it: a phase recorded after the run started would not be
// registered, and reading the timer later would hide that.
const { uploadSpy, snapshots } = vi.hoisted(() => {
  const snapshots: unknown[][] = [];
  return {
    snapshots,
    uploadSpy: vi.fn(async (_resolved: unknown, _outDir: string, deps?: unknown) => {
      const timer = (deps as { timer?: { tasks(): unknown[] } } | undefined)?.timer;
      snapshots.push(timer?.tasks() ?? []);
      return undefined;
    }),
  };
});
vi.mock('./resolve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./resolve')>()),
  runPluginUpload: uploadSpy,
}));
const { stampSpy } = vi.hoisted(() => ({
  stampSpy: vi.fn(async (_store: unknown, _options?: unknown) => ({ stamped: [] as string[] })),
}));
vi.mock('./stamp-assets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./stamp-assets')>()),
  stampAssets: stampSpy,
}));

const { bugseeUnpluginFactory } = await import('./plugin');
const makePlugin = (options: BugseePluginOptions, framework: string): UnpluginOptions =>
  bugseeUnpluginFactory({ appToken: 'tok', ...options }, { framework } as never) as UnpluginOptions;

const timerOf = (call: number): Pick<BuildTimer, 'tasks'> => {
  const tasks = snapshots[call] as ReturnType<BuildTimer['tasks']> | undefined;
  if (tasks === undefined) {
    throw new Error(`upload call #${call} did not happen`);
  }
  return { tasks: () => tasks };
};
const phases = (timer: Pick<BuildTimer, 'tasks'>) =>
  timer.tasks().map((t) => [t.path, t.category, t.startMs, t.endMs]);

beforeEach(() => {
  uploadSpy.mockClear();
  snapshots.length = 0;
  stampSpy.mockReset();
  stampSpy.mockImplementation(async () => ({ stamped: [] }));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1000);
});
afterEach(() => {
  vi.useRealTimers();
});

const at = (ms: number): void => {
  vi.setSystemTime(ms);
};

describe('vite / rollup: buildStart -> buildEnd -> renderStart -> generateBundle -> writeBundle', () => {
  type Hooks = {
    buildStart(): void;
    buildEnd(): void;
    renderStart(output?: object): void;
    generateBundle: {
      handler(o: object, b: Record<string, unknown>, isWrite?: boolean): Promise<void>;
    };
    writeBundle(o: object, b?: object): Promise<void>;
  };
  const bundle = (): Record<string, unknown> => ({
    'a.js': { type: 'chunk', fileName: 'a.js', code: 'x', map: {} },
    'a.js.map': { type: 'asset', fileName: 'a.js.map', source: '{}' },
  });

  for (const kind of ['vite', 'rollup'] as const) {
    it(`${kind}: names the graph, the render, the plugin's stamp and the write`, async () => {
      const h = makePlugin({}, kind)[kind] as unknown as Hooks;
      const output = { dir: '/out' };
      at(1000);
      h.buildStart();
      at(1400);
      h.buildEnd();
      at(1450);
      h.renderStart();
      at(1900);
      stampSpy.mockImplementation(async () => {
        at(1960);
        return { stamped: [] };
      });
      await h.generateBundle.handler(output, bundle(), true);
      at(2100);
      await h.writeBundle(output, bundle());

      expect([...phases(timerOf(0))].sort((x, y) => Number(x[2]) - Number(y[2]))).toEqual([
        ['build:transform', 'transform', 1000, 1400],
        ['build:render', 'bundle', 1450, 1900],
        ['bugsee:stamp', 'bugsee', 1900, 1960],
        ['build:write', 'emit', 1960, 2100],
      ]);
    });

    it(`${kind}: two outputs register separately, each with the build's graph and only its own phases`, async () => {
      const h = makePlugin({}, kind)[kind] as unknown as Hooks;
      const a = { dir: '/out/a' };
      const b = { dir: '/out/b' };
      at(1000);
      h.buildStart();
      at(1100);
      h.buildEnd();
      h.renderStart();
      at(1200);
      await h.generateBundle.handler(a, bundle(), true);
      at(1300);
      await h.generateBundle.handler(b, bundle(), true);
      at(1400);
      await h.writeBundle(a, bundle());
      at(1500);
      await h.writeBundle(b, bundle());
      expect(
        phases(timerOf(0))
          .map((x) => x[0])
          .sort(),
      ).toEqual(['bugsee:stamp', 'build:render', 'build:transform', 'build:write']);
      expect(
        phases(timerOf(1))
          .map((x) => x[0])
          .sort(),
      ).toEqual(['bugsee:stamp', 'build:render', 'build:transform', 'build:write']);
      expect(phases(timerOf(0))).toContainEqual(['build:write', 'emit', 1200, 1400]);
      expect(phases(timerOf(1))).toContainEqual(['build:write', 'emit', 1300, 1500]);
    });

    it(`${kind}: concurrent outputs each time their own render (keyed by the options object)`, async () => {
      const h = makePlugin({}, kind)[kind] as unknown as Hooks;
      const a = { dir: '/out/a' };
      const b = { dir: '/out/b' };
      h.buildStart();
      at(1100);
      h.renderStart(a);
      at(1150);
      h.renderStart(b);
      at(1300);
      await h.generateBundle.handler(a, bundle(), true);
      at(1400);
      await h.generateBundle.handler(b, bundle(), true);
      await h.writeBundle(a, bundle());
      await h.writeBundle(b, bundle());
      expect(phases(timerOf(0))).toContainEqual(['build:render', 'bundle', 1100, 1300]);
      expect(phases(timerOf(1))).toContainEqual(['build:render', 'bundle', 1150, 1400]);
    });

    it(`${kind}: a new build forgets the previous one's phases (watch rebuild)`, async () => {
      const h = makePlugin({}, kind)[kind] as unknown as Hooks;
      h.buildStart();
      at(1100);
      h.buildEnd();
      at(1200);
      h.buildStart();
      at(1300);
      h.buildEnd();
      await h.writeBundle({ dir: '/out' }, bundle());
      expect(phases(timerOf(0))).toEqual([['build:transform', 'transform', 1200, 1300]]);
    });

    it(`${kind}: records nothing for hooks that never saw a start`, async () => {
      const h = makePlugin({}, kind)[kind] as unknown as Hooks;
      h.buildEnd(); // no buildStart
      await h.writeBundle({ dir: '/out' }, bundle()); // no generateBundle
      expect(phases(timerOf(0))).toEqual([]);
    });

    it(`${kind}: a build that is not written (isWrite false) records no render`, async () => {
      const h = makePlugin({}, kind)[kind] as unknown as Hooks;
      h.buildStart();
      h.renderStart();
      await h.generateBundle.handler({ dir: '/out' }, bundle(), false);
      await h.writeBundle({ dir: '/out' }, bundle());
      expect(phases(timerOf(0))).toEqual([]);
    });

    it(`${kind}: a source map the stamp cannot reach still times the write`, async () => {
      const h = makePlugin({}, kind)[kind] as unknown as Hooks;
      const output = { dir: '/out' };
      const inline = { 'a.js': { type: 'chunk', fileName: 'a.js', code: 'x', map: {} } };
      at(1000);
      await h.generateBundle.handler(output, inline, true);
      at(1050);
      await h.writeBundle(output, inline);
      expect(phases(timerOf(0))).toContainEqual(['build:write', 'emit', 1000, 1050]);
    });
  }
});

describe('esbuild: onStart -> onEnd is one bundle task', () => {
  type End = (r: { errors: unknown[]; metafile?: unknown }) => Promise<void>;
  const setup = (withOnStart: boolean) => {
    const starts: Array<() => void> = [];
    const ends: End[] = [];
    const build = {
      initialOptions: { outdir: 'dist', absWorkingDir: '/p' },
      onEnd: (cb: End) => ends.push(cb),
      ...(withOnStart ? { onStart: (cb: () => void) => starts.push(cb) } : {}),
    };
    const hooks = makePlugin({}, 'esbuild').esbuild as unknown as {
      config(o: object): void;
      setup(b: unknown): void;
    };
    hooks.config(build.initialOptions);
    hooks.setup(build);
    return { starts, ends };
  };
  const ok = {
    errors: [],
    metafile: { outputs: { 'dist/a.js': {}, 'dist/a.js.map': {} } },
  };

  it('records the build between the two and hands the timer to the run', async () => {
    const { starts, ends } = setup(true);
    at(1000);
    starts[0]?.();
    at(1700);
    await ends[0]?.(ok);
    expect(phases(timerOf(0))).toEqual([['build', 'bundle', 1000, 1700]]);
  });

  it('a rebuild starts clean', async () => {
    const { starts, ends } = setup(true);
    starts[0]?.();
    at(1100);
    await ends[0]?.(ok);
    at(2000);
    starts[0]?.();
    at(2300);
    await ends[0]?.(ok);
    expect(phases(timerOf(1))).toEqual([['build', 'bundle', 2000, 2300]]);
  });

  it('with no onStart (an esbuild that lacks it) there is simply no phase', async () => {
    const { ends } = setup(false);
    await ends[0]?.(ok);
    expect(phases(timerOf(0))).toEqual([]);
  });

  it('an end with no start records nothing (and a second end does not repeat the phase)', async () => {
    const { starts, ends } = setup(true);
    starts[0]?.();
    at(1500);
    await ends[0]?.(ok);
    at(1600);
    await ends[0]?.(ok);
    expect(phases(timerOf(1))).toEqual([['build', 'bundle', 1000, 1500]]);
  });
});

describe('webpack / rspack: compile -> afterCompile -> afterEmit', () => {
  const compilerWith = (withHooks: boolean) => {
    const taps: Record<string, Array<() => void | Promise<void>>> = {};
    const add = (event: string, fn: () => void | Promise<void>): void => {
      taps[event] = [...(taps[event] ?? []), fn];
    };
    const tap = (event: string) => ({
      tap: (_n: string, fn: () => void) => add(event, fn),
      tapPromise: (_n: string, fn: () => Promise<void>) => add(event, fn),
    });
    const compiler = {
      options: { output: { path: '/out' }, mode: 'production' },
      hooks: {
        afterEmit: tap('afterEmit'),
        ...(withHooks ? { compile: tap('compile'), afterCompile: tap('afterCompile') } : {}),
      },
    };
    return { compiler, taps };
  };

  for (const kind of ['webpack', 'rspack'] as const) {
    it(`${kind}: the compile is a bundle task and the write is an emit task`, async () => {
      const { compiler, taps } = compilerWith(true);
      (makePlugin({}, kind)[kind] as (c: unknown) => void)(compiler);
      at(1000);
      await taps.compile?.[0]?.();
      at(1800);
      await taps.afterCompile?.[0]?.();
      at(1950);
      await taps.afterEmit?.[0]?.();
      expect(phases(timerOf(0))).toEqual([
        ['compile', 'bundle', 1000, 1800],
        ['emit', 'emit', 1800, 1950],
      ]);
    });

    it(`${kind}: a watch rebuild resets the phases, and an emit is closed once`, async () => {
      const { compiler, taps } = compilerWith(true);
      (makePlugin({}, kind)[kind] as (c: unknown) => void)(compiler);
      await taps.compile?.[0]?.();
      at(1100);
      await taps.afterCompile?.[0]?.();
      await taps.afterEmit?.[0]?.();
      at(1500);
      await taps.compile?.[0]?.();
      at(1600);
      await taps.afterCompile?.[0]?.();
      at(1650);
      await taps.afterEmit?.[0]?.();
      at(1700);
      await taps.afterEmit?.[0]?.(); // a second write with no compile before it: not timed again
      expect(phases(timerOf(2))).toEqual([
        ['compile', 'bundle', 1500, 1600],
        ['emit', 'emit', 1600, 1650],
      ]);
    });

    it(`${kind}: with no compile hooks there are no build phases, and the upload still runs`, async () => {
      const { compiler, taps } = compilerWith(false);
      (makePlugin({}, kind)[kind] as (c: unknown) => void)(compiler);
      await taps.afterEmit?.[0]?.();
      expect(phases(timerOf(0))).toEqual([]);
    });

    it(`${kind}: a child compiler's afterCompile (it inherits the tap) records nothing`, async () => {
      const { compiler, taps } = compilerWith(true);
      (makePlugin({}, kind)[kind] as (c: unknown) => void)(compiler);
      at(1000);
      await taps.compile?.[0]?.();
      at(1100);
      await (taps.afterCompile?.[0] as (c: unknown) => void)({ compiler: { isChild: () => true } });
      at(1800);
      await (taps.afterCompile?.[0] as (c: unknown) => void)({
        compiler: { isChild: () => false },
      });
      at(1900);
      await taps.afterEmit?.[0]?.();
      expect(phases(timerOf(0))).toEqual([
        ['compile', 'bundle', 1000, 1800],
        ['emit', 'emit', 1800, 1900],
      ]);
    });

    it(`${kind}: afterCompile without a compile start records only the emit start`, async () => {
      const { compiler, taps } = compilerWith(true);
      (makePlugin({}, kind)[kind] as (c: unknown) => void)(compiler);
      await taps.afterCompile?.[0]?.();
      at(1100);
      await taps.afterEmit?.[0]?.();
      expect(phases(timerOf(0))).toEqual([['emit', 'emit', 1000, 1100]]);
    });
  }

  for (const kind of ['webpack', 'rspack'] as const) {
    it(`${kind} times the in-build stamp as the plugin own phase`, async () => {
      const processAssets: Array<() => Promise<void>> = [];
      const taps: Record<string, Array<() => void | Promise<void>>> = { e: [] };
      const compiler = {
        options: { output: { path: '/out' }, mode: 'production' },
        hooks: {
          afterEmit: {
            tapPromise: (_n: string, fn: () => Promise<void>) => taps.e?.push(fn),
          },
          thisCompilation: {
            tap: (_n: string, fn: (c: unknown) => void) =>
              fn({
                hooks: {
                  processAssets: {
                    tapPromise: (_o: unknown, f: () => Promise<void>) => processAssets.push(f),
                  },
                },
                getAssets: () => [],
                getAsset: () => undefined,
                updateAsset: () => undefined,
              }),
          },
        },
        [kind]: {
          Compilation: { PROCESS_ASSETS_STAGE_DEV_TOOLING: 500 },
          sources: { RawSource: class {} },
        },
      };
      (makePlugin({}, kind)[kind] as (c: unknown) => void)(compiler);
      at(1000);
      stampSpy.mockImplementation(async () => {
        at(1070);
        return { stamped: [] };
      });
      await processAssets[0]?.();
      await taps.e?.[0]?.();
      expect(phases(timerOf(0))).toContainEqual(['bugsee:stamp', 'bugsee', 1000, 1070]);
    });
  }

  it('webpack closes the stamp phase when the stamp throws', async () => {
    const processAssets: Array<() => Promise<void>> = [];
    const emits: Array<() => Promise<void>> = [];
    const compiler = {
      options: { output: { path: '/out' }, mode: 'production' },
      hooks: {
        afterEmit: {
          tapPromise: (_n: string, fn: () => Promise<void>) => emits.push(fn),
        },
        thisCompilation: {
          tap: (_n: string, fn: (c: unknown) => void) =>
            fn({
              hooks: {
                processAssets: {
                  tapPromise: (_o: unknown, f: () => Promise<void>) => processAssets.push(f),
                },
              },
              getAssets: () => [],
              getAsset: () => undefined,
              updateAsset: () => undefined,
            }),
        },
      },
      webpack: {
        Compilation: { PROCESS_ASSETS_STAGE_DEV_TOOLING: 500 },
        sources: { RawSource: class {} },
      },
    };
    stampSpy.mockImplementation(async () => {
      at(1030);
      throw new Error('stamp failed');
    });
    (makePlugin({ failOnError: true }, 'webpack').webpack as (c: unknown) => void)(compiler);
    at(1000);
    await expect(processAssets[0]?.()).rejects.toThrow('stamp failed');
    await emits[0]?.();
    expect(phases(timerOf(0))).toContainEqual(['bugsee:stamp', 'bugsee', 1000, 1030]);
  });
});
