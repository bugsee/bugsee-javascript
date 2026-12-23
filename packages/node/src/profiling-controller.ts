import { type CaptureDataEntry, CaptureDataEntryBase, type Scheduler } from '@bugsee/core';
import { ArrayIsArray, MathMax, MathMin, MathRound, NumberIsFinite } from '@bugsee/util';
import { mergeCpuProfiles } from './cpu-profile-merge';
import type { CpuProfile, CpuProfiler } from './cpu-profiler';
import { buildProfileDocument } from './profile-document';

// The rolling CPU-profiling controller (node diagnostics). It runs the V8 sampling profiler continuously and
// exposes a pull-at-report SNAPSHOT source that attaches the profile to the incident bundle as `profile.json`.
// A rolling-restart timer cuts the profile into CHUNKS of at most 60 s; the chunks are retained for the whole
// recording window (`rollingIntervalMs`), bounded by a memory backstop (oldest chunk dropped first, the newest
// never), and a report merges them into ONE profile that ENDS at the report, so the just-occurred incident's
// frames are in it. The document is a `.cpuprofile` plus a `debugIds` map and a `bugsee` header (clock anchor, and the
// truncation marker on a truncated profile): see `profile-document.ts`.
//
// Both the rolling timer and the report snapshot call profiler.collect() (which stop+restarts the
// session), so they MUST be serialized — two concurrent Profiler.stop calls would corrupt the inspector
// session. A single promise chain enforces one-at-a-time ordering.

export interface ProfilingControllerDeps {
  profiler: CpuProfiler;
  scheduler: Scheduler;
  /** The retention window (ms), `maxRecordingTime`: chunks are kept for all of it and a report holds at most this much. */
  rollingIntervalMs: number;
  /** The longest a single chunk runs (ms). Default 60 s; the rolling tick is `min(window, chunkMs)`. */
  chunkMs?: number;
  /** Wall-clock ms; injectable for tests. Default `Date.now`. */
  now?: () => number;
  /** A script's own `//# debugId=` stamp by its `file://` url (see `ProfileDocumentOptions.stampedDebugId`, #649). */
  stampedDebugId?: (fileUrl: string) => string | undefined;
  /** Told ONCE when the profiler returns a profile without timestamped samples (see `CpuProfiler` / the `cpuProfiler` option). */
  onError?: (error: unknown) => void;
}

/**
 * How long a segment taken for a hang report stays reusable. A hang escalates fair → medium → severe and the
 * main thread hears all of them at once, when the block ends: only the first would otherwise see the stall in
 * its profile (the collect restarts the segment, so the rest would get an empty one).
 */
const HOLD_MS = 3000; // any report in that window shares the held segment, not only a hang's

/** A rolling tick this much later than its interval ran behind a block: its segment may hold a stall. */
const LATE_TICK_MS = 250;

/**
 * The longest timer delay: above 2^31-1 ms (~24.8 days) Node fires the timer every 1 ms (TimeoutOverflowWarning), so a
 * huge `maxRecordingTime` would restart the profiler continuously. The retention window is clamped only at that limit;
 * the tick itself is `min(window, chunkMs)`.
 */
export const MAX_ROLLING_INTERVAL_MS = 2_147_483_647;
const DEFAULT_ROLLING_INTERVAL_MS = 60_000;
/** One chunk is at most 60 s (same unit as the browser profiler). */
export const CHUNK_MS = 60_000;

/**
 * The memory backstop on everything retained, sized to about 25 MB of heap at the limits. Derived from the
 * measurements on #568: a cpuprofile node (a unique stack) costs about 170 B, and a sample about 16 B parsed (a
 * `samples` and a `timeDeltas` number, 8 B each; about 8 B serialized):
 *   1,000,000 samples * 16 B  = ~16 MB  (~21 min at the measured ~46,000 samples/min of the 1 ms default)
 *      50,000 nodes   * 170 B = ~8.5 MB
 * Samples grow with time, nodes with call-path diversity, so BOTH are capped. Over either, the OLDEST chunk goes
 * first; the newest never does.
 */
export const MAX_RETAINED_SAMPLES = 1_000_000;
export const MAX_RETAINED_NODES = 50_000;

/** A collected profile segment: when it began (the previous collect, or the start) and ended (wall clock). */
interface Segment {
  profile: CpuProfile;
  since: number;
  at: number;
}

/** What hold() resolves: the profile, and how far back from its end the stall can reach (ms). */
export interface HeldProfile {
  profile: CpuProfile;
  lookbackMs: number;
}

export interface ProfilingController {
  /** Start sampling + the rolling-restart timer. */
  start(): void;
  /** The pull-at-report snapshot source: collect the current segment as a `profile` capture entry. */
  snapshot(now: number): Promise<CaptureDataEntry[]>;
  /**
   * Collect the current segment for a HANG report and retain it for a few seconds, so the burst of escalation
   * reports (and the profile.json each bundles) all see the stall. Resolves undefined when there is no profile.
   * A segment ANYONE collected (a report's snapshot, a rolling tick) that was running when the stall was measured
   * holds the stall and is reused: the collect restarts the profiler, so collecting again would yield an empty
   * segment. One that ended earlier, or began later, is never reused, so a hang cannot be reported with another
   * one's frames. `startedAt` is the wall-clock time the stall is known to have begun by (the last heartbeat; the
   * block may start up to one heartbeat later), `startedAt + stallMs` the moment it was measured; default
   * `now - stallMs`, taken as the measurement time.
   */
  hold(stallMs: number, startedAt?: number): Promise<HeldProfile | undefined>;
  /** Stop the rolling timer and the profiler. */
  stop(): void;
}

export function createProfilingController(deps: ProfilingControllerDeps): ProfilingController {
  const { profiler, scheduler } = deps;
  // A non-positive or non-finite interval would also fire every 1 ms: fall back to the default window.
  const windowMs = MathMin(
    NumberIsFinite(deps.rollingIntervalMs) && deps.rollingIntervalMs > 0
      ? deps.rollingIntervalMs
      : DEFAULT_ROLLING_INTERVAL_MS,
    MAX_ROLLING_INTERVAL_MS,
  );
  const rollingIntervalMs = MathMin(
    windowMs,
    NumberIsFinite(deps.chunkMs) && (deps.chunkMs as number) > 0
      ? (deps.chunkMs as number)
      : CHUNK_MS,
  );
  const now = deps.now ?? Date.now;
  let handle: unknown;
  let held: Segment | undefined;
  let lastTickAt = now();
  /**
   * Every segment collected in the last HOLD_MS, with the time it began (the previous collect, or the start)
   * and ended. The profiler restarts at each collect, so the segment that holds a stall is gone from the
   * profiler the moment ANYONE collects it: a report's snapshot assembling when the block starts finishes after
   * it, and the watchdog's later hold() would collect an empty segment and lose the stall's frames.
   */
  let recent: Segment[] = [];
  /** The chunks retained for the window (every segment collected, oldest first), bounded by the backstop. */
  let chunks: Segment[] = [];
  /** Chunks the backstop dropped that were still in the window: the profile-clock time each ended, and its samples. */
  let dropped: { endUs: number; at: number; samples: number; reason: 'samples' | 'stacks' }[] = [];
  let segmentSince = now();
  let reportedNonConforming = false;
  let epoch = 0; // bumped by stop(): a collect still in flight then must not record its segment

  const samplesOf = (s: Segment): number => s.profile.samples?.length ?? 0;
  const cutoffUs = (newest: Segment): number => newest.profile.endTime - windowMs * 1000;

  // Keep a freshly collected segment: expire chunks that ended before the window, then enforce the backstop by
  // dropping the OLDEST chunk first (never the newest, the one just collected).
  const retainChunk = (segment: Segment): void => {
    chunks.push(segment);
    const cutoff = cutoffUs(segment);
    chunks = chunks.filter((c) => c.profile.endTime >= cutoff);
    dropped = dropped.filter((d) => d.endUs >= cutoff);
    const reason = (): 'samples' | 'stacks' | undefined =>
      chunks.reduce((n, c) => n + samplesOf(c), 0) > MAX_RETAINED_SAMPLES
        ? 'samples'
        : chunks.reduce((n, c) => n + c.profile.nodes.length, 0) > MAX_RETAINED_NODES
          ? 'stacks'
          : undefined;
    for (let why = reason(); why !== undefined && chunks.length > 1; why = reason()) {
      const oldest = chunks.shift() as Segment;
      dropped.push({
        endUs: oldest.profile.endTime,
        at: oldest.at,
        samples: samplesOf(oldest),
        reason: why,
      });
    }
  };

  // Serialize every collect() so the rolling tick and a report never stop+restart the session at once.
  // profiler.collect() resolves (never rejects), so the chain stays settled.
  let chain: Promise<unknown> = Promise.resolve();
  const collect = (
    retain: boolean,
    measuredAt?: number,
    record = true,
  ): Promise<Segment | undefined> => {
    const next = chain.then(async () => {
      if (measuredAt !== undefined) {
        // A hang's hold(): the segment that was running when the stall was measured holds the stall, whoever
        // collected it. A collect only ever COMPLETES on the main thread, never during the block, so a segment that
        // began before the measurement began before the block, and one that ended after it ended after the block.
        const seg = recent.find(
          (r) => now() - r.at < HOLD_MS && r.since < measuredAt && r.at > measuredAt,
        );
        if (seg !== undefined) {
          held = seg; // the hang's own bundle snapshot shares it
          return seg;
        }
      } else if (held !== undefined && now() - held.at < MathMin(HOLD_MS, windowMs)) {
        return held;
      }
      held = undefined;
      const since = segmentSince;
      const generation = epoch;
      const profile = await profiler.collect();
      const at = now();
      segmentSince = at;
      recent = recent.filter((r) => at - r.at < HOLD_MS);
      if (profile === undefined) {
        // A failed collect (a dead session keeps failing) never reaches retainChunk's pruning: expire by wall clock
        // here, or expired chunks stay referenced until stop().
        chunks = chunks.filter((c) => at - c.at < windowMs);
        dropped = dropped.filter((d) => at - d.at < windowMs);
        return undefined;
      }
      // The merged chunk format orders samples by time: a profile that breaks the contract (not both arrays, or fewer
      // `timeDeltas` than `samples`) may carry samples that cannot be placed in the window (any such are left out; no profile.json when none can be placed), so say so
      // once per controller (the latch is never reset) instead of dropping them silently.
      if (
        !reportedNonConforming &&
        !(
          ArrayIsArray(profile.samples) &&
          ArrayIsArray(profile.timeDeltas) &&
          profile.timeDeltas.length >= profile.samples.length
        )
      ) {
        reportedNonConforming = true;
        try {
          deps.onError?.(
            new Error(
              'Bugsee: the cpuProfiler returned a profile without timestamped samples (`samples` and `timeDeltas` arrays, a `timeDeltas` entry for every sample); any samples without a timestamp are left out of profile.json, and there is none when no sample has one',
            ),
          );
        } catch {
          // a throwing sink must not break the collect chain
        }
      }
      const segment = { profile, since, at };
      // Not kept when stop() ran meanwhile, nor for an on-time tick: that one ended before any later stall was
      // measured, and recording it would pin a whole window's profile in memory for nothing.
      if (record && generation === epoch) {
        recent.push(segment);
      }
      if (retain && generation === epoch) {
        held = segment;
      }
      if (generation === epoch) {
        retainChunk(segment);
      }
      return segment;
    });
    chain = next;
    return next;
  };

  return {
    start() {
      segmentSince = now(); // the first segment begins when sampling does, not when the controller was built
      void profiler.start();
      lastTickAt = now();
      handle = scheduler.setInterval(() => {
        // The tick caps the segment length, but a tick that ran LATE ran behind a block, just BEFORE the
        // watchdog's hang message was handled, taking the stall with it: retain that one briefly so the hang
        // report's hold() still sees it. An on-time tick holds nothing of a later stall, so it keeps nothing.
        const at = now();
        const late = at - lastTickAt > rollingIntervalMs + LATE_TICK_MS;
        lastTickAt = at;
        // A fresh held segment already bounds the segment length and holds a stall: a tick landing after it (a
        // block that ran in a timer callback delivers the hang message first) must not discard it.
        if (held !== undefined && at - held.at < HOLD_MS) {
          return;
        }
        held = undefined; // never keep a stale segment for a whole window
        void collect(late, undefined, late);
      }, rollingIntervalMs);
    },

    async snapshot(reportAt: number): Promise<CaptureDataEntry[]> {
      const segment = await collect(false);
      // The chunks of the window, ending with this segment. A stop() meanwhile emptied them: this one alone. A failed
      // collect (no segment) still reports the history already retained, ending at the last successful collect.
      // The history of a failed collect is bounded by the WALL clock (a dead session never expires chunks itself).
      const parts = segment !== undefined ? (chunks.length > 0 ? chunks : [segment]) : chunks; // (a failed collect has just expired them by wall clock)
      if (parts.length === 0) return [];
      const newest = parts[parts.length - 1] as Segment;
      // The NEWEST chunk bounds the window (a reused held segment may be older). Nothing retained ends at "now" when
      // the collect failed or a held segment was reused instead of collecting: advance the chunk's end by the
      // wall-clock time since it was collected, or samples older than the window ride along.
      const idleUs = MathMax(0, now() - newest.at) * 1000;
      const cutoff = cutoffUs(newest) + idleUs;
      const merged: CpuProfile | undefined = mergeCpuProfiles(
        parts.map((c) => c.profile),
        cutoff,
      );
      if (merged === undefined) return [];
      // Pruned against the same cutoff as the samples (the newest chunk's window, advanced by the idle time); the chunks after a failed collect were cut by
      // wall-clock age instead, and so are the drops.
      const lost = dropped.filter((d) => d.endUs >= cutoff);
      // A COPY carries the header: a lone chunk comes back from the merge as the retained object itself. The clock anchor
      // is measured on the newest chunk, which ends the profile: the wall-clock time it was collected (`at`) is the
      // profile clock's `endTime`, so the profile clock's zero is `endTime` earlier (the collect's own latency is the error).
      const out = buildProfileDocument(merged, {
        timeOriginEpochMs: MathRound(newest.at - newest.profile.endTime / 1000),
        ...(lost.length === 0
          ? {}
          : {
              truncation: {
                reason: (lost[lost.length - 1] as { reason: 'samples' | 'stacks' }).reason,
                droppedChunks: lost.length,
                droppedSamples: lost.reduce((n, d) => n + d.samples, 0),
              },
            }),
        ...(deps.onError !== undefined ? { onError: deps.onError } : {}),
        ...(deps.stampedDebugId !== undefined ? { stampedDebugId: deps.stampedDebugId } : {}),
      });
      return [new CaptureDataEntryBase('profile', reportAt, out)];
    },

    hold: async (stallMs, startedAt) => {
      const start = startedAt ?? now() - stallMs;
      // The instant the stall was known to be under way. Without the watchdog's own clock, the best that can be said
      // is that it began `stallMs` ago.
      const measuredAt = startedAt === undefined ? start : start + stallMs;
      const segment = await collect(true, measuredAt);
      // A segment that began after the measurement began after the block: it cannot hold the stall (the one that
      // did is gone: expired, or dropped by stop()), and counting its frames would blame whatever ran since.
      if (segment === undefined || (startedAt !== undefined && segment.since >= measuredAt)) {
        return undefined;
      }
      // Counted back from the segment's END (the profile's end), over the part of it the stall can be in.
      return {
        profile: segment.profile,
        lookbackMs: segment.at - MathMax(start, segment.since),
      };
    },

    stop() {
      held = undefined;
      recent = [];
      chunks = [];
      dropped = [];
      epoch += 1;
      if (handle !== undefined) {
        scheduler.clearInterval(handle);
        handle = undefined;
      }
      void profiler.stop();
    },
  };
}
