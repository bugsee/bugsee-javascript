import { normalizeTimeout, PinnedGlobalThis, reportGuarded } from '@bugsee/util';
import {
  bumpCarrierRelaunchEpoch,
  getCarrier,
  getCarrierClient,
  getCarrierPendingLaunch,
  getForeignCarrierRelaunchClaim,
  openCarrierRelaunchClaim,
  RELAUNCH_KEPT_OPTIONS,
  runOwnRelaunchLaunch,
  setCarrierRelaunching,
} from './carrier';

export { RELAUNCH_KEPT_OPTIONS };

/**
 * What a SYNCHRONOUS plain `launch()` tells `onError` when it is made while a `relaunch()` is replacing the client (#326). Shared by every
 * synchronous platform, so the wording is one place. The handle it returns is the client being stopped: it records nothing.
 */
export const LAUNCH_DURING_RELAUNCH_MESSAGE =
  "Bugsee.launch() was called while relaunch() is replacing the client: this call and its options are IGNORED (the relaunch's options apply). " +
  'The client returned here is the one being stopped and will not record (logException() and upload() on it are dropped): ' +
  'use the client relaunch() resolves to';

/**
 * The client a relaunch is stopping, when a plain launch arrives while the relaunch owns the slot and no client is registered (the stop
 * freed it). `undefined` otherwise (no relaunch in progress, a client present, the relaunch's own launch, or nothing was running).
 */
export function clientBeingRelaunched<Client>(carrier?: object): Client | undefined {
  if (getCarrierClient(carrier) !== undefined) return undefined;
  return getForeignCarrierRelaunchClaim(carrier)?.previous as Client | undefined;
}

/** How long `relaunch()` waits for the previous client to drain (and for an in-flight launch to finish). */
const DEFAULT_RELAUNCH_STOP_TIMEOUT_MS = 5000;

const globalTimeout = globalThis as unknown as {
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

/** Resolve with `work`, or give up on it after `ms` (never rejects; the timer never keeps a process alive). An `undefined` `ms` waits for `work` with no bound. */
async function bounded(work: Promise<unknown>, ms: number | undefined): Promise<void> {
  if (ms === undefined) {
    await work.then(undefined, () => undefined); // unbounded
    return;
  }
  let handle: unknown;
  const deadline = new Promise<void>((resolve) => {
    handle = globalTimeout.setTimeout(resolve, ms);
    (handle as { unref?: () => void }).unref?.();
  });
  try {
    await Promise.race([work.then(undefined, () => undefined), deadline]);
  } finally {
    globalTimeout.clearTimeout(handle);
  }
}

// The carrier already stores ONLY the kept options ({@link RELAUNCH_KEPT_OPTIONS}, filtered in
// `setCarrierLastLaunch`), so a copy of what it holds is exactly what a relaunch carries over.
function keptOptions(previous: unknown): Record<string, unknown> {
  return { ...(previous as Record<string, unknown> | undefined) };
}

/**
 * `host`, when it can hold the SDK's state (its carrier registry can be read, or created on it); `undefined` when it cannot (round 23):
 * a revoked Proxy (an options class's `carrier` getter can hand one back), a trap that throws, a non-object, or a frozen / sealed
 * object no launch ever wrote the registry into. Such a host is ignored, never written: the probe's write is the one `getCarrier`
 * makes on any first use, and it is exactly what fails on a non-extensible object.
 */
function usableHost(host: unknown): object | undefined {
  try {
    getCarrier(host as object);
    return host as object;
  } catch {
    return undefined;
  }
}

/** The host a relaunch runs on ({@link relaunchHost}), and what the options' `onError` is told about how it was chosen. */
interface ChosenHost {
  readonly host: object | undefined;
  readonly notice: string | undefined;
}

/**
 * Round 24: the REMEMBERED host gets the same check as a told one. Launched on a carrier Proxy that is revoked afterwards, the relaunch
 * said "using the remembered host" and then rejected with the engine's TypeError from that very host. A dead remembered host held the
 * last launch's token and client, so there is nothing to relaunch: `host` is `undefined`, never the real global (an OLDER, different
 * launch may live there).
 */
function chooseHost(carrierHost: object | undefined): ChosenHost {
  const told = carrierHost === undefined ? undefined : usableHost(carrierHost);
  if (told !== undefined) return { host: told, notice: undefined };
  const remembered = getCarrier().lastHost;
  // the same default host launch records on (the global captured at load), so a page that re-points `globalThis` cannot split the two (#859)
  const host = remembered === undefined ? PinnedGlobalThis : usableHost(remembered);
  if (carrierHost !== undefined) {
    const what =
      remembered === undefined
        ? 'using the global host'
        : host === undefined
          ? 'the remembered host cannot hold it either'
          : 'using the remembered host';
    return {
      host,
      notice: `relaunch: ignoring a carrier that cannot hold the SDK state (a revoked Proxy, a throwing trap, or a frozen object never launched on); ${what}`,
    };
  }
  return {
    host,
    notice:
      host === undefined
        ? 'relaunch: the remembered carrier host (the last launch’s) cannot hold the SDK state any more (a revoked Proxy or a throwing trap)'
        : undefined,
  };
}

/**
 * The carrier host {@link relaunchWith} runs on, told `carrierHost` (round 24, shared with `@bugsee/vercel-edge`'s `relaunchEdge`, which
 * reads its remembered launch seam off the same host): `carrierHost` when it can hold the SDK's state; else the host the last launch
 * remembered, when IT can; else, with no remembered host, `globalThis`. `undefined` when the remembered host can no longer hold it (a
 * revoked Proxy, a trap that throws): the relaunch then rejects. Never writes a host that cannot hold the state, and tells nobody.
 */
export function relaunchHost(carrierHost?: object): object | undefined {
  return chooseHost(carrierHost).host;
}

/**
 * Stop the running client (if any) and launch again with the same app token (Android/iOS `relaunch`).
 *
 * `launch` is the PLATFORM's launch function (so the umbrella's extensions are re-wired too). Like the
 * mobile SDKs, a relaunch starts from DEFAULTS: `options` are the new Bugsee options, and when omitted
 * every Bugsee option returns to its default. Integration seams and deployment identity ({@link RELAUNCH_KEPT_OPTIONS}:
 * transport, carrier, clock, stores, endpoint, app version...) are kept from the previous launch either way,
 * and an explicit one wins.
 *
 * A launch that is still being built (async platforms) is waited for first, however long it takes, so the
 * relaunch stops THAT client and builds a new one with the new options instead of being answered with the
 * old client. The previous client is then stopped and drained, bounded by `stopTimeoutMs` (default 5 s) so a
 * stuck upload cannot hang the relaunch (`Infinity`, or 2^31-1 ms or more, lifts the bound).
 *
 * `carrierHost` is the carrier host the launch used (injectable for tests). Omitted, or unable to hold the SDK's state (ignored, and
 * the options' `onError` told which host is used instead): the host remembered from the last launch (`launch(token, { carrier })`),
 * else `globalThis` ({@link relaunchHost}).
 * Rejects when nothing has been launched yet — there is no token to reuse — and when the remembered host can no longer hold the SDK's
 * state (a revoked Proxy, a trap that throws: the token and the client lived there; `onError` is told first). It then never falls back
 * to `globalThis`, where an older, different launch may live.
 */
export async function relaunchWith<
  Options,
  Client extends { stop(timeout?: number): Promise<boolean> },
>(
  launch: (appToken: string, options: Options) => Client | Promise<Client>,
  options: Options | undefined,
  carrierHost?: object,
  config: { stopTimeoutMs?: number } = {},
): Promise<Client> {
  // Normalised like stop(timeout): NaN / negative = do not wait, Infinity or 2^31-1 ms or more = unbounded (a larger value would overflow
  // a timer and fire at once). Anything that is not a number (undefined, null, a string) keeps the default.
  const timeout =
    typeof config.stopTimeoutMs === 'number'
      ? normalizeTimeout(config.stopTimeoutMs)
      : DEFAULT_RELAUNCH_STOP_TIMEOUT_MS;
  // Told which host? Use it, when it can hold the SDK's state (round 23: a revoked Proxy or a frozen object made the relaunch reject
  // with the engine's TypeError). Otherwise the host the last launch remembered (`launch(t, { carrier: X })` followed by a plain
  // `relaunch()`), when IT still can (round 24), else, with none remembered, the real global.
  const { host, notice } = chooseHost(carrierHost);
  const ignored = carrierHost !== undefined && host !== carrierHost;
  if (notice !== undefined) {
    let onError: unknown;
    try {
      onError = (options as { onError?: unknown } | undefined)?.onError;
    } catch {
      // an unreadable sink: nobody to tell
    }
    reportGuarded(onError as ((error: unknown) => unknown) | undefined, new Error(notice));
  }
  if (host === undefined) {
    throw new Error(
      'Bugsee.relaunch(): the carrier host the last launch used cannot hold the SDK state any more (a revoked Proxy or a throwing trap); its app token and client cannot be reached',
    );
  }
  const globalObj = host;
  // Published BEFORE anything is awaited (#326): `stop()` frees the client slot synchronously, so a plain `launch()` made while the
  // old client drains (or while a launch in flight is awaited) found the slot free and built the client THIS relaunch was about to
  // build, with the wrong options. It now waits for this claim (async launches) or gets the stopping client back as the ignored
  // repeat (synchronous ones); Android refuses such a launch the same way. Released on every exit.
  const { claim, release } = openCarrierRelaunchClaim(globalObj);
  try {
    const pending = getCarrierPendingLaunch(globalObj);
    if (pending !== undefined) {
      // Wait for the launch in flight for as long as it takes: the bound is for the OLD client's
      // drain. Giving up here either rejected "before launch()" or raced a second build against it.
      await pending.then(undefined, () => undefined);
    }
    const last = getCarrier(globalObj).lastLaunch;
    if (last === undefined) {
      throw new Error('Bugsee.relaunch() called before launch(); there is no app token to reuse');
    }
    // The old client hands what it could not deliver (queued notifications) to the new one while this is set.
    setCarrierRelaunching(true, globalObj);
    try {
      const running = getCarrierClient<Client>(globalObj);
      if (running !== undefined) {
        claim.previous = running;
        await bounded(running.stop(timeout), timeout);
      }
      // The launch's synchronous part is marked as the relaunch's own, so it is not mistaken for a rival and made to wait for itself.
      return await runOwnRelaunchLaunch(
        globalObj,
        () =>
          launch(last.appToken, {
            ...keptOptions(last.options),
            ...options,
            // the ignored host is not handed on: the launch runs on the host this relaunch found
            ...(ignored ? { carrier: globalObj } : {}),
          } as Options),
        claim, // THIS relaunch's claim: another overlapping relaunch's may be the one on top of the carrier
      );
    } catch (error) {
      // The new client never came up, so nothing will adopt what the old one handed over: do not leave user-identifying
      // notifications parked on `globalThis` until some later, unrelated launch.
      getCarrier(globalObj).notifyBacklog = undefined;
      bumpCarrierRelaunchEpoch(globalObj); // …and a hand-back still in flight is now stale: dropped, not parked
      throw error;
    } finally {
      setCarrierRelaunching(false, globalObj);
    }
  } finally {
    release();
  }
}
