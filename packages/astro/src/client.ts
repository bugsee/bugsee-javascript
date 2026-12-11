// @bugsee/astro — client (browser) composition. Island-framework-AGNOSTIC: this only launches the browser
// SDK (DOM/console/network capture + web-vitals); for component-level errors the user adds the matching
// island adapter (`@bugsee/react`/`vue`/`svelte`/`solid`/`preact`) themselves (mirrors how Astro users add
// a UI renderer). The Integration injects `injectScript('page', "import { registerClient } … registerClient(…)")`.
//
// Browser-only → behind the `@bugsee/astro/client` subpath, never the portable `.`/`./middleware` entries.
import {
  type Bugsee,
  type BugseeLaunchOptionsWithPerformance,
  launch,
  relaunch as umbrellaRelaunch,
} from '@bugsee/bugsee';
import {
  clientBeingRelaunched,
  getCarrier,
  getCarrierClient,
  getCarrierPendingLaunch,
  readCallerOptions,
  relaunchHost,
} from '@bugsee/core';
import {
  flushQueuedAstroHydrationErrors,
  holdAstroHydrationWindow,
  listenForAstroHydrationErrors,
  stopListeningForAstroHydrationErrors,
  updateAstroHydrationOptions,
} from './hydration';

/** Options for the Astro client (browser) composition — the batteries-included browser umbrella options. */
export interface AstroClientOptions extends BugseeLaunchOptionsWithPerformance {}

type HydrationInput =
  | {
      onError?: (error: unknown) => void;
      carrier?: object;
      document?: Document;
      window?: unknown;
    }
  | undefined;

// The page document the launch itself uses: an explicit `document`, else the bound window's. Undefined when neither yields one, which
// keeps the listener's default (`globalThis.document`). A hostile `window.document` getter (a sandboxed frame) counts as none.
function launchDocument(document: Document | undefined, win: unknown): Document | undefined {
  if (document !== undefined) {
    return document;
  }
  try {
    return (win as { document?: Document } | undefined)?.document;
  } catch {
    return undefined;
  }
}

type Remembered = {
  document?: Document;
  window?: unknown;
  onError?: (e: unknown) => void;
  carrier?: object;
};

// The launch still in flight. Every call waits for it first, as core's `relaunchWith` does: only then is it known whether a client is live
// (the carrier is set at the END of a launch) and what the last launch recorded.
let inFlight: Promise<unknown> = Promise.resolve();
// The document each carrier host's last launch listened on (core's state is per host), so a launch that moves to another document can stop
// listening on the old one, unless another host still uses it.
const activeTargets = new Map<object, EventTarget>();

// Another host's client is already on this document, so its listener serves that client until this launch has actually succeeded.
function usedByOther(target: EventTarget, host: object): boolean {
  for (const [other, used] of activeTargets) {
    if (other !== host && used === target) {
      return true;
    }
  }
  return false;
}

function release(target: EventTarget): void {
  for (const used of activeTargets.values()) {
    if (used === target) {
      return; // another carrier's client is still on this document
    }
  }
  stopListeningForAstroHydrationErrors(target);
}

// What core recorded for the last SUCCESSFUL launch on `host` (`setCarrierLastLaunch`: the kept options, `undefined` ones dropped). This
// is the very state `relaunchWith` merges from, so Astro cannot disagree with core, whichever entry point made that launch. `document` and
// `window` stay RAW: which one the launch uses is decided by precedence, so a relaunch that adds only a window must not displace a kept
// explicit document.
function recordedBy(host: object): Remembered {
  return pick(getCarrier(host).lastLaunch?.options as HydrationInput, false);
}

// Which options a call contributes. A repeat's `document` and `window` were ignored by core (the client is on the recorded ones), so only its
// `onError` and `carrier` count, and only when defined: a stated `undefined` was discarded too.
const LAUNCH_KEYS = ['document', 'window', 'onError', 'carrier'] as const;
const REPEAT_KEYS = ['onError', 'carrier'] as const;

function pick(options: HydrationInput, repeat: boolean): Remembered {
  const picked: Remembered = {};
  for (const key of repeat ? REPEAT_KEYS : LAUNCH_KEYS) {
    if (
      options !== undefined &&
      Object.hasOwn(options, key) &&
      !(repeat && options[key] === undefined)
    ) {
      (picked as Record<string, unknown>)[key] = options[key];
    }
  }
  return picked;
}

type Plan = { base: Remembered; repeat: boolean };

/**
 * Open the hydration listener's launch window, run `start`, and close the window in a `finally`: an error dispatched while the client is
 * (re)starting is queued, and the flush runs whether the start succeeded or failed. Waits for the launch in flight first (Astro's own, and
 * the one core still has pending on the carrier, as `relaunchWith` does), then asks `plan`:
 *
 * - a relaunch builds on what core recorded (core's `relaunchWith` keeps `document`, `window`, `carrier` and `onError`; an explicit key
 *   wins, even an explicit `undefined`);
 * - a fresh launch builds on nothing (core's plain launch carries nothing over);
 * - a REPEAT (a client is live, so core ignores the call and returns it) builds on what core recorded and takes only its DEFINED
 *   `onError` and `carrier`: core ignored its document and window, and discarded a stated `undefined`. Core records nothing for it.
 *
 * A start that moved the host to another document stops listening on the old one; one that failed releases the new one.
 */
function withHydrationWindow(
  options: HydrationInput,
  hostOf: () => object | undefined,
  plan: (host: object) => Plan,
  start: () => Promise<Bugsee>,
): Promise<Bugsee> {
  const previous = inFlight;
  const run = (async () => {
    await previous.then(undefined, () => undefined);
    const host = hostOf();
    if (host === undefined) {
      // No host can hold the SDK's state (round 24: the last launch's carrier died): nothing is read off one, and core's relaunch
      // rejects with its own answer (and tells `onError`) instead of the engine's revoked-Proxy TypeError from here.
      return await start();
    }
    await getCarrierPendingLaunch(host)?.then(undefined, () => undefined);
    // A told carrier core will not use (it cannot hold the state) is not the listener's either: it looks on the host really used.
    const given = options?.carrier;
    const windowOptions = given === undefined ? options : { ...options, carrier: host };
    return await openWindow(windowOptions, host, plan(host), start);
  })();
  inFlight = run;
  return run;
}

async function openWindow(
  options: HydrationInput,
  host: object,
  { base, repeat }: Plan,
  start: () => Promise<Bugsee>,
): Promise<Bugsee> {
  const next = { ...base, ...pick(options, repeat) };
  const target = launchDocument(next.document, next.window);
  // Where the listener really attaches: an unset target means the page document (`hydration.ts`).
  const tracked = target ?? (globalThis as { document?: EventTarget }).document;
  // A launch states `onError` and `carrier` ALWAYS: the listener merges what it is given over what it kept, so an absent key would bring
  // back a carrier or sink that this launch no longer has. A repeat states only what it has.
  const hydration = {
    ...(repeat
      ? {
          ...(next.onError !== undefined ? { onError: next.onError } : {}),
          ...(next.carrier !== undefined ? { carrier: next.carrier } : {}),
        }
      : { onError: next.onError, carrier: next.carrier }),
    ...(target !== undefined ? { target } : {}),
  };
  // Astro swallows an island's hydration failure into an `astro:hydration-error` event; nothing else would see it. Listen BEFORE the
  // launch resolves (an error dispatched meanwhile is queued) and flush once the client exists. On a document another host's client already
  // listens on, only the window is HELD: merging this launch's carrier and sink onto that listener now would misroute the live client's
  // errors if this launch then failed, so they are merged once it has succeeded.
  const held =
    tracked !== undefined && usedByOther(tracked, host) && holdAstroHydrationWindow(tracked);
  if (!held) {
    listenForAstroHydrationErrors(hydration);
  }
  try {
    const client = await start();
    if (held) {
      updateAstroHydrationOptions(hydration);
    }
    if (tracked !== undefined) {
      // The document this client is now on, under the host it now lives on: a relaunch with `carrier: undefined` moves it to the global
      // carrier (core's spread, then `setCarrierLastLaunch` clears `lastHost`), whichever host was looked up to find the OLD client.
      // For a repeat, the one core recorded (a client Astro did not launch, or one the umbrella moved); for a launch, the one it started on.
      const live = next.carrier ?? globalThis;
      const lefts = [activeTargets.get(live)];
      if (live !== host) {
        lefts.push(activeTargets.get(host));
        activeTargets.delete(host);
      }
      activeTargets.set(live, tracked);
      for (const left of lefts) {
        if (left !== undefined) {
          release(left); // the page may have moved to another document (a no-op while any host is still on `left`)
        }
      }
    }
    return client;
  } catch (error) {
    if (!repeat && tracked !== undefined) {
      release(tracked); // opened for a launch that never happened (a no-op when some host is on it)
    }
    throw error;
  } finally {
    flushQueuedAstroHydrationErrors(hydration); // success: report what queued; failure: end the window, nothing to report to
  }
}

/**
 * Start Bugsee for the Astro client (browser). Returns the started client (a per-isolate singleton — a
 * repeat call returns the existing client).
 */
export async function registerClient(
  appToken: string,
  givenOptions: AstroClientOptions = {},
): Promise<Bugsee> {
  // Read ONCE, guarded (round 22): the hydration window read `carrier` / `document` / `window` / `onError` raw (`Object.hasOwn`), so a
  // revoked Proxy rejected the registration and an options class's getters were invisible to it while the launch saw them.
  const options = readCallerOptions<AstroClientOptions>('registerClient', givenOptions);
  return await withHydrationWindow(
    options,
    () => options.carrier ?? globalThis, // the carrier the launch would look at
    (host) =>
      // a client already live there, or one a relaunch is stopping (the stop freed the slot): core ignores this call
      getCarrierClient(host) !== undefined || clientBeingRelaunched(host) !== undefined
        ? { base: recordedBy(host), repeat: true }
        : { base: {}, repeat: false },
    () => launch(appToken, options),
  );
}

/**
 * `relaunch` from the umbrella, inside the same window: it `stop()`s the running client (clearing the carrier slot) and waits out the
 * drain before the new one is set, and an island that fails to hydrate meanwhile must not be lost.
 */
export async function relaunch(
  givenOptions?: Parameters<typeof umbrellaRelaunch>[0],
): Promise<Bugsee> {
  // Read ONCE, guarded (round 22), as `registerClient`: the window and the umbrella relaunch then see the same plain copy.
  const options = readCallerOptions<NonNullable<typeof givenOptions>>('relaunch', givenOptions);
  return await withHydrationWindow(
    options,
    // the host core's `relaunchWith` picks, by core's own rule (round 24: picked here unchecked, a dead carrier threw the engine's error):
    // the carrier option, else the one the last launch left, else the global; `undefined` when the remembered one died
    () => relaunchHost(options.carrier),
    (host) => ({ base: recordedBy(host), repeat: false }),
    () => umbrellaRelaunch(options),
  );
}

// API parity with the umbrella entries: the same VALUE surface, thin re-exports of the same functions.
export {
  addReportAttachment,
  BugseeStatus,
  getDefaultNetworkSanitizer,
  getStatus,
  LifecycleEvents,
  type LifecycleEventsListener,
  type LifecycleEventType,
  type ReportAttachmentInput,
} from '@bugsee/bugsee';
