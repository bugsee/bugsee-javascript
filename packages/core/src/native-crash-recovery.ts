import type { AttributeValue } from '@bugsee/types';
import { sha256Hex } from '@bugsee/util';
import type { BundleAssemblyContext } from './bundle-assembler';
import { defaultEntryFactory } from './capture-data-entry';
import type { ChunkBackend, FrozenPart } from './chunk-backend';
import type { CaptureEntryFactory } from './contracts';
import type { NativeCrashJson } from './crash';
import { assembleFromSnapshot, enqueueOwningBody } from './recovered-bundle';
import { createReportingRequest } from './reporting';
import { isUploadSettled, type UploadPipeline } from './transport';

// Native-crash recovery (session-stitched harvest-and-bundle).
// A native crash (Electron/Crashpad, V8 or native-addon segfault) kills the process INSTANTLY, so no JS
// detection handler runs and there is NO ReportMarker (those are written by the JS-side incident submit).
// `recoverReports` only rebuilds ALREADY-detected incidents, so it cannot see a native crash. Instead, at
// launch the SDK persists a CrashpadSessionMarker linking the Crashpad dump dir → this generation + session;
// on the NEXT launch, when a DEAD sibling subtree is processed, its marker lets us harvest the pending
// `.dmp`s and SYNTHESIZE a crash report for each — a native `crash.json` + the `.dmp` attachment, stitched to
// that session's preserved capture (the drained generation chunks) → assembled + uploaded through the live
// pipeline. Pure over injected ports (the Crashpad-dir read is the NativeCrashSource seam supplied by
// @bugsee/electron); best-effort — every failure routes to onError and the function never throws into launch.

/** Links a launch's Crashpad dump directory to its capture generation + session (persisted at start). */
export interface CrashpadSessionMarker {
  /** The capture generation whose preserved chunks back the crashed session (drained into the bundle). */
  readonly generation: number;
  /** The crashed session id — the seam matches dumps to this session (Crashpad `extra.session_id`). */
  readonly sessionId: string;
  /** The Crashpad database directory the `.dmp`s land in. */
  readonly dumpDir: string;
  /** Global attributes as of launch (Environment.getAllAttributes()) — stamped onto the recovered bundle. */
  readonly attributes: Record<string, AttributeValue>;
  /** Global user identifier as of launch — becomes the recovered report's `email`. */
  readonly userIdentifier: string | null;
}

/**
 * One harvested native-crash dump: the `.dmp` filename + its bytes. The name MUST be unique per crash and stable for the dump's life
 * (Crashpad's report UUID): it is what the report's `idempotency_key` is derived from, so a source that reuses a name makes the
 * collector drop the second crash as a repeat of the first.
 */
export interface HarvestedDump {
  readonly name: string;
  readonly data: Uint8Array;
}

/**
 * A harvest result. `incomplete` is set by a source that could NOT read a dump it found because of a
 * TRANSIENT failure (e.g. locked by a writer; a pruned or permanently unreadable dump is NOT flagged): the readable dumps are still processed, but the session is NOT complete, so its marker
 * and capture subtree are kept until a later launch can resolve the unread ones.
 */
export type HarvestedDumps = HarvestedDump[] & {
  readonly incomplete?: boolean;
  /**
   * Names of dumps that EXIST but are not final yet (a writer still owns them): not returned, so never
   * bundled or claimed. Recovery treats a non-empty list as incomplete (the marker is kept, so a later
   * launch bundles them once settled); the live handler counts them as pre-existing (never "new").
   */
  readonly withheld?: readonly string[];
};

/** Reads pending native-crash dumps for a crashed session (the Crashpad-dir seam; @bugsee/electron supplies
 *  the real impl). Fully unit-testable with a fake. */
export interface NativeCrashSource {
  /** Pending dumps belonging to the marker's session (matched by the seam, e.g. via `extra.session_id`). */
  harvest(marker: CrashpadSessionMarker): Promise<HarvestedDumps> | HarvestedDumps;
  /** Drop a harvested dump once its bundle has SETTLED — delivered, or permanently refused (so it is
   *  never re-uploaded). */
  claim(marker: CrashpadSessionMarker, name: string): void;
}

export interface RecoverNativeCrashesOptions {
  /** The chunk backend (over the SAME medium as the crashed store) used to read the crashed generation. */
  backend: Pick<ChunkBackend, 'listParts' | 'snapshot'>;
  /** The crashed launch's session marker (generation + session + dump dir + incident-time global state). */
  marker: CrashpadSessionMarker;
  /** The Crashpad-dir seam that harvests + claims pending dumps. */
  source: NativeCrashSource;
  /** Base assembly context (appToken + environment + clock); the marker supplies attributes + user. */
  context: () => Omit<BundleAssemblyContext, 'attributes' | 'userIdentifier'>;
  /**
   * The upload pipeline recovered bundles are enqueued through: the BASE pipeline, never a durable queue,
   * which would stage a copy while the unclaimed dump is harvested again on the next launch.
   */
  uploadPipeline: Pick<UploadPipeline, 'enqueue'>;
  /** Entry factory for reifying stored records. Default defaultEntryFactory. */
  entryFactory?: CaptureEntryFactory;
  /** Report-id generator (deterministic in tests). */
  generateId?: () => string;
  /** Failure sink. Default no-op. */
  onError?: (error: unknown) => void;
}

/** The outcome of a native-crash recovery pass over one dead session. */
export interface NativeCrashRecoveryResult {
  /** How many pending dumps the session yielded. */
  readonly harvested: number;
  /**
   * How many were assembled and SETTLED (and therefore claimed) — delivered, or permanently refused by
   * the collector. The same rule the live durable pipeline and both other recovery legs apply
   * ({@link isUploadSettled}); this leg is the fourth, and it once gated on `ok` alone.
   */
  readonly settled: number;
  /**
   * True when the session is FULLY processed and its marker may be cleared: either no dumps existed
   * (nothing to recover) or every harvested dump settled. False on any infrastructure failure or a
   * partial one — the caller then KEEPS the marker so a later launch retries.
   */
  readonly complete: boolean;
}

/**
 * The collector's `idempotency_key` for ONE native crash (#715; spec bugsee/specs#117: 1-64 of `[A-Za-z0-9._:-]`).
 *
 * Derived, not stored: it is `nc-` + the first 160 bits of SHA-256 over the dump's file name. That name is Crashpad's own report UUID:
 * unique per crash across the whole database and fixed for the file's life. So every retry, and a recovery that runs twice (a crash
 * mid-upload, two processes), derives the SAME key with no extra write that could itself be lost, while two crashes never share one.
 * It deliberately does NOT include the session id: the Electron source attributes every pending dump to whichever dead sibling's
 * marker asks (native-crash-source.ts), so the same dump can be harvested under several markers and must keep ONE key. The hash
 * (always 43 characters: `nc-` + 40 hex) keeps an arbitrary seam-supplied name inside the spec's charset and length without an escaping scheme
 * that could collide. Where no digest exists (WebCrypto absent, unflagged Node 18) it answers `undefined`: the report then goes
 * without a key, as before, rather than with a guessable one.
 *
 * One derivation for the recovery AND a live report that holds the same dump (#731); never restate it.
 * @internal
 */
export async function nativeCrashKey(dumpName: string): Promise<string | undefined> {
  try {
    return `nc-${(await sha256Hex(dumpName)).slice(0, 40)}`;
  } catch {
    return undefined;
  }
}

export async function recoverNativeCrashes(
  options: RecoverNativeCrashesOptions,
): Promise<NativeCrashRecoveryResult> {
  const onError = options.onError ?? ((): void => {});
  const entryFactory = options.entryFactory ?? defaultEntryFactory;
  const { backend, marker, source, uploadPipeline } = options;
  let harvested = 0;
  let settled = 0;
  let incomplete = false;

  try {
    const dumps = await source.harvest(marker);
    harvested = dumps.length;
    incomplete = dumps.incomplete === true || (dumps.withheld?.length ?? 0) > 0;
    // No native crash this session (clean exit / non-native death) — nothing to recover, marker clearable
    // (unless a dump could not even be read: then it is not known that there is nothing to recover).
    if (dumps.length === 0) {
      return { harvested, settled, complete: !incomplete };
    }

    const base = options.context();
    // The crashed generation's capture is streamed through a snapshot per dump (every dump of this session shares the
    // same recording), so nothing of it is held between dumps.
    const parts = await backend.listParts(marker.generation);
    const frozen: FrozenPart[] = parts.map((part) => ({
      ref: { generation: marker.generation, number: part.number },
      count: Number.MAX_SAFE_INTEGER, // recover the whole part
      ...(part.lane !== undefined ? { lane: part.lane } : {}),
    }));

    for (const dump of dumps) {
      try {
        const crash: NativeCrashJson = {
          exception_type: 'native',
          ndkCrash: true,
          minidumpFile: dump.name,
        };
        const request = createReportingRequest(
          {
            source: { type: 'crash', mechanism: 'uncaught', origin: 'crashpad' },
            type: 'crash',
            summary: 'Native crash',
            crash,
            attachments: [{ name: dump.name, data: dump.data }],
          },
          options.generateId,
        );
        const idempotencyKey = await nativeCrashKey(dump.name);
        const bundle = await assembleFromSnapshot(request, backend.snapshot(frozen), entryFactory, {
          ...base,
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
          onError: base.onError ?? onError,
          attributes: marker.attributes,
          userIdentifier: marker.userIdentifier,
        });
        const result = await enqueueOwningBody(uploadPipeline, bundle);
        if (isUploadSettled(result)) {
          // Delivered, or PERMANENTLY REFUSED — settled either way, so the dump is claimed and the
          // session's marker becomes clearable. Gating on `ok` alone (as this leg used to) meant a
          // refused bundle kept the marker, kept `nativePending`, held the whole dead subtree, and had
          // the SAME dump re-harvested and re-uploaded under a FRESH request id on every launch for
          // the life of the installation. A RETRYABLE failure still leaves it unclaimed.
          source.claim(marker, dump.name);
          settled += 1;
        }
      } catch (error) {
        onError(error);
      }
    }
  } catch (error) {
    // Harvest / listParts / snapshot failure: keep the marker (complete stays false) so a launch retries.
    onError(error);
    return { harvested, settled, complete: false };
  }

  return { harvested, settled, complete: settled === harvested && !incomplete };
}
