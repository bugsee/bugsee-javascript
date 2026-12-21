// launchRenderer — the Electron renderer entry. Runs @bugsee/browser's full capture pipeline, but swaps its
// CaptureStore for the streaming renderer store so every entry flows UP to the main process instead of
// buffering + uploading locally (the main process owns the session/bundle). It also completes the
// handshake — sends `hello` up (prompting the owner's `session` reply) and subscribes to main→renderer
// control (pause/resume drop/restore the UP stream while backgrounded; flush/stop forward to the client).
// Call it from renderer code:
//
//   import { launchRenderer } from '@bugsee/electron/renderer';
//   await launchRenderer(appToken, {});           // replay is ON by default and rides the same stream;
//                                                // pass `replay: false` to opt out

import { type Bugsee, type BugseeLaunchOptions, launchCore } from '@bugsee/browser';
import { createTraceSuppression } from '@bugsee/capture';
import {
  asInternalClient,
  BlackoutToken,
  createDisabledClientForMissingToken,
  getCarrierBlackout,
  LifecycleEvents,
  resolveFailOnBoolean,
} from '@bugsee/core';
import { readCallerOptions, withGuardedOnError } from '@bugsee/util';
import type { BugseeElectronBridge } from './preload-bridge';
import { encodeHello } from './protocol';
import { createElectronRendererCaptureStore } from './renderer-capture-store';
import { createRendererControlHandler } from './renderer-control';
import { createElectronRendererReportPipeline } from './renderer-report-pipeline';
import {
  ELECTRON_PER_WINDOW_TRACES,
  ELECTRON_RENDERER_HOST_OWNED_TRACES,
  ELECTRON_RENDERER_NEVER_WRITES,
} from './trace-tables';

/** The browser `launchCore` shape, injectable for tests. */
type BrowserLaunch = typeof launchCore;

export interface LaunchRendererOptions extends BugseeLaunchOptions {
  /** The capture sink to the main process. Default: the preload-exposed `__bugseeElectron.post`. */
  post?: (raw: string) => void;
  /** The renderer↔main bridge. Default: the preload-exposed `__bugseeElectron` (lazily resolved). */
  bridge?: BugseeElectronBridge;
  /** Called with the owner's session id once the handshake completes. */
  onSessionId?: (sessionId: string) => void;
  /** Test seam: the browser launch fn (default @bugsee/browser `launchCore`). */
  launch?: BrowserLaunch;
}

type MaybeBridge = Partial<BugseeElectronBridge> | undefined;

function readBridge(): MaybeBridge {
  return (globalThis as unknown as { __bugseeElectron?: MaybeBridge }).__bugseeElectron;
}

/** Resolve the default renderer→main sink: the preload-exposed `__bugseeElectron.post`, re-resolved per post
 *  (the preload may attach after this script runs). A no-op until the bridge is present. */
export function resolveRendererPost(): (raw: string) => void {
  return (raw: string): void => {
    readBridge()?.post?.(raw);
  };
}

/** Resolve the default renderer↔main bridge — each method re-resolves `__bugseeElectron` per call (late-attach
 *  safe) and is a no-op until the bridge is present, so launch never throws if the preload isn't ready. */
export function resolveRendererBridge(): BugseeElectronBridge {
  return {
    post(raw: string): void {
      readBridge()?.post?.(raw);
    },
    sendHello(raw: string): void {
      readBridge()?.sendHello?.(raw);
    },
    // biome-ignore lint/suspicious/noConfusingVoidType: mirrors the bridge contract: an older bridge returns nothing
    onControl(handler: (raw: string) => void): void | (() => void) {
      return readBridge()?.onControl?.(handler);
    },
  };
}

// One renderer instance per page. A page can run this entry twice (hot module reload, a second bundle):
// two instances would register two competing three-flag blackout handlers over ONE shared blackout state and
// two control subscriptions. The slot is on `globalThis` (a reloaded module has fresh module variables) and holds
// the in-flight/finished launch plus, once known, its client so a client main has STOPPED is not handed back.
const RENDERER_SLOT = Symbol.for('bugsee.electron.renderer');
interface RendererSlot {
  readonly launch: Promise<Bugsee>;
  client?: Bugsee;
  /** Retires this instance's control subscription (set once launched). */
  dispose?: () => void;
}

/**
 * Launch Bugsee in an Electron renderer: capture streams to the main process; main bundles + uploads.
 *
 * Calling it again while this page's client is live (or still launching) is a NO-OP that returns that client; the
 * repeat call's options are ignored. After main has stopped the client a new call launches a fresh one.
 */
export function launchRenderer(
  appToken: string,
  rawOptions: LaunchRendererOptions = {},
): Promise<Bugsee> {
  // The application's onError, made safe ONCE: every part of the SDK it is handed to then calls a sink whose throw or rejection is
  // contained, never a raw one.
  // Read ONCE, guarded (review round 19, item 6): `null`, a revoked Proxy or a throwing getter is ignored (what cannot be read is told
  // to `onError`), never thrown out of launchRenderer.
  const options = withGuardedOnError(
    readCallerOptions<LaunchRendererOptions>('launchRenderer', rawOptions),
  );
  const page = globalThis as unknown as Record<symbol, RendererSlot | undefined>;
  const existing = page[RENDERER_SLOT];
  if (existing !== undefined && (existing.client === undefined || existing.client.isLaunched())) {
    return existing.launch;
  }
  // A missing / empty / non-string token: report once and return a disabled client WITHOUT wiring the stream, the control
  // channel or the hello — a renderer that can never contribute must not announce itself to main. (A live renderer was
  // handled above, so a repeat call with a bad token still returns the running client.)
  const disabled = createDisabledClientForMissingToken(appToken, options);
  if (disabled !== undefined) {
    return Promise.resolve({ ...disabled, showReportDialog: async () => null });
  }
  // A re-run replaces a client main has stopped: retire its control subscription first, so a reply meant for the
  // NEW session cannot also run the old handler (double onSessionId / BlackoutStarted).
  existing?.dispose?.();
  const slot: RendererSlot = {
    launch: undefined as unknown as Promise<Bugsee>,
  };
  (slot as { launch: Promise<Bugsee> }).launch = launchRendererOnce(appToken, options, slot);
  page[RENDERER_SLOT] = slot;
  slot.launch.then(
    (client) => {
      slot.client = client;
    },
    () => {
      // Only a launch that has not produced a client can fail, and such a slot is never replaced.
      delete page[RENDERER_SLOT];
    },
  );
  return slot.launch;
}

async function launchRendererOnce(
  appToken: string,
  options: LaunchRendererOptions,
  slot: RendererSlot,
): Promise<Bugsee> {
  const { post, bridge, onSessionId, launch, ...browserOptions } = options;
  const resolved = bridge ?? resolveRendererBridge();

  // Mutable pause flag flipped by main→renderer control (backgrounding). While paused the streaming store
  // drops entries — the UP stream stops — but incidents still report via the separate report path.
  let paused = false;
  // Flipped by the main→renderer `session` control reply: until then there is no converged session id.
  let handshaken = false;
  const captureStore = createElectronRendererCaptureStore({
    post: post ?? ((raw: string): void => resolved.post(raw)),
    paused: () => paused,
  });
  // Incidents are FORWARDED to main, never uploaded here: this renderer's capture lives in the main store,
  // so a locally-assembled bundle would be empty and land under a foreign session id.
  // `handshaken` gates delivery — before the session handshake there is
  // no main session to attribute an incident to, so the pipeline HOLDS the incident until the handshake
  // (flushed in `onSession`), and only fails it if the handshake never comes (timeout + onError). A caller cannot override this: ours is spread AFTER the caller's options, so an override —
  // which would silently restore the broken local-upload path — is simply ignored. (An earlier version also
  // destructured the caller's value away; that was redundant, and a mutation proved it: removing the strip
  // changed nothing, because the ordering already decides.)
  const triggerPipeline = createElectronRendererReportPipeline({
    post: post ?? ((raw: string): void => resolved.post(raw)),
    canDeliver: () => handshaken,
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
  });
  const carriedBlackout = getCarrierBlackout(browserOptions.carrier ?? globalThis);
  // The trace names main writes (so this renderer must not): a LIVE set the browser launch's trace provider consults for
  // every value. It starts as the built-in table (fail closed: nothing main owns leaks before the handshake) and the
  // handshake reply REPLACES it with what main actually declares.
  // A second layer holds the PER-WINDOW names while this window is not the key window (spec "Several windows in one
  // session"): fail closed again, so a window writes none of them until the handshake says it is the key one; a held
  // value (`url`, ...) it saw meanwhile is re-recorded by the provider at that moment.
  const hostOwned = createTraceSuppression({
    host: ELECTRON_RENDERER_HOST_OWNED_TRACES,
    window: ELECTRON_PER_WINDOW_TRACES,
  });
  // The browser launch hands over a function that restarts the replay recorder (a fresh full snapshot). Main sends `checkout`
  // when its store shed every replay base under the byte cap: this renderer's own store has no cap to hit, the cap is main's.
  let restartReplay: (() => void) | undefined;
  const { client } = await (launch ?? launchCore)(appToken, {
    ...browserOptions,
    captureStore,
    // After the caller's options: the control channel is the only thing that may restart the recorder from outside.
    onReplayRestart: (restart: () => void): void => {
      restartReplay = restart;
    },
    // Main writes the `displays` trace (the full list), the `capture` trace (blackout is session-wide, and pixel video is
    // main's), `thermal_state` (macOS) and its own V8 heap as `ram_js_heap_*`; a renderer must not write a second one into the same session.
    // After the caller's options: it is not the caller's to switch back on.
    hostOwnedTraces: hostOwned,
    // AFTER the caller's options, deliberately — see above.
    triggerPipeline,
    // Born dark, released by the handshake. Main owns the blackout: until this renderer has heard the
    // session reply it cannot know whether main is blacked out, and everything captured in that window
    // (replay's opening snapshot, input) would already be in the session. Also after the caller's options:
    // a caller must not be able to switch the fail-closed start off. A SILENT hold (no lifecycle event):
    // it is bookkeeping, not a blackout the application asked for. The caller's own `startInBlackout`
    // passes through untouched in `browserOptions`.
    holdBlackout: true,
    // A renderer's reports are assembled by main (the browser launch's own report-time sources never run here), so a profile
    // sampled in the renderer could never reach a bundle: keep the sampler off instead of burning CPU for nothing.
    profiling: false,
  } as never);

  // THREE separate reasons to be dark, and the renderer is dark while ANY is set:
  //   - `hold`     the launch hold, released ONLY by the session handshake;
  //   - `mainDark` main's blackout (blackout-start/end, and the handshake's `bo`);
  //   - `appDark`  this renderer's own app calling startBlackout()/endBlackout() (or startInBlackout).
  // One boolean could not tell them apart: a bo:false reply ended a blackout the app had just started, and
  // main's blackout-end ended the app's.
  let hold = true;
  let mainDark = false;
  // Same rule as the browser launch: the safe side is dark, so any value but boolean `false` is dark. A
  // blackout CARRIED over from a previous client (a re-run after main stopped this page's client) is the app's to
  // lift too: the new client starts in that state and the handshake must not end it.
  let appDark =
    resolveFailOnBoolean(
      (browserOptions as { startInBlackout?: unknown }).startInBlackout,
      false,
    ) || carriedBlackout;
  // What the application has been TOLD (BlackoutStarted/Ended): main's or the app's blackout, never the hold.
  let announced = appDark; // the browser launch announced a startInBlackout itself
  // A stop (the app's, or main's control `stop`) must not wait out the handshake timeout on held incidents:
  // the core drains pending reports before it stops.
  const coreStop = client.stop.bind(client);
  client.stop = (...args: Parameters<Bugsee['stop']>): ReturnType<Bugsee['stop']> => {
    triggerPipeline.abandon();
    return coreStop(...args);
  };
  const blackoutState = client.getService(BlackoutToken);
  const apply = (): void => {
    // Every transition here is silent: this function alone decides which ones the application hears about.
    if (hold || mainDark || appDark) {
      blackoutState.start({ silent: true });
    } else {
      blackoutState.end({ silent: true });
    }
    const visible = mainDark || appDark;
    if (visible !== announced) {
      announced = visible;
      asInternalClient(client).emitLifecycleEvent(
        visible ? LifecycleEvents.BlackoutStarted : LifecycleEvents.BlackoutEnded,
      );
    }
  };
  // The application's own calls land on the app flag, not on the shared state, WHILE this client is launched.
  // A client that is not launched (stopped, or replaced by a re-run) is not the owner of the process
  // blackout, so its calls go to the CORE methods, which know the rules: a stale `startBlackout()` is forwarded
  // to the current client (fail closed), a stale `endBlackout()` is refused and reported, and an owner that is
  // merely stopped may lift a carried blackout.
  const coreStartBlackout = client.startBlackout.bind(client);
  const coreEndBlackout = client.endBlackout.bind(client);
  client.startBlackout = (): void => {
    if (client.isLaunched()) {
      appDark = true;
      apply();
    } else {
      coreStartBlackout();
    }
  };
  client.endBlackout = (): void => {
    if (client.isLaunched()) {
      appDark = false;
      apply();
    } else {
      hold = false;
      appDark = false;
      coreEndBlackout();
    }
  };
  // Control traffic reaches EVERY handler ever subscribed on this page (an old bridge cannot unsubscribe), so a
  // handler only acts while ITS client is launched: a stopped client's handler is inert.
  const live = (): boolean => client.isLaunched();

  // Wire main→renderer control, then announce ourselves so the main assigns the session id.
  const unsubscribe = resolved.onControl(
    createRendererControlHandler({
      setPaused: (p: boolean): void => {
        if (live()) {
          paused = p;
        }
      },
      stop: (): void => {
        if (live()) {
          void client.stop();
        }
      },
      flush: (): void => {
        if (live()) {
          void client.flush();
        }
      },
      onCheckout: (): void => {
        if (live()) {
          restartReplay?.();
        }
      },
      // main's declaration of the trace names it owns (the session reply carries it): applied before the hold opens
      onHostOwned: (names: readonly string[]): void => {
        if (live()) {
          // main's declaration REPLACES the heap part, but a renderer never writes displays/capture/thermal_state, whatever main declares
          hostOwned.setLayer('host', [...ELECTRON_RENDERER_NEVER_WRITES, ...names]);
        }
      },
      // the key-window rule: the session reply, then main's `window-key` whenever this window gains or loses the key
      onKeyWindow: (isKey: boolean): void => {
        if (live()) {
          hostOwned.setLayer('window', isKey ? [] : ELECTRON_PER_WINDOW_TRACES);
        }
      },
      onSession: (id: string): void => {
        if (!live()) {
          return;
        }
        handshaken = true;
        // The handshake, and only the handshake, releases the launch hold (the reply's blackout state was
        // applied just before this, so a dark owner keeps the renderer dark with no gap).
        hold = false;
        apply();
        // Incidents reported before this reply were held; main has a session to attribute them to now.
        triggerPipeline.flush();
        onSessionId?.(id);
      },
      // The owner's blackout (broadcast, and carried by the session reply): applied through the same state
      // service `client.startBlackout()` drives, so every visual/interaction provider follows it.
      onBlackout: (active: boolean): void => {
        if (live()) {
          mainDark = active;
          apply();
        }
      },
    }),
  );
  if (typeof unsubscribe === 'function') {
    slot.dispose = unsubscribe;
  }
  resolved.sendHello(encodeHello());

  return client;
}
