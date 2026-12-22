// @bugsee/replay-canvas — the opt-in canvas-replay add-on's option resolver. rrweb 2.1.0 records
// <canvas> content by OPTIONS alone (`recordCanvas` + `sampling.canvas` fps + `dataURLOptions`) — the canvas
// recorder is already inside the fork's `record` bundle — so this package is a small, PURE options-builder:
// it resolves friendly canvas options into the `CanvasRecordConfig` seam that @bugsee/replay spreads into
// rrweb `record()`. No rrweb import, no DOM.
import type { CanvasRecordConfig } from '@bugsee/replay';

/** Friendly, cheap-by-default canvas-recording options. */
export interface CanvasReplayOptions {
  /** Canvas capture rate: a number = snapshot frames-per-second (default 2; clamped to [1, 60], rounded to a
   *  whole frame); `'all'` = record EVERY canvas draw call (full fidelity for animation/WebGL, heavier). */
  fps?: number | 'all';
  /** Snapshot image quality 0..1. Default 0.6; clamped to [0, 1]. */
  quality?: number;
  /** Snapshot image encoding. Default 'image/webp' (smaller); 'image/jpeg' for broader support. */
  imageType?: 'image/webp' | 'image/jpeg';
  /**
   * For a page that enforces Trusted Types (`require-trusted-types-for 'script'`) AND restricts policy names with a `trusted-types`
   * allowlist that does not include `bugsee-rrweb`: your own Trusted Types policy (anything with `createScriptURL(url)`) or a
   * `(url) => TrustedScriptURL` function. The snapshot worker's own `blob:`/`data:` URL (never anything else) is passed through it.
   * Not needed otherwise: the recorder creates one private policy, `bugsee-rrweb`, on its own (add that name to your allowlist).
   * Only the snapshot mode (`fps` not `'all'`) builds a worker. Anything that is neither a function nor such an object is ignored.
   */
  trustedTypesPolicy?: CanvasWorkerPolicy;
}

/** A Trusted Types policy (an object with `createScriptURL`) or a function from the worker URL to a `TrustedScriptURL`. */
export type CanvasWorkerPolicy =
  | { createScriptURL(url: string): unknown }
  | ((url: string) => unknown);

/** Only a function or an object with a `createScriptURL` function is a policy; anything else is dropped (never thrown on). */
function resolvePolicy(policy: unknown): CanvasWorkerPolicy | undefined {
  if (typeof policy === 'function') return policy as CanvasWorkerPolicy;
  if (
    typeof policy === 'object' &&
    policy !== null &&
    typeof (policy as { createScriptURL?: unknown }).createScriptURL === 'function'
  ) {
    return policy as CanvasWorkerPolicy;
  }
  return undefined;
}

const DEFAULT_FPS = 2;
const DEFAULT_QUALITY = 0.6;
const DEFAULT_IMAGE_TYPE = 'image/webp';

/** Clamp fps to a prod-safe [1, 60] whole-frame rate; missing / non-finite → the cheap default. */
function resolveFps(fps: number | undefined): number {
  if (fps === undefined || !Number.isFinite(fps)) {
    return DEFAULT_FPS;
  }
  return Math.min(60, Math.max(1, Math.round(fps)));
}

/** Clamp quality to [0, 1]; missing / non-finite → the default. */
function resolveQuality(quality: number | undefined): number {
  if (quality === undefined || !Number.isFinite(quality)) {
    return DEFAULT_QUALITY;
  }
  return Math.min(1, Math.max(0, quality));
}

/** Only the two supported encodings; anything else (incl. an out-of-contract value) → the webp default. */
function resolveImageType(imageType: string | undefined): 'image/webp' | 'image/jpeg' {
  return imageType === 'image/jpeg' ? 'image/jpeg' : DEFAULT_IMAGE_TYPE;
}

/** Resolve rrweb's `sampling.canvas`: `'all'` records every draw call (full fidelity); otherwise the
 *  snapshot fps (clamped). */
function resolveSamplingCanvas(fps: number | 'all' | undefined): 'all' | number {
  return fps === 'all' ? 'all' : resolveFps(fps);
}

/**
 * Resolve friendly {@link CanvasReplayOptions} into the {@link CanvasRecordConfig} seam consumed by
 * `@bugsee/replay` (spread into the rrweb `record()` call). Pure; cheap defaults; every value clamped.
 */
export function createCanvasRecordConfig(options: CanvasReplayOptions = {}): CanvasRecordConfig {
  const workerScriptURLPolicy = resolvePolicy(options.trustedTypesPolicy);
  return {
    recordCanvas: true,
    sampling: { canvas: resolveSamplingCanvas(options.fps) },
    dataURLOptions: {
      type: resolveImageType(options.imageType),
      quality: resolveQuality(options.quality),
    },
    ...(workerScriptURLPolicy !== undefined ? { workerScriptURLPolicy } : {}),
  };
}
