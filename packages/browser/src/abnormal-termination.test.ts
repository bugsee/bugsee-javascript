import { TERMINATION_ORIGIN, TERMINATION_PROBABLE } from '@bugsee/browser-utils';
import type { ReportMarker } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import {
  createTerminationSentinel,
  linkPageSession,
  pageSessionKey,
  TERMINATION_DOMAIN,
  TERMINATION_HEARTBEAT_MS,
  vetTerminationMarkers,
} from './abnormal-termination';

// #600. The record a page session leaves, and the judgement of a dead one's on the next launch.

type Listener = (event: Event) => void;
function fakeTarget(visibilityState: DocumentVisibilityState = 'visible') {
  const listeners = new Map<string, Listener[]>();
  const target = {
    visibilityState,
    addEventListener(type: string, l: Listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), l]);
    },
    removeEventListener(type: string, l: Listener) {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((x) => x !== l),
      );
    },
  };
  return {
    target,
    fire: (type: string, init: object = {}) => {
      for (const l of [...(listeners.get(type) ?? [])]) l(init as Event);
    },
    count: (type: string) => (listeners.get(type) ?? []).length,
  };
}

function setup(over: Partial<Parameters<typeof createTerminationSentinel>[0]> = {}) {
  const win = fakeTarget();
  const doc = fakeTarget('visible');
  const puts: ReportMarker[] = [];
  const removes: string[] = [];
  let clock = 1_000;
  let tick: (() => void) | undefined;
  const cleared: unknown[] = [];
  const sentinel = createTerminationSentinel({
    markers: {
      put: (marker) => {
        puts.push(marker);
      },
      remove: (id) => {
        removes.push(id);
      },
    },
    generation: 77,
    crashId: 'crash-1',
    route: () => '/checkout',
    now: () => clock,
    scheduler: {
      setInterval: (cb, ms) => {
        tick = cb;
        expect(ms).toBe(TERMINATION_HEARTBEAT_MS);
        return 'timer';
      },
      clearInterval: (handle) => cleared.push(handle),
    },
    window: win.target,
    document: doc.target,
    ...over,
  });
  return {
    sentinel,
    win,
    doc,
    puts,
    removes,
    cleared,
    advance: (ms: number) => {
      clock += ms;
    },
    tick: () => tick?.(),
  };
}

const attrsOf = (marker: ReportMarker): Record<string, unknown> =>
  marker.request.report.attributes as Record<string, unknown>;

describe('createTerminationSentinel', () => {
  it('writes ONE record at start: a probable AppExit crash keyed by the crash id, on the capture generation', () => {
    const { sentinel, puts } = setup();
    sentinel.start();
    sentinel.start(); // idempotent
    expect(puts).toHaveLength(1);
    const [marker] = puts as [ReportMarker];
    expect(marker.generation).toBe(77);
    // nothing the application supplied is stored: global attributes and the user identifier stay out of the record
    expect(marker.attributes).toEqual({});
    expect(marker.userIdentifier).toBeNull();
    expect(marker.request.id).toBe('crash-1');
    expect(marker.request.source).toEqual({
      type: 'crash',
      mechanism: 'uncaught',
      origin: 'abnormal-termination',
    });
    expect(marker.request.report).toMatchObject({
      type: 'crash',
      severity: 'blocker',
      summary: 'Application process exited',
      labels: [TERMINATION_DOMAIN, 'probable'],
    });
    expect(marker.request.report.description).toBe(
      'AppExit::Unknown: the page session ended without a clean exit (probable crash, out of memory or kill)',
    );
    // the whole crash object: the one synthetic frame is what groups every termination of an app as ONE issue
    expect(marker.request.report.crash).toEqual({
      exception_type: 'error',
      ndkCrash: false,
      handled: false,
      exception: {
        name: 'AppExit',
        reason: 'AppExit::Unknown',
        domain: 'AppExit::Unknown',
        frames: [{ trace: 'BugseeDetector.appExit', user: false }],
      },
    });
    expect(attrsOf(marker)).toEqual({
      [TERMINATION_PROBABLE]: true,
      exit_signal: 'page_session_lost',
      exit_foreground: true,
      exit_visibility: 'visible',
      exit_last_heartbeat: 1_000,
      exit_session_started: 1_000,
      exit_crash_id: 'crash-1',
      exit_route: '/checkout',
    });
  });

  it('a visible page refreshes the heartbeat on its timer; a hidden one does not', () => {
    const { sentinel, puts, advance, tick, doc } = setup();
    sentinel.start();
    advance(60_000);
    tick();
    expect(puts).toHaveLength(2);
    expect(attrsOf(puts[1] as ReportMarker).exit_last_heartbeat).toBe(61_000);
    expect(attrsOf(puts[1] as ReportMarker).exit_session_started).toBe(1_000);
    doc.target.visibilityState = 'hidden';
    tick();
    expect(puts).toHaveLength(2);
  });

  it('records HIDDEN once, on the way there (a page killed while hidden must read hidden)', () => {
    const { sentinel, puts, doc } = setup();
    sentinel.start();
    doc.target.visibilityState = 'hidden';
    doc.fire('visibilitychange');
    expect(puts).toHaveLength(2);
    expect(attrsOf(puts[1] as ReportMarker)).toMatchObject({
      exit_foreground: false,
      exit_visibility: 'hidden',
    });
  });

  it('pagehide is a clean exit: the record is removed and nothing writes it again', () => {
    const { sentinel, puts, removes, win, doc, tick } = setup();
    sentinel.start();
    win.fire('pagehide', { persisted: false });
    expect(removes).toEqual(['crash-1']);
    doc.fire('visibilitychange');
    tick();
    expect(puts).toHaveLength(1);
  });

  it('bfcache: pagehide(persisted) removes the record too, and pageshow(persisted) writes it again', () => {
    const { sentinel, puts, removes, win, advance } = setup();
    sentinel.start();
    win.fire('pagehide', { persisted: true });
    expect(removes).toEqual(['crash-1']);
    advance(5_000);
    win.fire('pageshow', { persisted: true });
    expect(puts).toHaveLength(2);
    expect(attrsOf(puts[1] as ReportMarker).exit_last_heartbeat).toBe(6_000);
  });

  it('a pageshow that is not a bfcache restore (a first load) writes nothing', () => {
    const { sentinel, puts, win } = setup();
    sentinel.start();
    win.fire('pageshow', { persisted: false });
    expect(puts).toHaveLength(1);
  });

  it('a pageshow before start writes nothing', () => {
    const { win, puts } = setup();
    win.fire('pageshow', { persisted: true });
    expect(puts).toHaveLength(0);
  });

  it('disarm (stop) removes the record, stops the timer and detaches every listener; idempotent', () => {
    const { sentinel, removes, cleared, win, doc } = setup();
    sentinel.start();
    sentinel.disarm();
    sentinel.disarm();
    expect(removes).toEqual(['crash-1']);
    expect(cleared).toEqual(['timer']);
    expect(win.count('pagehide')).toBe(0);
    expect(win.count('pageshow')).toBe(0);
    expect(doc.count('visibilitychange')).toBe(0);
  });

  it('stop() after pagehide (an app stopping from its own pagehide) still detaches, and a later bfcache restore writes nothing', () => {
    const { sentinel, puts, win, doc, cleared } = setup();
    sentinel.start();
    win.fire('pagehide', { persisted: true });
    sentinel.disarm();
    expect(cleared).toEqual(['timer']);
    expect(win.count('pageshow')).toBe(0);
    expect(doc.count('visibilitychange')).toBe(0);
    win.fire('pageshow', { persisted: true });
    expect(puts).toHaveLength(1);
  });

  it('a pageshow that reaches a disarmed sentinel writes nothing even when its listener could not be detached', () => {
    const listeners: Array<(event: Event) => void> = [];
    const stuck = {
      addEventListener: (type: string, l: (event: Event) => void) => {
        if (type === 'pageshow') listeners.push(l);
      },
      removeEventListener: () => {
        throw new Error('cannot detach');
      },
    };
    const { sentinel, puts } = setup({ window: stuck, onError: () => {} });
    sentinel.start();
    sentinel.disarm();
    for (const l of listeners) l({ persisted: true } as unknown as Event);
    expect(puts).toHaveLength(1);
  });

  it('a visibility change or heartbeat that reaches a disarmed sentinel writes nothing even when nothing could be detached', () => {
    const listeners: Array<(event: Event) => void> = [];
    const ticks: Array<() => void> = [];
    const stuck = {
      visibilityState: 'visible' as const,
      addEventListener: (type: string, l: (event: Event) => void) => {
        if (type === 'visibilitychange') listeners.push(l);
      },
      removeEventListener: () => {
        throw new Error('cannot detach');
      },
    };
    const { sentinel, puts } = setup({
      document: stuck,
      onError: () => {},
      scheduler: {
        setInterval: (cb: () => void) => {
          ticks.push(cb);
          return 1;
        },
        clearInterval: () => {
          throw new Error('cannot clear');
        },
      },
    });
    sentinel.start();
    sentinel.disarm();
    for (const l of listeners) l({} as Event);
    for (const t of ticks) t();
    expect(puts).toHaveLength(1); // the launch write only
  });

  it('a route hook that stops the client mid-write does not bring the record back', () => {
    let sentinelRef: { disarm(): void } | undefined;
    const { sentinel, puts, removes } = setup({
      route: () => {
        sentinelRef?.disarm(); // the application's urlSanitizer calls client.stop()
        return '/x';
      },
    });
    sentinelRef = sentinel;
    sentinel.start(); // the launch write runs the hook: disarm() happens inside it, then the put
    expect(puts).toHaveLength(0);
    expect(removes).toEqual(['crash-1']);
  });

  it('disarm before start is a no-op', () => {
    const { sentinel, removes } = setup();
    sentinel.disarm();
    expect(removes).toEqual([]);
  });

  it('start attaches the three listeners and exposes the crash id', () => {
    const { sentinel, win, doc } = setup();
    sentinel.start();
    expect(sentinel.crashId).toBe('crash-1');
    expect(win.count('pagehide')).toBe(1);
    expect(win.count('pageshow')).toBe(1);
    expect(doc.count('visibilitychange')).toBe(1);
  });

  it('leaves out an unreadable route and reports the JS heap when the browser has one', () => {
    const { sentinel, puts } = setup({ route: () => undefined, heapBytes: () => 123 });
    sentinel.start();
    const attrs = attrsOf(puts[0] as ReportMarker);
    expect(attrs).not.toHaveProperty('exit_route');
    expect(attrs.exit_js_heap_bytes).toBe(123);
  });

  it('honours a custom heartbeat interval', () => {
    const intervals: number[] = [];
    const { sentinel } = setup({
      heartbeatMs: 99,
      scheduler: {
        setInterval: (_cb, ms) => {
          intervals.push(ms);
          return 1;
        },
        clearInterval: () => {},
      },
    });
    sentinel.start();
    expect(intervals).toEqual([99]);
  });

  it('unrefs a Node-style timer handle', () => {
    const unref = vi.fn();
    const { sentinel } = setup({
      scheduler: { setInterval: () => ({ unref }), clearInterval: () => {} },
    });
    sentinel.start();
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it('never throws into the page: a failing store, route, listener or timer is reported', () => {
    const errors: unknown[] = [];
    const boom = (label: string) => () => {
      throw new Error(label);
    };
    const hostile = {
      addEventListener: boom('add'),
      removeEventListener: boom('remove'),
      visibilityState: 'visible' as const,
    };
    const { sentinel } = setup({
      markers: { put: boom('put'), remove: boom('rm') },
      route: boom('route'),
      window: hostile,
      document: hostile,
      scheduler: { setInterval: boom('timer'), clearInterval: boom('clear') },
      onError: (error) => errors.push((error as Error).message),
    });
    sentinel.start();
    sentinel.disarm();
    expect(errors).toEqual(
      expect.arrayContaining(['route', 'add', 'timer', 'rm', 'clear', 'remove']),
    );
  });

  it('a synchronously throwing store write is reported', () => {
    const errors: string[] = [];
    const { sentinel } = setup({
      markers: {
        put: () => {
          throw new Error('put');
        },
        remove: () => {},
      },
      onError: (error) => errors.push((error as Error).message),
    });
    sentinel.start();
    expect(errors).toEqual(['put']);
  });

  it('reports a rejected asynchronous write instead of leaving an unhandled rejection', async () => {
    const errors: unknown[] = [];
    const { sentinel } = setup({
      markers: { put: () => Promise.reject(new Error('quota')), remove: () => {} },
      onError: (error) => errors.push((error as Error).message),
    });
    sentinel.start();
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toEqual(['quota']);
  });

  it('takes the page window and document from the host globals when none are injected', () => {
    const win = fakeTarget();
    const doc = fakeTarget('visible');
    vi.stubGlobal('window', win.target);
    vi.stubGlobal('document', doc.target);
    try {
      const puts: ReportMarker[] = [];
      const sentinel = createTerminationSentinel({
        markers: { put: (m) => void puts.push(m), remove: () => {} },
        generation: 1,
        crashId: 'g',
        route: () => undefined,
        now: () => 1,
        scheduler: { setInterval: () => 1, clearInterval: () => {} },
      });
      sentinel.start();
      expect(win.count('pagehide')).toBe(1);
      expect(doc.count('visibilitychange')).toBe(1);
      expect(attrsOf(puts[0] as ReportMarker).exit_visibility).toBe('visible');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('works with no window and no document (a worker): records hidden, no listeners', () => {
    const { sentinel, puts } = setup({ window: undefined, document: undefined });
    sentinel.start();
    expect(attrsOf(puts[0] as ReportMarker).exit_visibility).toBe('hidden');
  });
});

describe('vetTerminationMarkers', () => {
  function recordOf(over: Record<string, unknown> = {}, id = 'dead-1'): ReportMarker {
    return {
      generation: 5,
      request: {
        id,
        source: { type: 'crash', mechanism: 'uncaught', origin: TERMINATION_ORIGIN },
        report: {
          id,
          type: 'crash',
          severity: 'blocker',
          labels: [],
          signatures: [],
          attributes: {
            [TERMINATION_PROBABLE]: true,
            exit_foreground: true,
            exit_last_heartbeat: 10_000,
            ...over,
          },
        },
      },
      attributes: {},
      userIdentifier: null,
    } as unknown as ReportMarker;
  }
  function store(markers: ReportMarker[]) {
    const state = { markers: [...markers], removed: [] as string[] };
    return {
      state,
      api: {
        list: () => state.markers,
        remove: (id: string) => {
          state.removed.push(id);
          state.markers = state.markers.filter((m) => m.request.id !== id);
        },
        put: (marker: ReportMarker) => {
          state.markers = state.markers.map((m) =>
            m.request.id === marker.request.id ? marker : m,
          );
        },
      },
    };
  }

  it('keeps a visible record and stamps the age of its last heartbeat', () => {
    const { api, state } = store([recordOf()]);
    vetTerminationMarkers({ markers: api, now: 70_000 });
    expect(state.removed).toEqual([]);
    expect((state.markers[0] as ReportMarker).request.report.attributes).toMatchObject({
      exit_last_heartbeat: 10_000,
      exit_last_heartbeat_age_ms: 60_000,
    });
    expect(state.markers[0]?.generation).toBe(5);
  });

  it('never reports a negative age (a clock that went back)', () => {
    const { api, state } = store([recordOf()]);
    vetTerminationMarkers({ markers: api, now: 1 });
    expect(state.markers[0]?.request.report.attributes).toMatchObject({
      exit_last_heartbeat_age_ms: 0,
    });
  });

  it('removes a record last seen hidden (a discard cannot be told from a background kill)', () => {
    const { api, state } = store([recordOf({ exit_foreground: false })]);
    vetTerminationMarkers({ markers: api, now: 70_000 });
    expect(state.removed).toEqual(['dead-1']);
  });

  it('a record with no foreground flag is not a visible one', () => {
    const { api, state } = store([recordOf({ exit_foreground: undefined })]);
    vetTerminationMarkers({ markers: api, now: 70_000 });
    expect(state.removed).toEqual(['dead-1']);
  });

  it('removes the record of the session a discard restore replaces, and only that one', () => {
    const { api, state } = store([recordOf({}, 'old'), recordOf({}, 'other')]);
    vetTerminationMarkers({ markers: api, now: 70_000, discardedCrashId: 'old' });
    expect(state.removed).toEqual(['old']);
    expect(state.markers.map((m) => m.request.id)).toEqual(['other']);
  });

  it("leaves an incident's marker alone", async () => {
    const incident = recordOf();
    (incident.request as { source: { origin?: string } }).source.origin = undefined; // an incident's marker
    const put = vi.fn();
    const remove = vi.fn();
    vetTerminationMarkers({ markers: { list: () => [incident], put, remove }, now: 1 });
    expect(put).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('a record with no readable attributes is not known to be visible: dropped, never reported', () => {
    for (const bad of [undefined, null]) {
      const odd = recordOf();
      (odd.request.report as { attributes?: unknown }).attributes = bad;
      const put = vi.fn();
      const remove = vi.fn();
      vetTerminationMarkers({ markers: { list: () => [odd], put, remove }, now: 1 });
      expect(put).not.toHaveBeenCalled();
      expect(remove).toHaveBeenCalledWith(odd.request.id);
    }
  });

  it('a record an earlier launch already stamped keeps its first age (a retried upload is not re-aged)', () => {
    const put = vi.fn();
    const remove = vi.fn();
    vetTerminationMarkers({
      markers: { list: () => [recordOf({ exit_last_heartbeat_age_ms: 5 })], put, remove },
      now: 10_000_000,
    });
    expect(put).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('a visible record with an unreadable heartbeat is kept as it stands (no age)', async () => {
    const put = vi.fn();
    const remove = vi.fn();
    vetTerminationMarkers({
      markers: { list: () => [recordOf({ exit_last_heartbeat: 'soon' })], put, remove },
      now: 1,
    });
    expect(put).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('does not wait for a put that never settles (a silent database must not hold the recovery), and tells one that rejects', async () => {
    vetTerminationMarkers({
      markers: {
        list: () => [recordOf()],
        put: () => new Promise<void>(() => {}),
        remove: () => {},
      },
      now: 2,
    }); // returns at once
    const errors: string[] = [];
    vetTerminationMarkers({
      markers: {
        list: () => [recordOf()],
        put: () => Promise.reject(new Error('quota')),
        remove: () => {},
      },
      now: 2,
      onError: (e) => errors.push((e as Error).message),
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toEqual(['quota']);
  });

  it('a failing store is told and never thrown; the record stays for the next launch', async () => {
    const errors: string[] = [];
    vetTerminationMarkers({
      markers: {
        list: () => [recordOf()],
        put: () => {
          throw new Error('put failed');
        },
        remove: () => {},
      },
      now: 2,
      onError: (e) => errors.push((e as Error).message),
    });
    vetTerminationMarkers({
      markers: {
        list: () => {
          throw new Error('list failed');
        },
        put: () => {},
        remove: () => {},
      },
      now: 2,
      onError: (e) => errors.push((e as Error).message),
    });
    expect(errors).toEqual(['put failed', 'list failed']);
  });
});

describe('linkPageSession', () => {
  it('returns the previous session id and stores the new one', () => {
    const items = new Map<string, string>([[pageSessionKey('tok'), 'previous']]);
    const storage = {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
    };
    expect(linkPageSession(storage, 'tok', 'now')).toBe('previous');
    expect(items.get(pageSessionKey('tok'))).toBe('now');
  });

  it('keeps one predecessor per app token: two tokens in one tab never overwrite each other', () => {
    const items = new Map<string, string>();
    const storage = {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
    };
    expect(linkPageSession(storage, 'a', 'a1')).toBeUndefined();
    expect(linkPageSession(storage, 'b', 'b1')).toBeUndefined();
    expect(linkPageSession(storage, 'a', 'a2')).toBe('a1');
    expect(linkPageSession(storage, 'b', 'b2')).toBe('b1');
    expect(pageSessionKey('a')).not.toBe(pageSessionKey('b'));
    expect(pageSessionKey('secret-token')).not.toContain('secret-token');
  });

  it('ignores the unscoped key an earlier build wrote', () => {
    const items = new Map<string, string>([['bugsee:page-session', 'legacy']]);
    const storage = {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
    };
    expect(linkPageSession(storage, 'tok', 'now')).toBeUndefined();
  });

  it('is undefined for a first session or no storage', () => {
    const items = new Map<string, string>();
    const storage = {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
    };
    expect(linkPageSession(storage, 'tok', 'first')).toBeUndefined();
    expect(items.get(pageSessionKey('tok'))).toBe('first');
    expect(linkPageSession(undefined, 'tok', 'x')).toBeUndefined();
  });

  it('a failed write keeps the predecessor it already read (a discard restore is still recognised)', () => {
    const errors: string[] = [];
    const storage = {
      getItem: () => 'previous',
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(linkPageSession(storage, 'tok', 'now', (e) => errors.push((e as Error).message))).toBe(
      'previous',
    );
    expect(errors).toEqual(['QuotaExceededError']);
  });

  it('blocked storage is told, not thrown', () => {
    const errors: string[] = [];
    const blocked = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {},
    };
    expect(
      linkPageSession(blocked, 'tok', 'x', (e) => errors.push((e as Error).message)),
    ).toBeUndefined();
    expect(errors).toEqual(['SecurityError']);
  });
});
