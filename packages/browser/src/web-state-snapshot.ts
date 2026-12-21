import { INSTANCE_LOCK_PREFIX } from '@bugsee/browser-utils';
import { CaptureDataEntryBase, type ReportSnapshotSource } from '@bugsee/core';
import { sanitizeErrorMessage, sanitizeUrl, TraceName } from '@bugsee/protocol';
import { ArrayIsArray } from '@bugsee/util';

// Report-time page state that explains two bug classes, pulled when a report is assembled (never sampled in the
// background): `web_locks` (a tab waiting forever on a Web Lock another tab holds) and `user_activation` (a
// `NotAllowedError` from an API that needs a gesture). Both are `traces.system` entries stamped with the report's time.

/** How long the report waits for `navigator.locks.query()`; past it the trace is simply left out. */
export const WEB_LOCKS_QUERY_TIMEOUT_MS = 250;
/** Entries kept per list (held, pending). */
export const MAX_LOCKS_PER_LIST = 20;
/** A lock name is application data: clipped to this many characters. */
export const MAX_LOCK_NAME_LENGTH = 128;

interface LockInfoLike {
  name?: unknown;
  mode?: unknown;
  clientId?: unknown;
}

/** The slice of `navigator` read here. */
export interface WebStateNavigator {
  locks?: { query?: () => Promise<{ held?: unknown; pending?: unknown } | undefined> };
  userActivation?: { hasBeenActive?: unknown; isActive?: unknown };
}

export interface WebStateEnv {
  /** Default: the global `navigator` (a throwing getter counts as absent). */
  navigator?: WebStateNavigator;
  timeoutMs?: number;
  /** Live suppression (the `hostOwnedTraces` option): a name it answers `true` for is not written, checked per report. */
  isSuppressed?: (name: string) => boolean;
}

interface LockEntry {
  name: string;
  mode: string;
  client_id?: string;
}

function readNavigator(): WebStateNavigator | undefined {
  try {
    return (globalThis as unknown as { navigator?: WebStateNavigator }).navigator;
  } catch {
    return undefined;
  }
}

/**
 * A lock name is application data: URL secrets are redacted (an e-mail address in prose is not: the spec says so). A protocol-relative address
 * (`//user:pw@host/x`), at the start or after whitespace, goes through the URL scrubber first: the message scrubber only
 * recognises a scheme, a `?` or a fragment (it is shared and stays as it is).
 */
function scrubLockName(name: string): string {
  return sanitizeErrorMessage(
    name.replace(
      /(^|\s)(\/\/\S+)/g,
      (_m, lead: string, address: string) => lead + sanitizeUrl(address),
    ),
  );
}

/** The application's locks of one list, the SDK's own left out; `truncated` says the cap cut some. */
function shape(list: unknown): { items: LockEntry[]; truncated: boolean } {
  const items: LockEntry[] = [];
  let truncated = false;
  if (!ArrayIsArray(list)) {
    return { items, truncated };
  }
  for (const raw of list as LockInfoLike[]) {
    if (typeof raw?.name !== 'string' || raw.name.startsWith(INSTANCE_LOCK_PREFIX)) {
      continue;
    }
    if (items.length >= MAX_LOCKS_PER_LIST) {
      truncated = true;
      break;
    }
    const item: LockEntry = {
      // scrub FIRST (a credential split by the cut would escape the scrubber), then clip the scrubbed text
      name: scrubLockName(raw.name).slice(0, MAX_LOCK_NAME_LENGTH),
      mode: raw.mode === 'shared' ? 'shared' : 'exclusive',
    };
    if (typeof raw.clientId === 'string') {
      item.client_id = raw.clientId.slice(0, MAX_LOCK_NAME_LENGTH);
    }
    items.push(item);
  }
  return { items, truncated };
}

/** `navigator.locks.query()` raced against a timeout; `undefined` on absence, rejection or timeout. */
async function queryLocks(
  nav: WebStateNavigator,
  timeoutMs: number,
): Promise<{ held: LockEntry[]; pending: LockEntry[]; truncated: boolean } | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const query = nav.locks?.query;
    if (typeof query !== 'function') {
      return undefined;
    }
    const snapshot = await Promise.race([
      query.call(nav.locks),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
    if (snapshot === undefined || snapshot === null) {
      return undefined;
    }
    const held = shape(snapshot.held);
    const pending = shape(snapshot.pending);
    return {
      held: held.items,
      pending: pending.items,
      truncated: held.truncated || pending.truncated,
    };
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * A {@link ReportSnapshotSource} adding `web_locks` (only when an application lock is held or pending) and
 * `user_activation` (whenever the API exists) to every report. Each part self-skips where its API is absent; it never
 * throws.
 */
export function createWebStateSnapshotSource(env: WebStateEnv = {}): ReportSnapshotSource {
  return async (now: number) => {
    // An explicit `navigator` key (even undefined: the page's own, unreadable) never falls back to the host's global.
    const nav = 'navigator' in env ? env.navigator : readNavigator();
    if (nav === undefined || nav === null) {
      return [];
    }
    const entries: CaptureDataEntryBase[] = [];
    // A suppression that throws counts as suppressed: the name is the host's, so fail closed, and keep the other trace.
    const suppressed = (name: TraceName): boolean => {
      try {
        return env.isSuppressed?.(name) === true;
      } catch {
        return true;
      }
    };
    // The trace writer. A method named `emit` taking a `TraceName` first, like every producer, so the spec-drift scan sees it.
    const sink = {
      emit(name: TraceName, value: Record<string, unknown>): void {
        if (suppressed(name)) return;
        entries.push(
          new CaptureDataEntryBase('traces.system', now, { timestamp: now, name, value }),
        );
      },
    };
    // Both fields are read inside the guard: a hostile getter on any of them leaves only this trace out.
    try {
      const activation = nav.userActivation;
      if (
        activation !== undefined &&
        activation !== null &&
        typeof activation.hasBeenActive === 'boolean' &&
        typeof activation.isActive === 'boolean'
      ) {
        sink.emit(TraceName.USER_ACTIVATION, {
          has_been_active: activation.hasBeenActive,
          is_active: activation.isActive,
        });
      }
    } catch {
      // a sandboxed / hostile navigator: not reported
    }
    // No query (and no wait) for a name the host owns.
    const locks = suppressed(TraceName.WEB_LOCKS)
      ? undefined
      : await queryLocks(nav, env.timeoutMs ?? WEB_LOCKS_QUERY_TIMEOUT_MS);
    if (locks !== undefined && (locks.held.length > 0 || locks.pending.length > 0)) {
      sink.emit(TraceName.WEB_LOCKS, {
        held: locks.held,
        pending: locks.pending,
        ...(locks.truncated ? { truncated: true } : {}),
      });
    }
    return entries;
  };
}
