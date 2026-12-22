import {
  type AttributeValue,
  createReportingRequest,
  type ReportingRequest,
  type ReportMarker,
  type ReportMarkerStore,
} from '@bugsee/core';
import { isThenable, MathMax, reportGuarded } from '@bugsee/util';
import type { WindowEvents } from './detection-providers';
import { hostGlobal } from './host-global';
import type { VisibilityDocument } from './page-lifecycle';

// Abnormal tab termination, found on the NEXT launch (#600).
//
// A tab that crashes, runs out of memory or is killed as unresponsive takes the SDK with it: nothing runs afterwards, and the
// incident was invisible (the dead instance's capture was swept as "no incident"). Mobile SDKs solve the same problem by
// inferring the kill on relaunch (Android `BugseeDetectionExit` -> `AppExit::*`; iOS FOOM/BOOM), and this is the web port.
//
// HOW (no second liveness mechanism). Each page session writes ONE pending-report marker at launch, over the instance's own
// marker VIEW, and REMOVES it on every clean exit (`pagehide`, `stop()`). A page that ends any other way leaves it behind, and
// the existing dead-sibling recovery does the rest: the instance's Web Lock is free (the browser released it), the winning tab
// holds that lock while it rebuilds the report from the marker + the preserved capture generation, uploads it, and removes
// the marker. So "exactly one report per dead instance, from exactly one tab" is the recovery's own guarantee, not new code.
//
// THE REPORT mirrors Android's recovered exit: a `crash`, summary "Application process exited", exception domain
// `AppExit::Unknown` (the domain Rust files for an unclassified abnormal exit), one synthetic frame, `exit_*` attributes. It
// says PROBABLE: a browser reports no cause for a dead tab, so this is inferred from a lost liveness record.
//
// FALSE POSITIVES, and why each is closed:
//   - normal close, reload, navigation: `pagehide` removes the marker (the journal makes that removal survive the page).
//   - bfcache: `pagehide` with `persisted: true` is NOT an exit but the page may be evicted silently, so it also removes the
//     marker; `pageshow` with `persisted: true` writes it again.
//   - a hidden tab the browser discards: nothing runs on a discard, so a record last seen HIDDEN is never reported (a
//     background kill cannot be told from a discard here), and a restored page that reads `document.wasDiscarded` drops the
//     record of the session it replaces (linked through sessionStorage, which survives the restore).
//   - shutdown / sleep: the browser tells a page nothing (a quit browser or a sleeping machine looks like a kill, and a tab restored
//     after either has `wasDiscarded` false), so these CANNOT be told apart and a report may be filed. That is why it says PROBABLE.
//   - two tabs of one app: each has its own marker under its own instance prefix; only a DEAD instance's counts.
//
// The crash id is the marker's request id, minted once per page session: the same id `window.crashReport` (#507) will carry,
// so the backend can merge a browser-delivered crash report with this next-launch one.

/** The exception domain of the report (Android `AppExit::*`; `Unknown` = no cause is known). */
export const TERMINATION_DOMAIN = 'AppExit::Unknown';
/** The marker attribute that tells this record from an incident's marker; it is also sent, so the report says it is a guess. */
export const TERMINATION_PROBABLE = 'exit_probable';

/** How often a VISIBLE page refreshes its record. Tiny writes; a hidden page writes once, on the way to hidden. */
export const TERMINATION_HEARTBEAT_MS = 60_000;

/** The sessionStorage key holding the previous page session's crash id (it survives a reload and a discard restore). */
export const PAGE_SESSION_KEY = 'bugsee:page-session';

export interface TerminationSentinelDeps {
  /** The instance's own marker store (what `launch` hands to the client). */
  markers: Pick<ReportMarkerStore, 'put' | 'remove'>;
  /** The capture generation whose chunks back this session's report. */
  generation: number;
  /** This page session's crash id; also the report id. */
  crashId: string;
  /** The page's address, ALREADY sanitized (and the application's hook applied); undefined to leave it out. Must not throw. */
  route: () => string | undefined;
  /** Wall clock. */
  now: () => number;
  /** `setInterval`/`clearInterval`, default the global timers. */
  scheduler?: {
    setInterval(callback: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
  };
  window?: WindowEvents;
  document?: VisibilityDocument;
  /** The page's JS heap size in bytes, when the browser exposes one. */
  heapBytes?: () => number | undefined;
  heartbeatMs?: number;
  onError?: (error: unknown) => void;
}

export interface TerminationSentinel {
  readonly crashId: string;
  /** Write the first record and start the heartbeat. */
  start(): void;
  /** A clean end (`stop()`): remove the record and detach. Idempotent. */
  disarm(): void;
}

const globalWindow = (): WindowEvents | undefined => hostGlobal<WindowEvents>('window');
const globalDocument = (): VisibilityDocument | undefined =>
  hostGlobal<VisibilityDocument>('document');

/** The report a record stands for: built fresh at every write, so the marker always holds the latest heartbeat. */
function terminationRequest(
  crashId: string,
  attributes: Record<string, AttributeValue>,
): ReportingRequest {
  const request = createReportingRequest({
    id: crashId,
    source: { type: 'crash', mechanism: 'uncaught' },
    summary: 'Application process exited',
    description: `${TERMINATION_DOMAIN}: the page session ended without a clean exit (probable crash, out of memory or kill)`,
    labels: [TERMINATION_DOMAIN, 'probable'],
    crash: {
      exception_type: 'error',
      ndkCrash: false,
      handled: false,
      exception: {
        name: 'AppExit',
        reason: TERMINATION_DOMAIN,
        domain: TERMINATION_DOMAIN,
        // Android's one synthetic frame: every termination of an app groups as one issue, like `AppExit::*` there.
        frames: [{ trace: 'BugseeDetector.appExit', user: false }],
      },
    },
  });
  request.report.attributes = attributes;
  return request;
}

export function createTerminationSentinel(deps: TerminationSentinelDeps): TerminationSentinel {
  const win = 'window' in deps ? deps.window : globalWindow();
  const doc = 'document' in deps ? deps.document : globalDocument();
  const scheduler = deps.scheduler ?? (globalThis as unknown as NonNullable<typeof deps.scheduler>);
  const heartbeatMs = deps.heartbeatMs ?? TERMINATION_HEARTBEAT_MS;
  const startedAt = deps.now();
  let timer: unknown;
  let started = false;
  let disarmed = false; // stop() ran: nothing of this sentinel may act again, whatever the page later does
  let ended = false; // a clean exit is on record: nothing may write the marker again until `pageshow` restores the page

  const tell = (error: unknown): void => reportGuarded(deps.onError, error);
  const guard = (action: () => void): void => {
    try {
      action();
    } catch (error) {
      tell(error);
    }
  };

  const write = (): void => {
    if (ended) return;
    guard(() => {
      const visible = doc?.visibilityState === 'visible';
      const route = deps.route();
      const heap = deps.heapBytes?.();
      const marker: ReportMarker = {
        generation: deps.generation,
        request: terminationRequest(deps.crashId, {
          [TERMINATION_PROBABLE]: true,
          exit_signal: 'page_session_lost',
          exit_foreground: visible,
          exit_visibility: visible ? 'visible' : 'hidden',
          exit_last_heartbeat: deps.now(),
          exit_session_started: startedAt,
          exit_crash_id: deps.crashId,
          ...(route !== undefined ? { exit_route: route } : {}),
          ...(heap !== undefined ? { exit_js_heap_bytes: heap } : {}),
        }),
        // Nothing the APPLICATION supplied is stored: this record is rebuilt without passing the app's `before` / `ignore` handlers, so
        // its global attributes and user identifier (which those handlers may scrub) are never written, and a hidden page's leftover
        // record holds none of them.
        attributes: {},
        userIdentifier: null,
      };
      const written = deps.markers.put(marker);
      if (isThenable(written)) Promise.resolve(written).catch(tell);
    });
  };

  const remove = (): void => {
    guard(() => deps.markers.remove(deps.crashId));
  };

  const onPageHide = (): void => {
    ended = true; // BEFORE the removal: a write queued behind it must not bring the record back
    remove();
  };
  const onPageShow = (event: Event): void => {
    if ((event as { persisted?: boolean }).persisted === true && started && !disarmed) {
      ended = false;
      write();
    }
  };
  const onVisibilityChange = (): void => write(); // the record of a page that is hidden and then killed says HIDDEN

  const listen = (
    target: { addEventListener: WindowEvents['addEventListener'] } | undefined,
    type: string,
    listener: (event: Event) => void,
  ): void => guard(() => target?.addEventListener(type, listener));
  const unlisten = (
    target: { removeEventListener: WindowEvents['removeEventListener'] } | undefined,
    type: string,
    listener: (event: Event) => void,
  ): void => guard(() => target?.removeEventListener(type, listener));

  return {
    crashId: deps.crashId,
    start() {
      if (started) return;
      started = true;
      write();
      listen(win, 'pagehide', onPageHide);
      listen(win, 'pageshow', onPageShow);
      listen(doc, 'visibilitychange', onVisibilityChange);
      guard(() => {
        timer = scheduler.setInterval(() => {
          if (doc?.visibilityState === 'visible') write();
        }, heartbeatMs);
        (timer as { unref?: () => void } | undefined)?.unref?.();
      });
    },
    disarm() {
      if (!started || disarmed) return;
      disarmed = true;
      ended = true;
      remove();
      guard(() => scheduler.clearInterval(timer));
      unlisten(win, 'pagehide', onPageHide);
      unlisten(win, 'pageshow', onPageShow);
      unlisten(doc, 'visibilitychange', onVisibilityChange);
    },
  };
}

/** Whether a marker is a page session's termination record rather than an incident's. Marker JSON is untrusted: never throws. */
export function isTerminationMarker(marker: ReportMarker): boolean {
  try {
    return (
      (marker.request.report as { attributes?: Record<string, unknown> }).attributes?.[
        TERMINATION_PROBABLE
      ] === true
    );
  } catch {
    return false;
  }
}

/**
 * The ids of a dead sibling's termination records. A tier that cannot judge them (a worker: no `document`, no `localStorage` journal)
 * passes these to `recoverReports` as `skipReportIds`, which leaves them for a page to report; it also leaves them out of its own
 * "the previous run did not end cleanly" evidence.
 */
export function terminationRecordIds(markers: Pick<ReportMarkerStore, 'list'>): Set<string> {
  const ids = new Set<string>();
  for (const marker of markers.list()) {
    if (isTerminationMarker(marker)) ids.add(marker.request.id);
  }
  return ids;
}

/**
 * Decide, for ONE dead sibling about to be recovered, which of its termination records are reported. Run it BEFORE `recoverReports`,
 * on the sibling's own (hydrated) marker store: the records it leaves are rebuilt and delivered, the ones it removes are not.
 *
 * - a record whose page was last seen hidden, or that is not a record of ours: removed / left alone (see the file header);
 * - the record of the session a restored page replaces (`discardedCrashId`): removed;
 * - the others: stamped with how stale the last heartbeat is, as the report says it.
 *
 * Never throws; a store that fails is told to `onError` and the record is left for the next launch.
 */
export function vetTerminationMarkers(options: {
  markers: Pick<ReportMarkerStore, 'list' | 'put' | 'remove'>;
  now: number;
  discardedCrashId?: string | undefined;
  onError?: (error: unknown) => void;
}): void {
  const { markers, now, discardedCrashId } = options;
  const tell = (error: unknown): void => reportGuarded(options.onError, error);
  let listed: ReportMarker[];
  try {
    listed = markers.list();
  } catch (error) {
    tell(error);
    return;
  }
  for (const marker of listed) {
    try {
      if (!isTerminationMarker(marker)) continue; // an incident's marker: not ours to judge
      const attributes = (marker.request.report as { attributes: Record<string, unknown> })
        .attributes;
      const id = marker.request.id;
      if (attributes.exit_foreground !== true || id === discardedCrashId) {
        markers.remove(id);
        continue;
      }
      const heartbeat = attributes.exit_last_heartbeat;
      if (typeof heartbeat !== 'number') continue; // unreadable record: reported as it stands, with no age
      const stamped = markers.put({
        ...marker,
        request: {
          ...marker.request,
          report: {
            ...marker.request.report,
            attributes: {
              ...(attributes as Record<string, AttributeValue>),
              exit_last_heartbeat_age_ms: MathMax(0, now - heartbeat),
            },
          },
        },
      });
      // Not awaited: the store has taken the new record in memory, which is all the rebuild reads. A database that never answers (a
      // silent marker load) must not hold the whole recovery, and the lock, behind this write.
      if (isThenable(stamped)) Promise.resolve(stamped).catch(tell);
    } catch (error) {
      tell(error);
    }
  }
}

/** The part of `sessionStorage` the page-session link uses. */
export interface PageSessionStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Remember this page session and return the one it replaces (read before it is overwritten). `sessionStorage` is per tab and survives
 * a reload and a discard restore, so the previous id is the tab's own predecessor. Undefined when there is none or storage is blocked.
 */
export function linkPageSession(
  storage: PageSessionStorage | undefined,
  crashId: string,
  onError?: (error: unknown) => void,
): string | undefined {
  try {
    const previous = storage?.getItem(PAGE_SESSION_KEY) ?? undefined;
    storage?.setItem(PAGE_SESSION_KEY, crashId);
    return previous;
  } catch (error) {
    reportGuarded(onError, error); // blocked storage (a sandboxed frame): no link, nothing else is lost
    return undefined;
  }
}
