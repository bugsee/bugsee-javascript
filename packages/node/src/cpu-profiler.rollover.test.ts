import { describe, expect, it } from 'vitest';
import { type CpuProfile, createCpuProfiler, type ProfilerSession } from './cpu-profiler';

// #737: a rollover must not pay V8's re-registration of every compiled function (`Profiler.start` ~20-60 ms). The profiler keeps
// the sampler running by ALTERNATING which API owns the live profile: `Profiler.start`/`Profiler.stop` and
// `console.profile`/`console.profileEnd` (the latter delivers its profile as the `Profiler.consoleProfileFinished` event). A
// profile is therefore always running, and a rollover only starts the next one while the previous one is still live.

type Listener = (message: { params: { id: string; title: string; profile: CpuProfile } }) => void;

const profileOf = (tag: string): CpuProfile => ({
  nodes: [{ id: 1, tag }],
  startTime: 1,
  endTime: 2,
  samples: [1],
  timeDeltas: [0],
});

/** An inspector Session that also emits events, plus a `console` whose profile/profileEnd drive them (as Node's does). */
function rig(
  opts: {
    events?: boolean; // session.on / removeListener exist (Bun-like when false)
    deliverConsole?: boolean; // profileEnd emits the finished event (false: a wrapped / Bun console)
    consoleProfile?: boolean; // console.profile exists
    throwOnProfile?: boolean;
    failOn?: string;
  } = {},
) {
  const { events = true, deliverConsole = true, consoleProfile = true } = opts;
  const log: string[] = [];
  const listeners = new Set<Listener>();
  const running = new Set<string>(); // console profiles currently live
  let stops = 0;
  let removed = 0;
  const session: ProfilerSession = {
    connect: () => void log.push('connect'),
    disconnect: () => void log.push('disconnect'),
    post(method: string, p?: object | ((e: Error | null, r?: unknown) => void), cb?) {
      const callback = (typeof p === 'function' ? p : cb) as (e: Error | null, r?: unknown) => void;
      log.push(method);
      if (method === 'Profiler.stop') stops += 1;
      callback(
        opts.failOn === method ? new Error('boom') : null,
        method === 'Profiler.stop' ? { profile: profileOf(`protocol-${stops}`) } : undefined,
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
            if (opts.throwOnProfile) throw new Error('wrapped');
            running.add(title);
          },
        }
      : {}),
    profileEnd: (title: string) => {
      log.push(`console.profileEnd:${title}`);
      if (!running.delete(title) || !deliverConsole) return;
      ends += 1;
      for (const l of [...listeners]) {
        l({ params: { id: title, title, profile: profileOf(`console-${ends}`) } });
      }
    },
  };
  return {
    session,
    console,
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

  it('a console without profileEnd, or whose profileEnd throws, is not alternated', async () => {
    for (const break_ of [
      (c: Record<string, unknown>) => {
        c.profileEnd = undefined;
      },
      (c: Record<string, unknown>) => {
        c.profileEnd = () => {
          throw new Error('wrapped');
        };
      },
    ]) {
      const r = rig();
      break_(r.console as Record<string, unknown>);
      const p = make(r);
      await p.start();
      expect(p.running).toBe(true);
      r.log.length = 0;
      expect(tag(await p.collect())).toBe('protocol-1');
      expect(r.log).toEqual(['Profiler.stop', 'Profiler.start']);
    }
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

  it('a console wrapped AFTER start (profileEnd delivers nothing): that chunk is reported lost, and every later rollover is stop + start', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    await p.collect(); // console profile live
    const real = r.console.profileEnd;
    r.console.profileEnd = (title: string) => void r.log.push(`wrapped:${title}`);
    r.log.length = 0;
    expect(await p.collect()).toBeUndefined(); // the chunk is lost, once
    expect(p.running).toBe(true); // and the profiler keeps running (the protocol profile started first)
    expect(r.log).toEqual(['Profiler.start', expect.stringMatching(/^wrapped:/)]);
    r.console.profileEnd = real;
    r.log.length = 0;
    expect(tag(await p.collect())).toBe('protocol-2');
    expect(r.log).toEqual(['Profiler.stop', 'Profiler.start']);
  });

  it("another consumer's console profile finishing is never taken for ours", async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    await p.collect(); // ours is live
    r.console.profileEnd = () => {
      for (const l of [...r.listeners]) {
        l({ params: { id: 'x', title: 'someone-elses', profile: profileOf('foreign') } });
      }
    };
    r.log.length = 0;
    expect(await p.collect()).toBeUndefined(); // ours never finished: the chunk is lost, not replaced by a foreign profile
    expect(p.running).toBe(true);
  });

  it('console.profile throwing at rollover 1 degrades to a plain restart for that round (the chunk is kept), and stays degraded', async () => {
    const r = rig();
    const p = make(r);
    await p.start();
    const real = r.console.profile;
    r.console.profile = () => {
      throw new Error('wrapped later');
    };
    r.log.length = 0;
    expect(tag(await p.collect())).toBe('protocol-1');
    expect(r.log).toEqual(['Profiler.stop', 'Profiler.start']);
    r.console.profile = real; // the console works again: the profiler does not go back (decided once, no console profile left dangling)
    r.log.length = 0;
    await p.collect();
    expect(r.log).toEqual(['Profiler.stop', 'Profiler.start']);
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
    r.console.profileEnd = () => undefined;
    expect(await p.stop()).toBeUndefined();
    expect(p.running).toBe(false);
  });

  // A REAL inspector, in a CHILD process (never in this one: see cpu-profiler.test.ts). Proves the premise the fakes encode: on Node a
  // console profile ends with a delivered `Profiler.consoleProfileFinished`, every rolled-over chunk is a full timestamped profile,
  // and the rollover no longer pays the `Profiler.start` re-registration.
  it('rolls over a REAL inspector session: every chunk is a full profile, in order, and the rollover is cheap', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { fileURLToPath, pathToFileURL } = await import('node:url');
    const source = pathToFileURL(fileURLToPath(new URL('./cpu-profiler.ts', import.meta.url))).href;
    const script = `
      import { createCpuProfiler } from ${JSON.stringify(source)};
      const fns = [];
      for (let i = 0; i < 20000; i++) fns.push(new Function('a', 'return a*' + i + '+' + i));
      let x = 0;
      for (const f of fns) x += f(1);
      const profiler = createCpuProfiler({ samplingIntervalMicros: 1000 });
      await profiler.start();
      const busy = (ms) => { const e = performance.now() + ms; while (performance.now() < e) for (const f of fns.slice(0, 50)) x += f(2); };
      const chunks = []; const took = [];
      busy(40);
      for (let i = 0; i < 4; i++) {
        const t = performance.now();
        chunks.push(await profiler.collect());
        took.push(performance.now() - t);
        busy(40);
      }
      chunks.push(await profiler.stop());
      console.log(JSON.stringify({
        ok: chunks.every((c) => Array.isArray(c?.samples) && c.samples.length > 0 && c.timeDeltas.length === c.samples.length),
        ordered: chunks.every((c, i) => i === 0 || c.startTime >= chunks[i - 1].startTime),
        worst: Math.max(...took),
        running: profiler.running,
        x: x > 0,
      }));
    `;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', '--input-type=module', '--eval', script],
      { timeout: 25_000 },
    );
    const result = JSON.parse(stdout.trim().split('\n').pop() as string);
    expect(result.ok).toBe(true);
    expect(result.ordered).toBe(true);
    expect(result.running).toBe(false);
    expect(result.worst).toBeLessThan(15); // was 25-60 ms with stop + start on a loaded function table; a loose bound for shared CI hosts
  });
});
