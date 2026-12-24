import {
  type CrashpadSessionMarker,
  type HarvestedDump,
  type HarvestedDumps,
  nativeCrashKey,
} from '@bugsee/core';
import { NumberIsFinite } from '@bugsee/util';

// Renderer killed before it could report anything
//
// A renderer that dies from an OOM, a GPU fault or a native crash never runs the JS that would forward its
// incident. Main therefore watches `render-process-gone` and synthesises the incident itself, attributed
// to the session that already holds that renderer's streamed capture.
//
// REASON GATING. `render-process-gone` also fires on ordinary teardown. Synthesising an incident for a closed
// window would manufacture crashes that never happened, so only genuine faults are handled and `clean-exit`
// is always ignored.
//
// DUMP CLAIMING. For a reason that produces a native dump we CLAIM the minidump
// ourselves so the live incident carries it — the live incident is the valuable one, because it also has the
// session's capture and context, which the next-launch recovery path reconstructs only partially. Claiming
// deletes the dump, so the recovery path cannot then double-report it.
//
// Crashpad writes asynchronously: at `render-process-gone` time the dump is usually NOT in the database (`pending/`) yet,
// so claiming needs a bounded wait. If the dump never appears within that window, or claiming throws, we fall
// back to reporting with WHAT IS AVAILABLE — the capture and the crash reason, without the dump — rather than
// losing the incident. See `onFallback` for the residual duplicate this can leave.

/** The `render-process-gone` details Electron passes (the subset we use). */
export interface RenderProcessGoneDetails {
  reason: string;
  exitCode?: number;
}

/**
 * Reasons that represent a genuine fault. `clean-exit` is deliberately absent.
 *
 * `crashed`, `oom` and `launch-failed` are Electron's fault reasons; `integrity-failure` and
 * `abnormal-exit` are included as faults too. `killed` is treated as a fault: a renderer killed by the OS
 * (commonly memory pressure) is a real end-user-visible failure.
 */
const FAULT_REASONS: ReadonlySet<string> = new Set([
  'crashed',
  'oom',
  'launch-failed',
  'integrity-failure',
  'abnormal-exit',
  'killed',
]);

/** Reasons for which Crashpad is expected to produce a minidump, so claiming is worth attempting. */
const DUMP_REASONS: ReadonlySet<string> = new Set([
  'crashed',
  'abnormal-exit',
  'integrity-failure',
]);

export interface RendererGoneHandlerOptions {
  /** The live session marker (session id + Crashpad dump dir) the incident is attributed to. */
  marker: () => CrashpadSessionMarker | undefined;
  /**
   * The Crashpad seam — the SAME one the next-launch recovery uses, so a claim here removes it from there.
   * Optional: with no `crashReporter` there is no dump dir, `marker` is undefined too, and the handler
   * reports what is available without consulting a source.
   */
  source?: {
    harvest(marker: CrashpadSessionMarker): Promise<HarvestedDumps> | HarvestedDumps;
    claim(marker: CrashpadSessionMarker, name: string): void;
  };
  /** Submit the synthesised incident (with the dump attached when one was claimed). */
  submit: (incident: {
    reason: string;
    exitCode?: number;
    windowId: number;
    dump?: HarvestedDump;
    /** The `nc-` key of the dump (core `nativeCrashKey`), so a recovery of it sends the same key (#731). */
    idempotencyKey?: string;
  }) => void;
  /**
   * Called instead of a dump-bearing submit when claiming did not succeed for a dump-producing reason.
   *
   * The incident is still submitted (with capture but no dump). The dump is deliberately NOT claimed, so if
   * Crashpad writes it after our window the next-launch recovery still delivers it — at the cost of a
   * possible second, dump-bearing incident for the same crash (no name was known to key this one by, so the collector cannot
   * de-duplicate the pair; a dump that WAS claimed-or-seen shares its key, #731). Losing the crash entirely would be worse;
   * this seam exists so a host can observe how often it happens.
   */
  onFallback?: (reason: string) => void;
  /** How long to wait for Crashpad to finish writing, in ms. Default 2000. */
  dumpWaitMs?: number;
  /** Poll interval while waiting, in ms. Default 100. */
  dumpPollMs?: number;
  /** Sleep seam (injectable for tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Internal-error sink; a failure here must never propagate into Electron's event dispatch. */
  onError?: (error: unknown) => void;
}

export interface RendererGoneHandler {
  /** Handle one `render-process-gone`. Resolves once the incident has been submitted (or ignored). */
  handle(windowId: number, details: RenderProcessGoneDetails): Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const handle = (
      globalThis as unknown as { setTimeout(cb: () => void, ms: number): unknown }
    ).setTimeout(resolve, ms);
    (handle as { unref?: () => void }).unref?.(); // never hold the app open on our account
  });

/** Build the `render-process-gone` handler. */
export function createRendererGoneHandler(
  options: RendererGoneHandlerOptions,
): RendererGoneHandler {
  const waitMs = options.dumpWaitMs ?? 2000;
  const pollMs = options.dumpPollMs ?? 100;
  const sleep = options.sleep ?? defaultSleep;
  const onError = options.onError ?? ((): void => {});

  // Dumps this handler has already taken, so two concurrent `render-process-gone` events cannot both pick the
  // same file. `claim` is exists-guarded and does NOT throw on a double-claim, so without this two incidents
  // would silently carry one renderer's dump.
  const taken = new Set<string>();

  /**
   * Poll for a dump that belongs to THIS crash, bounded by `waitMs`.
   *
   * The harvest seam deliberately returns ALL finalized dumps with no per-process or per-run filtering
   * (`native-crash-source.ts` — "v1 SCOPE: harvest ALL completed dumps"), so taking `dumps[0]` would claim
   * whatever happened to be there: a dump an earlier fallback deliberately left unclaimed, a GPU or utility
   * process's dump, or an unrecovered dump from a previous run. Claiming DELETES, so that destroys another
   * crash's evidence and misattributes it to this one.
   *
   * So: snapshot what already exists BEFORE waiting, and only accept a name that appears afterwards.
   */
  const awaitDump = async (
    marker: CrashpadSessionMarker,
    source: NonNullable<RendererGoneHandlerOptions['source']>,
  ): Promise<HarvestedDump | undefined> => {
    const preexisting = new Set<string>();
    try {
      const baseline = await source.harvest(marker);
      for (const dump of baseline) {
        preexisting.add(dump.name);
      }
      // a dump still being written is withheld from the list but EXISTS: it is not "new" when it later settles
      for (const name of baseline.withheld ?? []) {
        preexisting.add(name);
      }
      if (baseline.incomplete === true) {
        // a dump could not be read (locked by a writer): it is missing from the baseline and could turn up
        // mid-poll looking "new" — it is not ours to claim, so never guess
        return undefined;
      }
    } catch (error) {
      onError(error);
      return undefined; // cannot establish a baseline → never guess which dump is ours
    }
    let waited = 0;
    for (;;) {
      const fresh = (await source.harvest(marker)).find(
        (dump) => !preexisting.has(dump.name) && !taken.has(dump.name),
      );
      if (fresh !== undefined) {
        taken.add(fresh.name);
        return fresh;
      }
      if (waited >= waitMs) {
        return undefined;
      }
      await sleep(pollMs);
      waited += pollMs;
    }
  };

  return {
    async handle(windowId: number, details: RenderProcessGoneDetails): Promise<void> {
      try {
        if (!FAULT_REASONS.has(details.reason)) {
          return; // clean-exit and anything unrecognised: not a crash, do not manufacture one
        }
        const marker = options.marker();
        const exitCode: unknown = details.exitCode;
        const base = {
          reason: details.reason,
          windowId,
          // a finite number only (round 22): the details arrive through the app's own emitter
          ...(typeof exitCode === 'number' && NumberIsFinite(exitCode) ? { exitCode } : {}),
        };
        const source = options.source;
        if (marker === undefined || source === undefined || !DUMP_REASONS.has(details.reason)) {
          // No marker (main not launched / no dump dir), or a reason Crashpad does not dump for: report what
          // is available.
          options.submit(base);
          return;
        }
        let dump: HarvestedDump | undefined;
        try {
          dump = await awaitDump(marker, source);
        } catch (error) {
          onError(error); // a harvest failure must not cost us the incident
        }
        if (dump === undefined) {
          options.onFallback?.(details.reason);
          options.submit(base);
          return;
        }
        // The key is derived from the dump's NAME BEFORE the claim (#731): the claim deletes the dump, and nothing may sit between
        // that and the submit (which writes the recovery marker). It does not depend on the claim succeeding.
        const idempotencyKey = await nativeCrashKey(dump.name);
        // Claim BEFORE submitting: the claim is what stops the next-launch recovery re-reporting this crash.
        // If the claim throws we still submit — with the dump — rather than dropping a crash we already hold. Recovery may then
        // report the same dump again; both carry the dump-derived `nc-` idempotency key (the provider's `submitGone`, #731), so
        // the collector files one issue.
        try {
          source.claim(marker, dump.name);
        } catch (error) {
          onError(error);
        }
        options.submit({
          ...base,
          dump,
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        });
      } catch (error) {
        onError(error);
      }
    },
  };
}
