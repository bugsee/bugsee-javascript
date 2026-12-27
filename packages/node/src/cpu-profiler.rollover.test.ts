import { describe, expect, it, vi } from 'vitest';
import { type CpuProfile, createCpuProfiler, type ProfilerSession } from './cpu-profiler';
import { runTsChild, sourceUrl } from './ts-child.test-helper';

// #737: a rollover must not pay V8's re-registration of every compiled function (`Profiler.start` ~20-60 ms). The profiler keeps
// the sampler running by ALTERNATING which API owns the live profile: `Profiler.start`/`Profiler.stop` and
// `console.profile`/`console.profileEnd` (the latter delivers its profile as the `Profiler.consoleProfileFinished` event). A
// profile is therefore always running, and a rollover only starts the next one while the previous one is still live.

type Listener = (message: { params: { id: string; title: string; profile: CpuProfile } }) => void;

const profileOf = (tag: string, times: number[] = [2], startTime = 1): CpuProfile => ({
  nodes: [{ id: 1, tag }],
  startTime,
  endTime: (times.at(-1) ?? startTime) + 1,
  samples: times.map(() => 1),
  timeDeltas: times.map((t, i) => t - (i === 0 ? startTime : (times[i - 1] as number))),
});

/** An inspector Session that also emits events, plus a `console` whose profile/profileEnd drive them (as Node's does). */
const deliverConsoleInit = (o: { deliverConsole?: boolean }): boolean => o.deliverConsole ?? true;

function rig(
  opts: {
    events?: boolean; // session.on / removeListener exist (Bun-like when false)
    deliverConsole?: boolean; // profileEnd emits the finished event (false: a wrapped / Bun console)
    consoleProfile?: boolean; // console.profile exists
    throwOnProfile?: boolean;
    failOn?: string;
    /** Profiles handed out in order (protocol stop and console end alike); default: a one-sample profile tagged by origin. */
    profiles?: CpuProfile[];
  } = {},
) {
  const state = {
    deliver: deliverConsoleInit(opts),
    throwProfile: opts.throwOnProfile === true,
    foreign: false,
    throwEnd: false,
  };
  const queue = [...(opts.profiles ?? [])];
  const { events = true, consoleProfile = true } = opts;
  const log: string[] = [];
  const listeners = new Set<Listener>();
  const running = new Set<string>(); // console profiles currently live
  let stops = 0;
  let justBegan: string | undefined;
  let removed = 0;
  const session: ProfilerSession = {
    connect: () => void log.push('connect'),
    disconnect: () => void log.push('disconnect'),
    post(method: string, p?: object | ((e: Error | null, r?: unknown) => void), cb?) {
      const callback = (typeof p === 'function' ? p : cb) as (e: Error | null, r?: unknown) => void;
      log.push(method);
      justBegan = undefined;
      if (method === 'Profiler.stop') stops += 1;
      callback(
        opts.failOn === method ? new Error('boom') : null,
        method === 'Profiler.stop'
          ? { profile: queue.shift() ?? profileOf(`protocol-${stops}`) }
          : undefined,
      );
    },
    ...(events
      ? {
          on: (event: string, listener: Listener) => {
            if (event === 'Profiler.consoleProfileFinished') listeners.add(listener);
          },
          removeListener: (event: string, listener: Listener) => {
            if (event === 'Profiler.consoleProfileFinished') {
              listeners.delete(listener);
              removed += 1;
            }
          },
        }
      : {}),
  };
  let ends = 0;
  const console = {
    ...(consoleProfile
      ? {
          profile: (title: string) => {
            log.push(`console.profile:${title}`);
            if (state.throwProfile) throw new Error('wrapped');
            running.add(title);
            justBegan = title;
          },
        }
      : {}),
    profileEnd: (title: string) => {
      log.push(`console.profileEnd:${title}`);
      if (state.throwEnd) {
        running.delete(title); // a wrapper that forwards the call, then throws
        throw new Error('wrapped');
      }
      if (!running.delete(title) || !state.deliver) return;
      ends += 1;
      const probing = justBegan === title; // the probe ends its profile with nothing in between
      const shown = state.foreign ? 'someone-elses' : title;
      for (const l of [...listeners]) {
        l({
          params: {
            id: shown,
            title: shown,
            profile: (probing ? undefined : queue.shift()) ?? profileOf(`console-${ends}`),
          },
        });
      }
    },
  };
  return {
    session,
    console,
    state,
    log,
    running,
    listeners,
    removed: () => removed,
    titles: () => log.filter((l) => l.startsWith('console.profile:')).map((l) => l.slice(16)),
  };
}

const make = (r: ReturnType<typeof rig>) =>
  createCpuProfiler({ createSession: () => r.session, console: r.console });
const tag = (p: CpuProfile | undefined) => (p?.nodes[0] as { tag?: string } | undefined)?.tag;

describe('createCpuProfiler: alternating rollover (#737)', () => {
  it('start() probes the console path once, after Profiler.start, and leaves no profile of its own running', async () => {
    const r = rig();
    await make(r).start();
    expect(r.log).toEqual([
      'connect',
      'Profiler.enable',
      'Profiler.setSamplingInterval',
      'Profiler.start',
      expect.stringMatching(/^console\.profile:/),
      expect.stringMatching(/^console\.profileEnd:/),
    ]);
    expect(r.titles()).toHaveLength(1);
    expect(r.running.size).toBe(0);
  });

  it('rollover 1: the next profile is started BEFORE the live one is stopped, and no Profiler.start is posted', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    r.log.length = 0;
    const first = await p.collect();
    expect(tag(first)).toBe('protocol-1');
    expect(r.log).toEqual([expect.stringMatching(/^console\.profile:/), 'Profiler.stop']);
    expect(r.running.size).toBe(1); // a profile is always live
  });

  it('rollover 2: Profiler.start comes BEFORE the console profile ends, whose profile is the one returned; no Profiler.stop', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    await p.collect();
    r.log.length = 0;
    const second = await p.collect();
    expect(tag(second)).toBe('console-2');
    expect(r.log).toEqual(['Profiler.start', expect.stringMatching(/^console\.profileEnd:/)]);
    expect(r.running.size).toBe(0);
  });

  it('keeps alternating, never posts a restart gap, and every profile title is unique', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    const tags: Array<string | undefined> = [];
    for (let i = 0; i < 5; i += 1) tags.push(tag(await p.collect()));
    expect(tags).toEqual(['protocol-1', 'console-2', 'protocol-2', 'console-3', 'protocol-3']);
    expect(new Set(r.titles()).size).toBe(r.titles().length);
    // an alternating chunk never sits between a stop and a start: after start(), only `Profiler.start` and `Profiler.stop` strictly alternate with their console twin
    const protocol = r.log.filter((l) => l === 'Profiler.start' || l === 'Profiler.stop');
    expect(protocol).toEqual([
      'Profiler.start',
      'Profiler.stop',
      'Profiler.start',
      'Profiler.stop',
      'Profiler.start',
      'Profiler.stop',
    ]);
  });

  it('stop() while a console profile is live ends it (its profile is the last segment), posts no Profiler.stop, and disconnects', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    await p.collect(); // the console profile is live now
    r.log.length = 0;
    const last = await p.stop();
    expect(tag(last)).toBe('console-2');
    expect(r.log).toEqual([expect.stringMatching(/^console\.profileEnd:/), 'disconnect']);
    expect(p.running).toBe(false);
  });

  it('stop() while the protocol profile is live stops that one', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    r.log.length = 0;
    expect(tag(await p.stop())).toBe('protocol-1');
    expect(r.log).toEqual(['Profiler.stop', 'disconnect']);
  });

  it('teardown removes the event listener', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    expect(r.listeners.size).toBe(1);
    await p.stop();
    expect(r.listeners.size).toBe(0);
    expect(r.removed()).toBe(1);
  });

  it('a session without events falls back to stop + start on every rollover', async () => {
    const r = rig({ events: false });
    const p = make(r);
    await p.start();
    r.log.length = 0;
    expect(tag(await p.collect())).toBe('protocol-1');
    expect(r.log).toEqual(['Profiler.stop', 'Profiler.start']);
    expect(r.titles()).toEqual([]);
  });

  it('a console without profile() falls back to stop + start', async () => {
    const r = rig({ consoleProfile: false });
    const p = make(r);
    await p.start();
    r.log.length = 0;
    await p.collect();
    expect(r.log).toEqual(['Profiler.stop', 'Profiler.start']);
  });

  it('a console whose profileEnd delivers no event (Bun) is detected by the probe: stop + start', async () => {
    const r = rig({ deliverConsole: false });
    const p = make(r);
    await p.start();
    r.log.length = 0;
    await p.collect();
    expect(r.log).toEqual(['Profiler.stop', 'Profiler.start']);
    expect(r.listeners.size).toBe(1); // still listening: harmless, removed at stop
  });

  it('a console without profileEnd is not alternated: stop + start', async () => {
    const r = rig();
    (r.console as Record<string, unknown>).profileEnd = undefined;
    const p = make(r);
    await p.start();
    expect(p.running).toBe(true);
    r.log.length = 0;
    expect(tag(await p.collect())).toBe('protocol-1');
    expect(r.log).toEqual(['Profiler.stop', 'Profiler.start']);
  });

  it('a profileEnd that throws in the probe leaves a profile nothing can end: profiling is switched off and the session dropped', async () => {
    const r = rig();
    r.state.throwEnd = true;
    const p = make(r);
    await p.start();
    expect(p.running).toBe(false);
    expect(r.log.at(-1)).toBe('disconnect');
  });

  it('a profileEnd that starts throwing at a rollover tears the session down rather than leave our console profile running', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    await p.collect(); // console profile live
    r.state.throwEnd = true;
    expect(await p.collect()).toBeUndefined();
    expect(p.running).toBe(false);
    expect(r.log.at(-1)).toBe('disconnect');
  });

  it('stop() whose profileEnd throws still disconnects and returns undefined', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    await p.collect(); // console profile live
    r.state.throwEnd = true;
    expect(await p.stop()).toBeUndefined();
    expect(p.running).toBe(false);
  });

  it('a host that wraps/replaces console.profile and profileEnd ON THE SAME OBJECT cannot strand our profile either', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    await p.collect(); // ours is live
    (r.console as Record<string, unknown>).profile = undefined;
    (r.console as Record<string, unknown>).profileEnd = () => {
      throw new Error('a logger wrapper that does not forward');
    };
    expect(tag(await p.collect())).toBe('console-2'); // ended through the functions captured at the probe
    expect(r.running.size).toBe(0);
    (r.console as Record<string, unknown>).profile = undefined;
    r.log.length = 0;
    await p.collect(); // and the next profile starts through the captured one too
    expect(r.log).toEqual([expect.stringMatching(/^console\.profile:/), 'Profiler.stop']);
  });

  it('a console.profile that throws during the probe falls back to stop + start', async () => {
    const r = rig({ throwOnProfile: true });
    const p = make(r);
    await p.start();
    expect(p.running).toBe(true);
    r.log.length = 0;
    await p.collect();
    expect(r.log).toEqual(['Profiler.stop', 'Profiler.start']);
  });

  it('a console that stops delivering AFTER start: that chunk is reported lost, and every later rollover is stop + start', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    await p.collect(); // console profile live
    r.state.deliver = false;
    r.log.length = 0;
    expect(await p.collect()).toBeUndefined(); // the chunk is lost, once
    expect(p.running).toBe(true); // and the profiler keeps running (the protocol profile started first)
    expect(r.log).toEqual(['Profiler.start', expect.stringMatching(/^console\.profileEnd:/)]);
    r.state.deliver = true;
    r.log.length = 0;
    expect(tag(await p.collect())).toBe('protocol-2');
    expect(r.log).toEqual(['Profiler.stop', 'Profiler.start']);
  });

  it('a host that REPLACES the console after start cannot strand our console profile: it is ended through the captured pair', async () => {
    const r = rig();
    const opts = { createSession: () => r.session, console: r.console };
    const p = createCpuProfiler(opts);
    await p.start();
    await p.collect(); // ours is live
    const stranded = r.running.size;
    opts.console = { profile: undefined, profileEnd: undefined } as never; // e.g. `globalThis.console = new Console(...)`: no profile API
    r.log.length = 0;
    expect(tag(await p.collect())).toBe('console-2'); // still delivered: nothing leaked
    expect(stranded).toBe(1);
    expect(r.running.size).toBe(0);
  });

  it("another consumer's console profile finishing is never taken for ours", async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    await p.collect(); // ours is live
    r.state.foreign = true;
    r.log.length = 0;
    expect(await p.collect()).toBeUndefined(); // ours never finished: the chunk is lost, not replaced by a foreign profile
    expect(p.running).toBe(true);
  });

  it('console.profile throwing at rollover 1 degrades to a plain restart for that round (the chunk is kept), and stays degraded', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    r.state.throwProfile = true;
    r.log.length = 0;
    expect(tag(await p.collect())).toBe('protocol-1');
    expect(r.log).toEqual([
      expect.stringMatching(/^console\.profile:/),
      'Profiler.stop',
      'Profiler.start',
    ]);
    r.state.throwProfile = false; // the console works again: the profiler does not go back (decided once, no console profile left dangling)
    r.log.length = 0;
    await p.collect();
    expect(r.log).toEqual(['Profiler.stop', 'Profiler.start']); // no console.profile at all
  });

  it('a session whose `on` throws only means stop + start (profiling stays on)', async () => {
    const r = rig();
    r.session.on = () => {
      throw new Error('no events');
    };
    const p = make(r);
    await p.start();
    expect(p.running).toBe(true);
    r.log.length = 0;
    await p.collect();
    expect(r.log).toEqual(['Profiler.stop', 'Profiler.start']);
  });

  it('stop() during a console-to-protocol rollover makes no stray profileEnd (the title was captured, the session is gone)', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    await p.collect(); // console profile live
    let release: (() => void) | undefined;
    const post = r.session.post.bind(r.session);
    r.session.post = ((method: string, ...rest: unknown[]) => {
      if (method === 'Profiler.start') {
        release = () => (post as (...a: unknown[]) => void)(method, ...rest);
        return; // held: the rollover is suspended here
      }
      (post as (...a: unknown[]) => void)(method, ...rest);
    }) as ProfilerSession['post'];
    const rolling = p.collect();
    r.log.length = 0;
    await p.stop(); // ends the live console profile and disconnects
    release?.();
    expect(await rolling).toBeUndefined();
    expect(r.log.filter((l) => l.startsWith('console.profileEnd:'))).toHaveLength(1); // stop()'s, not a second untitled one
  });

  it('start() again after stop() begins on the protocol profile (nothing of the old live state survives)', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    await p.collect(); // console profile live
    await p.stop();
    await p.start();
    r.log.length = 0;
    expect(tag(await p.collect())).toBe('protocol-2');
    expect(r.log).toEqual([expect.stringMatching(/^console\.profile:/), 'Profiler.stop']);
  });

  it('two profilers in one thread never share a console profile title', async () => {
    const a = rig();
    const b = rig();
    await make(a).start();
    await make(b).start();
    expect(a.titles()[0]).not.toBe(b.titles()[0]);
  });

  it('the next chunk never repeats a sample the previous one returned: the overlap is trimmed and the times stay absolute', async () => {
    // chunk 1 ends at t=30; chunk 2 started earlier (the next profile starts BEFORE the live one ends), so it repeats 26 and 30
    const r = rig({
      profiles: [profileOf('c1', [10, 20, 30], 5), profileOf('c2', [26, 30, 40, 50], 25)],
    });
    const p = make(r);
    await p.start();
    const first = await p.collect();
    const second = await p.collect();
    expect(first?.timeDeltas).toEqual([5, 10, 10]);
    expect(second?.samples).toHaveLength(2); // 40 and 50 only
    expect(second?.startTime).toBe(25); // unchanged
    expect(second?.timeDeltas).toEqual([15, 10]); // 40 - 25, then 50 - 40: absolute times 40, 50 preserved
  });

  it("the overlap cut is the previous chunk's LATEST sample time, not its last (V8's deltas can step back)", async () => {
    const r = rig({ profiles: [profileOf('c1', [10, 30, 25], 5), profileOf('c2', [28, 40], 20)] });
    const p = make(r);
    await p.start();
    await p.collect();
    expect((await p.collect())?.timeDeltas).toEqual([20]); // 28 is at or before 30: cut; only 40 stays (40 - 20)
  });

  it('the cut keeps advancing: a third chunk is trimmed against the second, not only the first', async () => {
    const r = rig({
      profiles: [
        profileOf('c1', [10, 20], 5),
        profileOf('c2', [30, 40], 25),
        profileOf('c3', [38, 50], 35),
      ],
    });
    const p = make(r);
    await p.start();
    await p.collect();
    await p.collect();
    expect((await p.collect())?.timeDeltas).toEqual([15]); // 38 is at or before 40: cut; 50 - 35
  });

  it('a console replaced BEFORE the first rollover still starts our next profile through the captured pair', async () => {
    const r = rig();
    const opts = { createSession: () => r.session, console: r.console };
    const p = createCpuProfiler(opts);
    await p.start();
    opts.console = { profile: undefined, profileEnd: undefined } as never;
    r.log.length = 0;
    await p.collect();
    expect(r.log).toEqual([expect.stringMatching(/^console\.profile:/), 'Profiler.stop']);
  });

  it('a sample that steps back past the cut AFTER the first kept one is dropped with its own time: samples and timeDeltas stay aligned', async () => {
    const r = rig({
      profiles: [profileOf('c1', [10, 30], 5), profileOf('c2', [26, 30, 31, 29, 40], 25)],
    });
    const p = make(r);
    await p.start();
    await p.collect();
    const second = await p.collect();
    expect(second?.samples).toHaveLength(2); // 31 and 40 (26, 30 and the stepped-back 29 are at or before 30)
    expect(second?.timeDeltas).toEqual([6, 9]); // 31 - 25, 40 - 31
  });

  it('a chunk that is entirely overlap yields no samples, and a chunk without overlap is returned as the very same profile', async () => {
    const clear = profileOf('c3', [30], 25); // clear of it
    const r = rig({ profiles: [profileOf('c1', [10, 20], 5), profileOf('c2', [8, 20], 4), clear] });
    const p = make(r);
    await p.start();
    await p.collect();
    expect((await p.collect())?.samples).toEqual([]); // all at or before 20
    expect(await p.collect()).toBe(clear);
  });

  it('a restarted profiler starts with no cut: its first chunk is not trimmed by the previous run', async () => {
    const r = rig({
      profiles: [
        profileOf('old', [100, 200], 50),
        profileOf('stopped', [300], 250),
        profileOf('new', [10, 20], 5),
      ],
    });
    const p = make(r);
    await p.start();
    await p.collect();
    await p.stop(); // ends the live console profile (the 'stopped' one)
    await p.start();
    expect((await p.collect())?.samples).toHaveLength(2); // 10 and 20 are before the old run's 200, and kept
  });

  it('with no `console` option it drives the live process console', async () => {
    const r = rig();
    const real = globalThis.console;
    vi.stubGlobal('console', {
      ...real,
      profile: r.console.profile,
      profileEnd: r.console.profileEnd,
    });
    try {
      const p = createCpuProfiler({ createSession: () => r.session });
      await p.start();
      expect(tag(await p.collect())).toBe('protocol-1');
      expect(r.running.size).toBe(1); // the live process console started our profile
      await p.stop();
      expect(r.running.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a profile whose timeDeltas do not line up with its samples passes through untouched', async () => {
    const odd: CpuProfile = {
      nodes: [],
      startTime: 1,
      endTime: 2,
      samples: [1, 1],
      timeDeltas: [5],
    };
    const r = rig({ profiles: [profileOf('c1', [10]), odd] });
    const p = make(r);
    await p.start();
    await p.collect();
    expect(await p.collect()).toBe(odd);
  });

  it('a profile without usable samples/timeDeltas passes through untouched', async () => {
    const odd: CpuProfile = { nodes: [], startTime: 1, endTime: 2, samples: [1] }; // samples but no timeDeltas
    const r = rig({ profiles: [profileOf('c1', [10]), odd] });
    const p = make(r);
    await p.start();
    await p.collect();
    expect(await p.collect()).toBe(odd);
  });

  it('a profile with timeDeltas but no samples passes through untouched', async () => {
    const odd: CpuProfile = { nodes: [], startTime: 1, endTime: 2, timeDeltas: [5] }; // timeDeltas but no samples
    const r = rig({ profiles: [profileOf('c1', [10]), odd] });
    const p = make(r);
    await p.start();
    await p.collect();
    expect(await p.collect()).toBe(odd);
  });

  it('a Profiler.start failure at rollover 2 tears the session down', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    await p.collect();
    // fail the next Profiler.start
    const post = r.session.post.bind(r.session);
    r.session.post = ((method: string, ...rest: unknown[]) => {
      if (method === 'Profiler.start') {
        const cb = rest.at(-1) as (e: Error | null) => void;
        cb(new Error('boom'));
        return;
      }
      (post as (...a: unknown[]) => void)(method, ...rest);
    }) as ProfilerSession['post'];
    expect(await p.collect()).toBeUndefined();
    expect(p.running).toBe(false);
  });

  it('a stop() whose console profile delivers nothing returns undefined and still disconnects', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    await p.collect();
    r.state.deliver = false;
    expect(await p.stop()).toBeUndefined();
    expect(p.running).toBe(false);
  });

  // A REAL inspector, in a CHILD process (never in this one: see cpu-profiler.test.ts). Proves the premise the fakes encode: on Node a
  // console profile ends with a delivered `Profiler.consoleProfileFinished`, every rolled-over chunk is a full timestamped profile,
  // and the rollover no longer pays the `Profiler.start` re-registration.
  it('rolls over a REAL inspector session: every chunk is a full profile, no sample repeats across chunks, and the sampler is restarted only where it is cheap', async () => {
    const source = sourceUrl('./cpu-profiler.ts');
    const script = `
      import inspectorModule from 'node:inspector';
      import { createCpuProfiler } from ${JSON.stringify(source)};
      const fns = [];
      for (let i = 0; i < 20000; i++) fns.push(new Function('a', 'return a*' + i + '+' + i));
      let x = 0;
      for (const f of fns) x += f(1);
      const posts = [];
      const profiler = createCpuProfiler({
        samplingIntervalMicros: 1000,
        createSession: () => {
          const s = new (inspectorModule.Session)();
          const post = s.post.bind(s);
          s.post = (method, ...rest) => { posts.push(method); return post(method, ...rest); };
          return s;
        },
      });
      await profiler.start();
      const busy = (ms) => { const e = performance.now() + ms; while (performance.now() < e) for (const f of fns.slice(0, 50)) x += f(2); };
      const chunks = [];
      busy(40);
      for (let i = 0; i < 12; i++) {
        chunks.push(await profiler.collect());
        busy(40);
      }
      chunks.push(await profiler.stop());
      const times = chunks.map((c) => { let t = c.startTime; return c.timeDeltas.map((d) => (t += d)); });
      // V8's own deltas inside one chunk are not always monotonic (zero / small negative ones occur): the guarantee is ACROSS chunks
      const across = times.every((ts, i) => i === 0 || Math.min(...ts) > Math.max(...times[i - 1]));
      console.log(JSON.stringify({
        ok: chunks.every((c) => Array.isArray(c?.samples) && c.samples.length > 0 && c.timeDeltas.length === c.samples.length),
        across,
        starts: posts.filter((m) => m === 'Profiler.start').length,
        stops: posts.filter((m) => m === 'Profiler.stop').length,
        running: profiler.running,
        x: x > 0,
      }));
    `;
    const result = await runTsChild<{
      ok: boolean;
      across: boolean;
      starts: number;
      stops: number;
      running: boolean;
    }>(script);
    expect(result.ok).toBe(true);
    expect(result.across).toBe(true); // no sample repeated across chunks, even though consecutive profiles overlap in V8
    expect(result.running).toBe(false);
    // The point of #737, structurally (no timing on a shared host): 12 rollovers take 7 Profiler.stop (the protocol profile's: rollover 1, 3, ... and the end)
    // and 7 Profiler.start (the initial one + the 6 console-to-protocol rollovers), where each of those 6 starts a profile WHILE the
    // console one is still live (cheap). The restart fallback would post 13 of each, every one of them a re-registration pause.
    expect(result.starts).toBe(7);
    expect(result.stops).toBe(7);
  });
});
