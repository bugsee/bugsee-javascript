import { getCarrierClient } from '@bugsee/core';
import {
  type Bugsee,
  type BugseeLaunchOptions,
  type LaunchResult,
  launchCore as nodeLaunchCore,
} from '@bugsee/node';
import { readCallerOptions, withGuardedOnError } from '@bugsee/util';
import { createBunServeInterceptor } from './bun-serve-interceptor';
import { bunSystemProbe } from './environment';

// @bugsee/bun launch() — the Bun composition root. Bun runs on a node-compatible API surface (node:http,
// node:fs, process, timers), so this reuses the ENTIRE @bugsee/node composition (transport, fs storage,
// node:http capture, crash detection, durable queue + capture recovery) and only swaps the two
// Bun-specific defaults: the system probe (reports platform.type 'bun' + the Bun version) and the
// gates of the default system trace producers (guarded perf_hooks). Both remain overridable — a
// caller-supplied `systemProbe` spreads AFTER the Bun default, and `systemTraceProducers` replaces the set.

/** The default CPU sampling interval on Bun (10 ms), in microseconds. */
export const BUN_PROFILING_INTERVAL_MICROS = 10_000;
/** The longest one profiler chunk runs on Bun (15 s). */
export const BUN_PROFILING_CHUNK_MS = 15_000;

export function launchCore(appToken: string, rawOptions: BugseeLaunchOptions = {}): LaunchResult {
  // The application's onError, made safe ONCE, before anything here is handed it (node's own wrap then returns it as it is).
  // Read ONCE, guarded (round 20): a hostile argument (`null`, a revoked Proxy, a throwing getter) is ignored and told, never thrown out
  // of the application's startup. Node reads this plain copy again, harmlessly.
  const options = withGuardedOnError(readCallerOptions<BugseeLaunchOptions>('launch', rawOptions));
  return nodeLaunchCore(
    appToken,
    {
      systemProbe: bunSystemProbe,
      ...options,
      // LOCAL VARIABLES ARE OFF HERE, after `...options` so a caller cannot switch them on. Measured on
      // Bun 1.4.0: `Debugger.enable` is REFUSED — `Inspector method "Debugger.enable" requires an active
      // inspector (call inspector.open() first)` — so no pause ever arrives and the capture is inert.
      // Nothing freezes, but an option that is accepted and silently does nothing is still a lie to whoever set it.
      //
      // Reversible the moment Bun implements the Debugger domain without `inspector.open()`; opening one
      // ourselves is not an option, since that exposes a debugger port in a production process.
      captureLocalVariables: false,
      // Bun's native serve wrap (instruments idiomatic Bun.serve({fetch}) apps that bypass node:http),
      // CONCATENATED before any caller-supplied server instrumentations — never spread-replaced, so a user
      // array does not drop it. node still installs its own node:http interceptor first when the flag is on;
      // all of it activates only when `instrumentIncomingRequests` is set. getClient binds to the carrier.
      serverInstrumentations: [
        createBunServeInterceptor({
          getClient: () => getCarrierClient<Bugsee>(options.carrier),
          ...(options.traceResponse !== undefined ? { traceResponse: options.traceResponse } : {}),
        }),
        ...(options.serverInstrumentations ?? []),
      ],
    },
    // Bun's gates for the DEFAULT trace producers. Node builds them only for a launch it accepts, wired to that launch's scheduler and
    // guarded onError: built here, before node decided, an ignored launch (a repeat, a missing token) rebound the process-wide tracker
    // to its own raw sink and scheduler. A caller's `systemTraceProducers` replaces the set, gates included.
    {
      // Bun's profiler stop is synchronous on the JS thread and costs ~25 us per collected sample (measured, #736), so the stall at
      // each rollover grows with the sample count: at the node defaults (1 ms, 60 s) a saturated server froze ~0.85 s once a minute
      // and held +36..125 MB. At 10 ms in 15 s chunks it is 3..23 ms and +5 MB. `Profiler.start` measured ~0.01 ms on Bun, so a shorter
      // chunk adds almost nothing per roll, and the report still merges every chunk of its `maxRecordingTime` window. An explicit
      // `profilingSamplingIntervalMicros` still wins.
      profiling: {
        samplingIntervalMicros: BUN_PROFILING_INTERVAL_MICROS,
        chunkMs: BUN_PROFILING_CHUNK_MS,
      },
      systemTraceDefaults: {
        // JSC's heap statistics are not a V8 ceiling (`limit - used` is meaningless; ~1000x Node's cost per call),
        // so the V8 heap traces are omitted here.
        measuresV8Heap: false,
        // `process.constrainedMemory()` is a cgroup cap: measured real on Linux (Bun 1.4.4 under `docker -m`),
        // while elsewhere there is no cap to report (Bun answers total RAM on macOS), so the trace is gated to Linux.
        measuresConstrainedMemory: process.platform === 'linux',
        // Bun < 1.3.13's `os.freemem()` is not MemAvailable on Linux, so `ram_system_free` reads /proc/meminfo
        // MemAvailable first there, then os.freemem(). On macOS it comes from a rare async `/usr/bin/vm_stat` read
        // (the tracker default; os.freemem() there is free pages only).
        // `process.availableMemory()` is never used.
        readsProcMeminfo: true,
        // `PerformanceObserver('gc')` is BLIND on Bun (0 entries after heavy churn — measured): a quiet-looking
        // zero would be a lie, so no observer is constructed and the `gc` system event is never emitted.
        measuresGc: false,
      },
    },
  );
}

/** The public Bun composition root: the launched client. Equivalent to `launchCore(...).client`. */
export function launch(appToken: string, options: BugseeLaunchOptions = {}): Bugsee {
  return launchCore(appToken, options).client;
}
