import inspector from 'node:inspector';

// The CPU profiler controller (node diagnostics). Wraps an in-process node:inspector `Session` driving the
// V8 sampling profiler (Profiler.enable/setSamplingInterval/start/stop). It is ASYNC on purpose: Node
// delivers inspector `post` callbacks synchronously, but Bun delivers them on a later tick — a synchronous
// stop() would silently drop the profile on Bun. Everything is capability-guarded: on a runtime without a
// usable node:inspector (or any inspector error) it degrades to a no-op rather than throwing. The session
// is injectable so the control flow is testable without a real inspector. The connected session IS the
// single source of "running" truth.
//
// Coverage note: v8 branch coverage under-reports the guard `else` arms here (a known v8 limitation for
// branches in async functions that cross an `await`). The arms ARE exercised — the no-session/idempotent
// tests assert outcomes that require them — and the per-entity mutator loop confirms every guard is caught.
// The package gate (global ≥90% branch) passes; do not contort the control flow to satisfy the artifact.

/** A V8 CPU profile (the `.cpuprofile` object Profiler.stop returns). The controller merges the retained chunks by sample time into `profile.json`, so a profiler must return timestamped samples (see `collect()`). */
export interface CpuProfile {
  nodes: unknown[];
  startTime: number;
  endTime: number;
  samples?: number[];
  timeDeltas?: number[];
}

/** The minimal inspector Session surface the profiler needs — injectable for tests + the capability guard. */
export interface ProfilerSession {
  connect(): void;
  disconnect(): void;
  post(method: string, callback?: (err: Error | null, result?: unknown) => void): void;
  post(
    method: string,
    params: object,
    callback?: (err: Error | null, result?: unknown) => void,
  ): void;
  /** Inspector events (optional: without them the profiler restarts the sampler on every rollover). */
  on?(event: string, listener: (message: { params?: unknown }) => void): unknown;
  removeListener?(event: string, listener: (message: { params?: unknown }) => void): unknown;
}

/** The `console` surface the alternating rollover drives (Node's own is live on a connected inspector session). */
export interface ProfilerConsole {
  profile?: (title: string) => void;
  profileEnd?: (title: string) => void;
}

export interface CpuProfiler {
  /** Connect the inspector session and begin sampling. Idempotent; a no-op when the inspector is absent. */
  start(): Promise<void>;
  /**
   * Stop the current segment, return its V8 profile, and RESTART sampling (the rolling-window primitive) —
   * the session stays connected. Returns undefined when not running or on failure.
   * CONTRACT: the profile carries `samples` and `timeDeltas` arrays, a `timeDeltas` entry for every sample; samples
   * without one are left out of `profile.json`, and the first profile that breaks this is reported through `onError`.
   */
  collect(): Promise<CpuProfile | undefined>;
  /** Final teardown: stop sampling, return the last segment, and disconnect the session. */
  stop(): Promise<CpuProfile | undefined>;
  readonly running: boolean;
}

export interface CpuProfilerOptions {
  /** Inspector Session factory. Default: node:inspector. Returns undefined / throws → the profiler no-ops. */
  createSession?: () => ProfilerSession | undefined;
  /** Sampling interval in MICROseconds. Default 1000 (1ms). Lower = higher resolution + more overhead. */
  samplingIntervalMicros?: number;
  /** The `console` whose `profile`/`profileEnd` carry the alternating rollover. Default: the live `globalThis.console`, read at each use. */
  console?: ProfilerConsole;
}

const DEFAULT_INTERVAL_MICROS = 1000;

/**
 * Construct an inspector Session, or undefined when the runtime lacks `node:inspector` (the capability
 * guard). Exported for testing the absent-inspector arm without mocking the builtin. Defaults to the live
 * `node:inspector` module.
 */
export function newInspectorSession(
  mod: { Session?: new () => ProfilerSession } = inspector as unknown as {
    Session?: new () => ProfilerSession;
  },
): ProfilerSession | undefined {
  return mod.Session ? new mod.Session() : undefined;
}

const post = (session: ProfilerSession, method: string, params?: object): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const cb = (err: Error | null, result?: unknown): void => {
      if (err) {
        reject(err);
      } else {
        resolve(result);
      }
    };
    if (params === undefined) {
      session.post(method, cb);
    } else {
      session.post(method, params, cb);
    }
  });

const profileOf = (result: unknown): CpuProfile | undefined =>
  (result as { profile?: CpuProfile }).profile;

const FINISHED = 'Profiler.consoleProfileFinished';

// Profile titles are unique per THREAD, not per profiler: `console.profileEnd(title)` acts on the isolate's profiles, so two
// profilers in one thread must never mint the same title.
let titleCounter = 0;

/** The latest sample time (µs) of a chunk. V8's own deltas are not always monotonic within a chunk (zero and small negative ones occur), so this is the maximum, not the last. */
const latestSampleTime = (profile: CpuProfile): number | undefined => {
  let t = profile.startTime;
  let latest: number | undefined;
  for (const delta of profile.timeDeltas ?? []) {
    t += delta;
    if (latest === undefined || t > latest) latest = t;
  }
  return latest;
};

/**
 * Drop the samples at or before `after` (µs, the previous chunk's latest sample time). Alternating rollovers start the next
 * profile BEFORE ending the live one, and V8 records every sample into every running profile, so the new chunk's first samples
 * duplicate the old chunk's last ones. Samples and times are filtered TOGETHER (V8's deltas can step back inside a chunk, so a
 * later sample can also fall at or before the cut); the kept samples keep their absolute times (the first delta is rebased on
 * `startTime`).
 */
function withoutOverlap(profile: CpuProfile, after: number): CpuProfile {
  const { samples, timeDeltas } = profile;
  // Shape check by length, not `ArrayIsArray`: this module imports nothing from the workspace (the real-inspector tests run it in a bare child process that cannot resolve it). Follow-up: #876.
  if (samples === undefined || timeDeltas === undefined || timeDeltas.length !== samples.length)
    return profile;
  let t = profile.startTime;
  const keptSamples: number[] = [];
  const keptTimes: number[] = [];
  for (let i = 0; i < samples.length; i += 1) {
    t += timeDeltas[i] as number;
    if (t > after) {
      keptSamples.push(samples[i] as number);
      keptTimes.push(t);
    }
  }
  if (keptSamples.length === samples.length) return profile;
  return {
    ...profile,
    samples: keptSamples,
    timeDeltas: keptTimes.map(
      (at, i) => at - (i === 0 ? profile.startTime : (keptTimes[i - 1] as number)),
    ),
  };
}

export function createCpuProfiler(options: CpuProfilerOptions = {}): CpuProfiler {
  const createSession = options.createSession ?? newInspectorSession;
  const interval = options.samplingIntervalMicros ?? DEFAULT_INTERVAL_MICROS;
  const consoleOf = (): ProfilerConsole =>
    options.console ?? (globalThis as unknown as { console: ProfilerConsole }).console;
  let session: ProfilerSession | undefined;

  // The rolling window. V8 re-registers EVERY compiled function on each `Profiler.start` (~20-60 ms on the main thread, whatever
  // the interval), while STARTING a profile while another is live is cheap (the sampler is already running). So a rollover
  // never lets the sampler idle: it ALTERNATES which API owns the live profile, `Profiler.start`/`Profiler.stop` and
  // `console.profile`/`console.profileEnd` (which delivers its profile as the `Profiler.consoleProfileFinished` event), and
  // starts the next profile BEFORE ending the live one (#737); the overlap is trimmed from the newer chunk. Measured: V8 can still
  // miss about ONE sampling interval at the seam (samples taken just before the new profile started but not yet processed when the old
  // one ends land in neither), against the 45-60 ms blind spot of a Profiler.start restart. `alternating` is
  // decided once, by a probe at start(); it falls back to stop + start when the runtime cannot do it (no session events, no
  // console profile API, Bun: the event never comes) or when the console stops delivering. `live` says which API owns the
  // running profile.
  //
  // The two console functions are CAPTURED at the probe and always called through that pair: a host that later replaces or
  // wraps `globalThis.console` (a logger installed after launch) cannot leave our console profile running with nothing able to
  // end it. Cost: `console.profile`/`profileEnd` are inspector console API, so any OTHER session with the Profiler enabled (a
  // DevTools attached to the process) also receives our `__bugsee_cpu_N` profiles (as `Profiler.consoleProfileFinished` events,
  // and it keeps its own copy of the live profile, roughly doubling the profiler's memory while attached). Measured: while such a
  // session is attached, each protocol-to-console rollover also pays the full `Profiler.start` pause again (that session's profiler
  // hits zero profiles when ours ends and is rebuilt at the next `console.profile`), i.e. the old cost, never worse.
  let alternating = false;
  let live: { kind: 'protocol' } | { kind: 'console'; title: string } = { kind: 'protocol' };
  // Set by the probe (alternating is only ever true after it).
  let api: { profile: (title: string) => void; end: (title: string) => void } | undefined;
  // The title whose `Profiler.consoleProfileFinished` we are waiting for, and what arrived for it. Events for any other title (a
  // customer's own console profile) are ignored, so nothing foreign is retained.
  let expecting: string | undefined;
  let arrived: CpuProfile | undefined;
  let delivered = false;
  // The last sample time (µs) already returned: a later chunk never repeats a sample at or before it.
  let lastSampleAt: number | undefined;
  const onFinished = (message: { params?: unknown }): void => {
    const params = message.params as { title?: string; profile?: CpuProfile } | undefined;
    if (expecting !== undefined && params?.title === expecting) {
      delivered = true;
      arrived = params.profile;
    }
  };
  const nextTitle = (): string => {
    titleCounter += 1;
    return `__bugsee_cpu_${titleCounter}`;
  };

  // `console.profile` through the captured function, guarded: false when it is missing or throws.
  const beginConsole = (title: string): boolean => {
    try {
      api?.profile(title);
      return true;
    } catch {
      return false;
    }
  };
  // `console.profileEnd` through the captured function, and the profile it delivered (synchronously on Node). A THROWING profileEnd
  // propagates: our console profile would then run on with nothing able to end it, so every caller tears the session down (disconnecting
  // it drops the profile).
  const endConsole = (title: string): { delivered: boolean; profile?: CpuProfile } => {
    expecting = title;
    delivered = false;
    try {
      api?.end(title);
    } finally {
      expecting = undefined;
    }
    const profile = arrived;
    arrived = undefined;
    return { delivered, ...(profile !== undefined ? { profile } : {}) };
  };

  // A chunk, minus what the previous one already returned; remembers its last sample time.
  const chunk = (profile: CpuProfile | undefined): CpuProfile | undefined => {
    if (profile === undefined) return undefined;
    const trimmed = lastSampleAt === undefined ? profile : withoutOverlap(profile, lastSampleAt);
    const latest = (trimmed.samples?.length ?? 0) > 0 ? latestSampleTime(trimmed) : undefined;
    if (latest !== undefined) lastSampleAt = latest; // every kept sample is after the previous cut, so this only ever moves forward
    return trimmed;
  };

  // Drop the session and disconnect it (best-effort — the runtime may have already torn it down).
  const teardown = (s: ProfilerSession): void => {
    session = undefined;
    alternating = false;
    live = { kind: 'protocol' };
    lastSampleAt = undefined;
    try {
      s.removeListener?.(FINISHED, onFinished);
    } catch {
      // nothing to remove
    }
    try {
      s.disconnect();
    } catch {
      // session already gone — nothing to do
    }
  };

  // The probe: can this runtime run a console profile alongside the live one and hand its profile back at once? Captures the
  // console pair it will keep using. Any setup failure (a session without `on`, `on` throwing, a console without the API) only means "restart on every rollover".
  const probe = (s: ProfilerSession): boolean => {
    const title = nextTitle();
    try {
      const c = consoleOf();
      if (typeof c.profile !== 'function' || typeof c.profileEnd !== 'function') return false;
      if (s.on === undefined) return false; // no inspector events: nothing could hand a console profile back
      const { profile, profileEnd } = c;
      api = {
        profile: (t) => profile.call(c, t),
        end: (t) => profileEnd.call(c, t),
      };
      s.on(FINISHED, onFinished);
      if (!beginConsole(title)) return false;
    } catch {
      return false;
    }
    return endConsole(title).delivered; // a throwing profileEnd propagates to start(), which tears the session down (see endConsole)
  };

  const start = async (): Promise<void> => {
    if (!session) {
      let s: ProfilerSession | undefined;
      try {
        s = createSession();
      } catch {
        s = undefined; // a runtime without a usable node:inspector
      }
      if (s) {
        try {
          s.connect();
          await post(s, 'Profiler.enable');
          await post(s, 'Profiler.setSamplingInterval', { interval });
          await post(s, 'Profiler.start');
          session = s;
          alternating = probe(s);
        } catch {
          teardown(s);
        }
      }
    }
  };

  // The classic rollover: stop the profile, then restart sampling (the pause V8 charges for re-registering every function).
  const restartRollover = async (s: ProfilerSession): Promise<CpuProfile | undefined> => {
    const profile = profileOf(await post(s, 'Profiler.stop'));
    await post(s, 'Profiler.start'); // restart for the next rolling window
    return chunk(profile);
  };

  const collect = async (): Promise<CpuProfile | undefined> => {
    const s = session;
    if (s) {
      try {
        if (!alternating) return await restartRollover(s);
        if (live.kind === 'protocol') {
          const title = nextTitle();
          if (!beginConsole(title)) {
            alternating = false; // the console profile could not start: this round is a plain restart, and so is every later one
            return await restartRollover(s);
          }
          live = { kind: 'console', title };
          return chunk(profileOf(await post(s, 'Profiler.stop')));
        }
        const { title } = live;
        await post(s, 'Profiler.start'); // the next profile is running BEFORE the live console profile ends
        if (session !== s) return undefined; // stopped meanwhile: stop() already ended (or dropped) the console profile
        const ended = endConsole(title);
        live = { kind: 'protocol' };
        if (!ended.delivered) alternating = false; // the console stopped delivering: this chunk is lost, later rollovers restart
        return chunk(ended.profile);
      } catch {
        teardown(s);
      }
    }
    return undefined;
  };

  const stop = async (): Promise<CpuProfile | undefined> => {
    const s = session;
    if (s) {
      try {
        if (live.kind === 'console') return chunk(endConsole(live.title).profile);
        return chunk(profileOf(await post(s, 'Profiler.stop')));
      } catch {
        // fall through to undefined
      } finally {
        teardown(s);
      }
    }
    return undefined;
  };

  return {
    get running() {
      return session !== undefined;
    },
    start,
    collect,
    stop,
  };
}
