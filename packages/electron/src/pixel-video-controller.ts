// The pixel-video controller — wraps a VideoCaptureSource behind a permission gate and exposes the
// report-time snapshot the bundle assembler pulls. The source is a single VideoCaptureSource; the
// "capturePage + MediaRecorder" combination is composed INTO one source by the adapter (capturePage frames
// → canvas → MediaRecorder → mp4), so the controller stays source-agnostic. `snapshot` is the
// ReportSnapshotSource contract: given the report's wall-clock time, return the buffered `video` entries.

import { type BlackoutGate, byteView, type CaptureDataEntry } from '@bugsee/core';
import { ObjectAssign, ObjectCreate, ObjectGetPrototypeOf } from '@bugsee/util';
import type { VideoCaptureSource } from './video-capture';

export interface PixelVideoControllerOptions {
  /** The (possibly composed) pixel-video source to drive. */
  source: VideoCaptureSource;
  /**
   * macOS Screen-Recording (TCC) permission gate — resolves false → the controller stays inert (own-window
   * `capturePage` needs no permission; `getDisplayMedia` does). Default: always granted.
   */
  hasPermission?: () => boolean | Promise<boolean>;
  /** Sink for a failing report-time snapshot — a missing video must never block the report. */
  onError?: (error: unknown) => void;
  /**
   * The client's blackout gate. While a blackout is in force the controller captures NOTHING: on start it
   * stops the source and CLEARS its buffer (the frames just before the blackout may show the sensitive
   * screen), snapshots yield no video, and a blackout already in force at start keeps the source off.
   * When it ends the source restarts into an empty buffer.
   */
  blackout?: BlackoutGate;
}

export interface PixelVideoController {
  /** Check permission, then start capture (idempotent). */
  start(): Promise<void>;
  /** Whether capture is really running: started, not stopped, and the permission gate said yes. */
  isActive(): boolean;
  stop(): void;
  /** The ReportSnapshotSource: the buffered video as `video` entries (or [] when inert / empty). */
  snapshot(now: number): Promise<CaptureDataEntry[]>;
}

// `ftyp` at bytes 4..8 is the ISO base-media (MP4) signature; WebM/Matroska starts with the EBML magic 1A 45 DF A3.
const FTYP = [0x66, 0x74, 0x79, 0x70];
const EBML = [0x1a, 0x45, 0xdf, 0xa3];
const startsWith = (bytes: Uint8Array, at: number, magic: readonly number[]): boolean =>
  bytes.length >= at + magic.length && magic.every((byte, i) => bytes[at + i] === byte);

/**
 * Why `data` cannot go into the bundle as `video.mp4`, or `undefined` when it is MP4. The manifest names the entry `format: "mp4"`
 * from the file TYPE alone and the worker skips its transcode for an MP4, so bytes that are really WebM must not get through: they
 * would be served as `video/mp4` and not play, with no error anywhere.
 */
function notMp4(data: Uint8Array | undefined): string | undefined {
  if (data === undefined) {
    return 'the payload is not bytes';
  }
  if (startsWith(data, 4, FTYP)) {
    return undefined;
  }
  return startsWith(data, 0, EBML)
    ? 'the container is WebM'
    : 'the container is not MP4 (no ftyp box)';
}

/** Build the permission-gated pixel-video controller over a single capture source. */
export function createPixelVideoController(
  options: PixelVideoControllerOptions,
): PixelVideoController {
  let active = false;
  // Bumped by every start() and every stop(). A start() whose permission check was still pending when
  // either happened is stale: it must not start the source (a stop() during the await would otherwise
  // be followed by capture nobody can stop any more).
  let generation = 0;
  // Bumped at every blackout start: a snapshot that was in flight across one is discarded.
  let blackoutEpoch = 0;
  let offBlackout: (() => void) | undefined;

  // The host's sink is arbitrary code: a throwing sink must never skip a `clear()` (pre-blackout frames would
  // stay buffered), reject `start()`, or escape into the blackout gate's dispatch.
  const report = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {
      // swallowed on purpose: there is nowhere left to report to
    }
  };
  const guarded = (fn: () => void): void => {
    try {
      fn();
    } catch (error) {
      report(error);
    }
  };

  // Subscribed only while `active` (start() .. stop()), so every call here concerns a running controller.
  const onBlackout = (blackedOut: boolean): void => {
    if (blackedOut) {
      blackoutEpoch += 1;
      // Independent guards (each swallows a throwing source AND a throwing sink): a failing stop must not skip the
      // clear, or the pre-blackout frames stay buffered.
      guarded(() => options.source.stop());
      guarded(() => options.source.clear());
    } else {
      guarded(() => options.source.start());
    }
  };

  return {
    async start(): Promise<void> {
      if (active) {
        return; // idempotent
      }
      // Robust: a throwing permission seam or source.start must never reject (the call is floated at launch —
      // an unhandled rejection would destabilize the host). Route to onError and stay inert.
      const mine = ++generation;
      try {
        const granted = (await options.hasPermission?.()) ?? true;
        if (!granted || mine !== generation) {
          return; // no permission, or stopped / superseded meanwhile → stay inert
        }
        active = true;
        // The gate is read in the same synchronous step as the subscription, so no change can slip between.
        offBlackout = options.blackout?.onChange(onBlackout);
        if (options.blackout?.isActive() !== true) {
          options.source.start();
        }
      } catch (error) {
        active = false; // roll back — never a half-started state
        offBlackout?.();
        offBlackout = undefined;
        report(error);
      }
    },
    isActive: () => active,
    stop(): void {
      generation += 1; // also cancels a start() still awaiting its permission
      if (!active) {
        return;
      }
      active = false;
      offBlackout?.();
      offBlackout = undefined;
      // Robust: a throwing source.stop must not break the client shutdown cascade (launchMain calls this
      // before the real client.stop). Route to onError and continue.
      guarded(() => options.source.stop());
    },
    async snapshot(now: number): Promise<CaptureDataEntry[]> {
      if (!active || options.blackout?.isActive() === true) {
        return [];
      }
      const epoch = blackoutEpoch;
      try {
        const produced = await options.source.snapshot(now);
        // Only MP4 leaves: a `video` entry that is anything else (a host `encode` or MediaRecorder that still yields WebM) is dropped and
        // reported, so the bundle still builds and is never mislabelled. Checked here, not in the encoder, which the assembler does not guard.
        // The bytes are the HOST encoder's (round 20): taken through the intrinsic getters (`byteView`, a plain view of the same memory,
        // no copy), never the payload's own `length`; a payload that only claims to be a Uint8Array is not bytes.
        const entries: CaptureDataEntry[] = [];
        for (const entry of produced) {
          if (entry.type !== 'video') {
            entries.push(entry);
            continue;
          }
          const bytes = byteView(entry.data);
          const why = notMp4(bytes);
          if (why !== undefined) {
            report(new Error(`pixel video dropped: ${why}; the SDK ships video.mp4 (H.264) only`));
            continue;
          }
          // A copy of the entry (its lane, the display it was read from, kept) holding the view; the source's own entry is untouched.
          entries.push(
            ObjectAssign(
              ObjectCreate(ObjectGetPrototypeOf(entry) as object) as CaptureDataEntry,
              entry,
              {
                data: bytes,
              },
            ),
          );
        }
        // A blackout began while the source was encoding: its result may hold pre-blackout frames.
        return epoch === blackoutEpoch && options.blackout?.isActive() !== true ? entries : [];
      } catch (error) {
        report(error);
        return [];
      }
    },
  };
}

/**
 * The `video` file encoder: the source already produced encoded container bytes, so the common single-entry
 * case is verbatim. Multiple `video` entries (belt-and-braces — there is only one `video.mp4`) are
 * concatenated.
 */
export function encodePixelVideo(payloads: readonly unknown[]): Uint8Array {
  const parts = payloads as readonly Uint8Array[];
  if (parts.length === 1) {
    return parts[0] as Uint8Array;
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}
