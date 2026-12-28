import { join } from 'node:path';
import {
  type BundleAssemblyContext,
  type BundleStore,
  createFileChunkBackend,
  createMarkerAwareBundleReplay,
  DEFAULT_DURABLE_RETENTION,
  deserializeBundleFrame,
  type IdentifiedBundle,
  isUploadSettled,
  type NativeCrashSource,
  type ReportMarkerStore,
  recoverNativeCrashes,
  recoverReports,
  type UploadPipeline,
} from '@bugsee/core';
import {
  createFsChunkStorage,
  createNodeBundleStore,
  createNodeCrashpadSessionMarkerStore,
  createNodeReportMarkerStore,
  listFiles,
  remove,
} from '@bugsee/node-utils';
import {
  DEFAULT_PATIENT_MS,
  isCleanlyStopped,
  isSiblingDead,
  pidAlive,
  readLiveMtimeMs,
  readOwner,
} from './liveness';
import { claimSubtree, releaseClaim } from './recovery-claim';

// Multi-instance recovery coordinator. On
// launch, a live aggregator scans the SIBLING instance subtrees under the shared `dataDir` and recovers each
// one's pending bundles (its durable queue) + detected-incident markers (rebuilt from its capture chunks),
// enqueuing them through THIS instance's upload pipeline, then removes the subtree — but ONLY once it is
// fully delivered (a failed upload leaves the subtree for a later launch to retry). The dead sibling's own
// artifacts stay the ONE owner of each incident until it settles, so the pipeline must deliver without
// re-staging: a durable queue copies the blob before uploading, so the dead subtree's copy and the staged one would both
// upload the same incident. Since #716 request.json carries the incident's `idempotency_key`, so a collector that honours
// keys (bugsee-appserver#446) will drop the second, but that is a backstop, not a reason to upload twice.
// It reuses the existing per-incident recovery pipeline —
// only the per-sibling scan is new.
// Both gates are now in place: the liveness skip (only DEAD siblings are touched) and the CLAIM
// (`recovery-claim.ts`) that stops two simultaneous launches recovering — and re-uploading — the same
// subtree. Fully defensive: a failure on one subtree goes to onError and never blocks the others or the
// launch.

/** Subtree names shaped like an instance id (`<pid>-<threadId>-<nonce>`) — avoids touching foreign files. */
const INSTANCE_DIR = /^\d+-\d+-/;
/** A sentinel matching no real (wall-clock) generation, so the WHOLE dead subtree is recovered + swept. */
const NO_GENERATION = -1;

export interface RecoverInstancesOptions {
  /** The shared root holding every instance's subtree. */
  dataDir: string;
  /** This launch's own instance id — its subtree is never touched. */
  ownInstanceId: string;
  /**
   * The upload pipeline recovered bundles are delivered through. Pass the BASE pipeline, not a durable
   * queue: a queue that stages its own copy before uploading leaves two owners of the incident whenever
   * the upload does not settle (one more per offline relaunch), and each copy is delivered later.
   */
  uploadPipeline: UploadPipeline;
  /** Base assembly context (appToken + environment + clock); the marker supplies per-incident state. */
  context: () => Omit<BundleAssemblyContext, 'attributes' | 'userIdentifier'>;
  /**
   * The Crashpad-dir seam (Electron). When set, each dead sibling's crashpad-session marker is read and
   * its pending native `.dmp`s are harvested + synthesized into session-stitched crash bundles.
   * Absent → native recovery is skipped.
   */
  nativeCrashSource?: NativeCrashSource;
  /**
   * Only send what dead siblings had already staged: for a launch that keeps its capture in memory, or has its own capture store
   * (#1006). Their raw capture, incidents still to rebuild and native dumps are left for a launch that recovers capture.
   */
  bundlesOnly?: boolean;
  /** Now (ms) for the heartbeat-staleness check and the recovered-blob TTL. Default Date.now. */
  now?: () => number;
  /** How long an alive-pid subtree may be heartbeat-stale before reclaim. Default DEFAULT_PATIENT_MS. */
  patientMs?: number;
  /** Process-alive probe seam (advanced / tests). Default `process.kill` via `pidAlive`. */
  kill?: (pid: number, signal: number) => void;
  /** Failure sink. Default no-op. */
  onError?: (error: unknown) => void;
  /**
   * Called ONCE, when recovery finds evidence that a previous run did not stop cleanly: a DEAD
   * sibling that was NOT cleanly stopped (no `.stopped` marker) and still held an unsettled incident — a
   * pending report marker or an undelivered bundle — or a native crash dump the harvest actually found. A
   * sibling that merely died (a process that exited without calling `stop()`) with nothing in flight is NOT
   * evidence, and neither is a cleanly stopped one. A throw is routed to `onError`.
   */
  onCrashEvidence?: () => void;
  /**
   * Reconcile a bundle queue that lives OUTSIDE the per-instance layout — an injected `bundleStore`,
   * which is a store the integrator keeps stable across launches — against ONE dead sibling's pending
   * markers. Called with that sibling's marker store after its own `pending/` has been drained and
   * BEFORE its marker leg runs; the ids it returns are withheld from that leg exactly like the
   * subtree's own queue leg's. Absent (the default per-instance store) ⇒ there is nothing to reconcile.
   */
  reconcileOwnQueue?: (
    markers: Pick<ReportMarkerStore, 'list' | 'remove'>,
  ) => Promise<ReadonlySet<string>>;
}

/** Re-upload a dead instance's durable bundle queue, awaiting each attempt; drop a blob only once settled. */
async function drainBundles(
  store: BundleStore,
  uploadPipeline: UploadPipeline,
  onError: (error: unknown) => void,
  now: () => number,
  expired: { retireMarker: (reportId: string) => void; skipReportIds: Set<string> },
): Promise<void> {
  for (const id of store.list()) {
    const bytes = store.read(id);
    /* v8 ignore next 2 -- list/read race: blob removed between list() and read() (mirrors durable pipeline) */
    if (bytes === undefined) {
      continue;
    }
    let frame: ReturnType<typeof deserializeBundleFrame>;
    try {
      frame = deserializeBundleFrame(bytes);
    } catch (error) {
      onError(error);
      store.remove(id); // unparseable leftover — purge so it can't wedge recovery forever
      continue;
    }
    const { firstSeenMs } = frame;
    // The durable TTL, applied HERE because nothing else reaches these blobs: this launch's own recover() pass
    // ran before the scan, and the instance sweep keys on the subtree's (fresh) heartbeat. An unknown staging time
    // (an older frame) is never expired — same rule as `recoverPass`.
    if (firstSeenMs !== undefined && now() - firstSeenMs > DEFAULT_DURABLE_RETENTION.maxAgeMs) {
      // The incident's marker (if any) goes WITH the blob: left behind, the marker leg would rebuild the same
      // incident from its capture under a fresh staging time, a new retention window. The id is withheld from
      // this launch's marker leg either way; a marker that cannot be retired keeps the blob too, so a later
      // launch retries both rather than rebuilding the incident from the marker alone.
      const { reportId } = frame.bundle as IdentifiedBundle;
      if (reportId !== undefined) {
        expired.skipReportIds.add(reportId);
        try {
          expired.retireMarker(reportId);
        } catch (error) {
          onError(error);
          continue;
        }
      }
      uploadPipeline.drop('retention_expired', 'issue'); // announced, not silent
      store.remove(id);
      continue;
    }
    // Handed over WITH its age, so the durable queue re-stages it under the original stamp (not "now").
    const bundle: IdentifiedBundle =
      firstSeenMs !== undefined ? { ...frame.bundle, firstSeenMs } : frame.bundle;
    try {
      // The sibling's blob stays on disk until this settles: its back-offs never hold the process (round 25's hold is for memory-only).
      const result = await uploadPipeline.enqueue(bundle, { persisted: true });
      // Delivered, or REFUSED — the same rule the live durable pipeline applies. Keeping a refused bundle means
      // re-uploading it at every launch forever; a retryable failure leaves it in place — UNLESS this launch's
      // durable queue `retained` its own copy, which then owns delivery. Keeping this one as well made every
      // later launch copy both again: offline, the staged bundles went 1 → 3 → 7 → 15 over four launches.
      if (isUploadSettled(result) || result.retained === true) {
        store.remove(id);
      }
    } catch (error) {
      onError(error); // keep the blob for retry
    }
  }
}

const hasCrashpadMarker = (sub: string, onError?: (error: unknown) => void): boolean =>
  createNodeCrashpadSessionMarkerStore(join(sub, 'incidents'), onError).read() !== undefined;

/**
 * Everything after the bundle queues: the injected-queue reconciliation, native crashes, the marker leg,
 * and the remove-if-fully-drained check.
 *
 * Split out of a single per-subtree pass because the bundle legs of EVERY subtree must run before the
 * marker leg of ANY of them (see {@link recoverInstances}).
 */
async function finishSubtree(
  sub: string,
  markers: ReportMarkerStore,
  skipReportIds: ReadonlySet<string>,
  options: RecoverInstancesOptions,
  onError: (error: unknown) => void,
  signalCrashEvidence: () => void,
): Promise<void> {
  const bundleStore = createNodeBundleStore(join(sub, 'pending'));

  // …the same reconciliation for a bundle store the caller owns outside this layout (an injected
  // `bundleStore`): it is shared by every launch, so it can hold THIS dead sibling's staged bundles while
  // its markers are still here, and the two legs would otherwise report each of those incidents twice with
  // differing payloads. The callback takes only the blobs this sibling's markers cover.
  const ownQueueSkip = await options.reconcileOwnQueue?.(markers);

  if (options.bundlesOnly === true) {
    if (ownQueueSkip !== undefined && ownQueueSkip.size > 0 && !isCleanlyStopped(sub)) {
      signalCrashEvidence(); // an injected queue holds this sibling's incident: taken now
    }
    if (
      bundleStore.list().length === 0 &&
      markers.list().length === 0 &&
      !hasCrashpadMarker(sub, onError)
    ) {
      remove(sub);
    }
    return;
  }

  const backend = createFileChunkBackend(createFsChunkStorage(join(sub, 'capture')), {
    generation: NO_GENERATION,
    cleanOtherGenerations: false,
  });

  // Native-crash recovery (Electron/Crashpad): a native
  // crash kills the process instantly, leaving a crashpad-session marker (NOT a report marker). It must
  // run BEFORE recoverReports, whose sweep would otherwise free the crashed generation's capture. Only
  // when a source is configured (Electron supplies it); a still-pending native crash protects its
  // generation from the sweep (keepGenerations) and holds the subtree for a later retry.
  let nativePending = false;
  const keepGenerations = new Set<number>();
  if (options.nativeCrashSource !== undefined) {
    const crashpad = createNodeCrashpadSessionMarkerStore(join(sub, 'incidents'), onError);
    const marker = crashpad.read();
    if (marker !== undefined) {
      const result = await recoverNativeCrashes({
        backend,
        marker,
        source: options.nativeCrashSource,
        context: options.context,
        uploadPipeline: options.uploadPipeline,
        onError,
      });
      if (result.harvested > 0) {
        signalCrashEvidence(); // a native dump exists: the previous run really did crash
      }
      if (result.complete) {
        crashpad.remove();
      } else {
        nativePending = true;
        keepGenerations.add(marker.generation);
      }
    }
  }

  await recoverReports({
    backend,
    currentGeneration: NO_GENERATION, // excludes nothing → the whole dead subtree is recovered
    markers,
    context: options.context,
    uploadPipeline: options.uploadPipeline,
    keepGenerations,
    onError,
    skipReportIds:
      ownQueueSkip === undefined ? skipReportIds : new Set([...skipReportIds, ...ownQueueSkip]),
  });

  // Remove the subtree ONLY when fully drained (no bundles, no report markers, no pending native crash);
  // otherwise keep it for a later launch to retry.
  if (bundleStore.list().length === 0 && markers.list().length === 0 && !nativePending) {
    remove(sub);
  }
}

/** Recover every DEAD sibling instance subtree under `dataDir`, then remove each fully-delivered one. */
export async function recoverInstances(options: RecoverInstancesOptions): Promise<void> {
  const onError = options.onError ?? ((): void => {});
  let entries: string[];
  try {
    entries = listFiles(options.dataDir);
  } catch (error) {
    onError(error);
    return;
  }
  const now = options.now ?? Date.now;
  const patientMs = options.patientMs ?? DEFAULT_PATIENT_MS;
  let crashSignalled = false;
  const signalCrashEvidence = (): void => {
    if (crashSignalled) {
      return;
    }
    crashSignalled = true;
    try {
      options.onCrashEvidence?.();
    } catch (error) {
      onError(error);
    }
  };
  /**
   * The dead siblings this launch owns for the duration of the scan. A bundles-only scan owns those it will take nothing from too,
   * until its uploads settle: a staged bundle in one subtree can cover a marker in another, so a launch that rebuilds incidents
   * waits for its next run for them.
   */
  const claimed: Array<{ sub: string; markers: ReportMarkerStore }> = [];
  for (const id of entries) {
    if (id === options.ownInstanceId || !INSTANCE_DIR.test(id)) {
      continue;
    }
    const sub = join(options.dataDir, id);
    try {
      // Liveness gate: only recover a DEAD sibling. A subtree with no owner.json can't be
      // liveness-checked — leave it (an early-crash dir has no incident, since owner.json is written
      // before any capture); a LIVE owner (pid alive + fresh heartbeat) is never touched.
      //
      // The probe is INSIDE the try because it reads the filesystem and can throw: `readOwner` →
      // `readFileBytes` re-throws every non-ENOENT errno (EACCES on a root-written subtree, EISDIR on a
      // corrupt one), and `pidAlive`'s injectable `kill` is a seam a host can make throw. Outside the
      // try, one such subtree rejected the WHOLE scan — and with the launch's release pass hanging off
      // a `.then()`, a held-back bundle was then delivered on no launch at all.
      const owner = readOwner(join(sub, 'owner.json'));
      if (owner === undefined) {
        continue;
      }
      if (
        !isCleanlyStopped(sub) &&
        !isSiblingDead(
          pidAlive(owner.pid, options.kill),
          readLiveMtimeMs(join(sub, '.live')),
          now(),
          patientMs,
          owner.threadId,
        )
      ) {
        continue;
      }
      // Claim it. Without this, two launches starting together both recover the same dead sibling
      // and both upload every bundle in it. A claim held by another LIVE launch means "leave it alone".
      if (
        !claimSubtree({
          sub,
          dataDir: options.dataDir,
          ownInstanceId: options.ownInstanceId,
          now,
          patientMs,
          ...(options.kill !== undefined ? { kill: options.kill } : {}),
        })
      ) {
        continue;
      }
      const markers = createNodeReportMarkerStore(join(sub, 'incidents'), onError);
      claimed.push({ sub, markers });
      // Taken BEFORE delivery, which retires what it delivers.
      // A bundles-only launch announces only what it takes: a marker it leaves would be announced again by every launch after it.
      if (
        !isCleanlyStopped(sub) &&
        ((options.bundlesOnly !== true && markers.list().length > 0) ||
          createNodeBundleStore(join(sub, 'pending')).list().length > 0)
      ) {
        signalCrashEvidence();
      }
    } catch (error) {
      onError(error); // a failed subtree is left in place to retry on a later launch
    }
  }

  if (claimed.length === 0) {
    return;
  }

  // Recovery double-upload (confirmed on 4 samples — events_count +2 per incident, never +1): a
  // bundle can reach `pending/` and STILL leave its incident's report marker behind — the process can die
  // after the durable put but before the upload settles, and client.ts's submitReport clears the marker
  // only once that upload settles. Replaying `pending/` AND rebuilding the same incident from its marker +
  // chunks reports it twice. `createMarkerAwareBundleReplay` reconciles the two PER INCIDENT, keyed on the
  // report id the durable frame carries: the staged bundle is delivered, its now-redundant marker retired,
  // and that id withheld from the marker leg. A blob whose incident has no pending marker anywhere — its
  // marker was cleared on a non-ok upload, or it predates the id — is replayed exactly as before.
  //
  // The reconciliation is SCAN-WIDE, not per-subtree, because an incident's two halves can end up in
  // DIFFERENT subtrees: a scan handed a durable queue (as `launch()` did before it passed the base pipeline,
  // and such subtrees can still be on disk) re-stages the blob into the RECOVERER's queue while the marker
  // stays behind with the original sibling. When the recoverer dies too, both are dead siblings — one
  // holding the blob, the other the marker — and a per-subtree view sees no conflict in either, so the
  // incident is uploaded twice (byte-identical, and still twice). A union view over every claimed
  // subtree's markers sees the pair, and retires the marker wherever it lives.
  const markerUnion: Pick<ReportMarkerStore, 'list' | 'remove'> = {
    list: () => claimed.flatMap((entry) => entry.markers.list()),
    remove: (reportId: string) => {
      for (const entry of claimed) {
        entry.markers.remove(reportId);
      }
    },
  };
  const replay = createMarkerAwareBundleReplay({
    markers: markerUnion,
    pipeline: options.uploadPipeline,
    onError,
  });
  const expired = { retireMarker: markerUnion.remove, skipReportIds: new Set<string>() };

  try {
    // PASS 1 — every claimed subtree's durable bundle queue. All of them, before any marker leg: an
    // incident owned by a blob in a LATER subtree would otherwise be rebuilt from its marker in an
    // earlier one, and the scan's own directory order would decide whether it duplicated.
    for (const { sub } of claimed) {
      try {
        await drainBundles(
          createNodeBundleStore(join(sub, 'pending')),
          replay.pipeline,
          onError,
          now,
          expired,
        );
      } catch (error) {
        onError(error); // a failed subtree is left in place to retry on a later launch
      }
    }

    // PASS 2 — the marker legs, each withholding every id pass 1 took ownership of.
    for (const { sub, markers } of claimed) {
      try {
        await finishSubtree(
          sub,
          markers,
          new Set([...replay.skipReportIds, ...expired.skipReportIds]),
          options,
          onError,
          signalCrashEvidence,
        );
      } catch (error) {
        onError(error);
      }
    }
  } finally {
    // However the scan ended, including by throwing: a subtree kept for retry must not keep a claim
    // naming a process that is about to exit.
    for (const { sub } of claimed) {
      releaseClaim(sub);
    }
  }
}
