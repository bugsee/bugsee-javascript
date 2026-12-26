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
  // starts the next profile BEFORE ending the live one (#737). `alternating` is decided once, by a probe at start(); it falls
  // back to stop + start when the runtime cannot do it (no session events, no console profile API, Bun: the event never comes) or
  // when the host later wraps the console. `live` says which API owns the running profile.
  let alternating = false;
  let live: { kind: 'protocol' } | { kind: 'console'; title: string } = { kind: 'protocol' };
  let titles = 0;
  // The last finished console profile (a slot, not a map: one is delivered per profileEnd, and nothing else is retained).
  let finished: { title: string; profile: CpuProfile | undefined } | undefined;
  const onFinished = (message: { params?: unknown }): void => {
    const params = message.params as { title?: string; profile?: CpuProfile } | undefined;
    if (typeof params?.title === 'string')
      finished = { title: params.title, profile: params.profile };
  };
  const nextTitle = (): string => {
    titles += 1;
    return `__bugsee_cpu_${titles}`;
  };

  // `console.profile`, guarded: false when it is missing or throws (a wrapped console).
  const beginConsole = (title: string): boolean => {
    try {
      const c = consoleOf();
      if (typeof c.profile !== 'function') return false;
      c.profile(title);
      return true;
    } catch {
      return false;
    }
  };
  // `console.profileEnd` and the profile it delivered (synchronously on Node), or undefined when nothing came.
  const endConsole = (title: string): { delivered: boolean; profile?: CpuProfile } => {
    try {
      const c = consoleOf();
      if (typeof c.profileEnd !== 'function') return { delivered: false };
      c.profileEnd(title);
    } catch {
      return { delivered: false };
    }
    const got = finished?.title === title ? finished : undefined;
    finished = undefined;
    return {
      delivered: got !== undefined,
      ...(got?.profile !== undefined ? { profile: got.profile } : {}),
    };
  };

  // Drop the session and disconnect it (best-effort — the runtime may have already torn it down).
  const teardown = (s: ProfilerSession): void => {
    session = undefined;
    alternating = false;
    live = { kind: 'protocol' };
    finished = undefined;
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

  // The probe: can this runtime run a console profile alongside the live one and hand its profile back at once?
  const probe = (s: ProfilerSession): boolean => {
    if (typeof s.on !== 'function') return false;
    s.on(FINISHED, onFinished);
    const title = nextTitle();
    if (!beginConsole(title)) return false;
    return endConsole(title).delivered;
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
    return profile;
  };

  const collect = async (): Promise<CpuProfile | undefined> => {
    const s = session;
    if (s) {
      try {
        if (!alternating) return await restartRollover(s);
        if (live.kind === 'protocol') {
          const title = nextTitle();
          if (!beginConsole(title)) {
            alternating = false; // the console was wrapped: this round is a plain restart, and so is every later one
            return await restartRollover(s);
          }
          const profile = profileOf(await post(s, 'Profiler.stop'));
          live = { kind: 'console', title };
          return profile;
        }
        await post(s, 'Profiler.start'); // the next profile is running BEFORE the live console profile ends
        const ended = endConsole(live.title);
        live = { kind: 'protocol' };
        if (!ended.delivered) alternating = false; // the console stopped delivering: this chunk is lost, later rollovers restart
        return ended.profile;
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
        if (live.kind === 'console') return endConsole(live.title).profile;
        return profileOf(await post(s, 'Profiler.stop'));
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
