import { describe, expect, it, vi } from 'vitest';
import { documentVisibility, installPageHideFlush } from './page-lifecycle';

// WAVE 6.2 — the browser had NO page-lifecycle flush at all.
//
// `pagehide` was already listened to, but only to RECORD a `process_exiting` system event; nothing in the
// SDK consumed it, and nothing flushed. (The comment in launch.ts claiming "the browser flushes via the
// pipeline / pagehide" described an intention, not the code.) On mobile a backgrounded tab is killed with
// no further callbacks, so whatever was still queued went with it.
//
// The Page Lifecycle contract this encodes:
//   · `visibilitychange` → hidden is the LAST callback a mobile browser reliably delivers. `unload` and
//     `beforeunload` are not delivered at all on mobile, and listening to them disables the bfcache.
//   · `pagehide` fires on the actual navigation away, which `visibilitychange` does not always precede.
// Both are needed: neither alone covers both the "backgrounded then killed" and "navigated away" paths.

/** A DOM event target that records its listeners so a test can dispatch the way the browser does. */
function fakeTarget(
  state: { visibilityState: DocumentVisibilityState } = { visibilityState: 'visible' },
) {
  const listeners = new Map<string, Array<(event: Event) => void>>();
  const target = {
    addEventListener(type: string, listener: (event: Event) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.set(
        type,
        (listeners.get(type) ?? []).filter((l) => l !== listener),
      );
    },
    get visibilityState() {
      return state.visibilityState;
    },
  };
  return {
    target,
    state,
    fire: (type: string) => {
      for (const l of [...(listeners.get(type) ?? [])]) l({} as Event);
    },
    count: (type: string) => (listeners.get(type) ?? []).length,
  };
}

describe('installPageHideFlush — hostile targets never fail launch', () => {
  const thrower = (label: string) => ({
    addEventListener(): never {
      throw new Error(`${label} attach blocked`);
    },
    removeEventListener(): never {
      throw new Error(`${label} detach blocked`);
    },
  });

  it('a window whose addEventListener throws is reported and the document listener still attaches', () => {
    const doc = fakeTarget();
    const errors: unknown[] = [];
    let off: (() => void) | undefined;
    expect(() => {
      off = installPageHideFlush(() => {}, {
        window: thrower('window'),
        document: doc.target as never,
        onError: (e) => errors.push(e),
      });
    }).not.toThrow();
    expect((errors[0] as Error).message).toBe('window attach blocked');
    expect(doc.count('visibilitychange')).toBe(1);
    expect(() => off?.()).not.toThrow(); // the detach failure is reported too, never thrown
    expect(errors.map((e) => (e as Error).message)).toEqual([
      'window attach blocked',
      'window detach blocked',
    ]);
    expect(doc.count('visibilitychange')).toBe(0);
  });

  it('a throwing document is isolated from the window, and a throwing reporter or none changes nothing', () => {
    const win = fakeTarget();
    expect(() =>
      installPageHideFlush(() => {}, {
        window: win.target,
        document: thrower('document') as never,
        onError: () => {
          throw new Error('reporter');
        },
      })(),
    ).not.toThrow();
    expect(win.count('pagehide')).toBe(0); // attached then detached
    expect(() =>
      installPageHideFlush(() => {}, { window: thrower('w'), document: thrower('d') as never })(),
    ).not.toThrow();
  });
});

describe('installPageHideFlush', () => {
  it('flushes on pagehide', () => {
    const onHide = vi.fn();
    const win = fakeTarget();
    installPageHideFlush(onHide, { window: win.target });
    win.fire('pagehide');
    expect(onHide).toHaveBeenCalledTimes(1);
  });

  it('flushes when the page becomes HIDDEN — the only callback a killed mobile tab gets', () => {
    const onHide = vi.fn();
    const doc = fakeTarget({ visibilityState: 'hidden' });
    installPageHideFlush(onHide, { document: doc.target });
    doc.fire('visibilitychange');
    expect(onHide).toHaveBeenCalledTimes(1);
  });

  it('does NOT flush when the page becomes VISIBLE', () => {
    // `visibilitychange` fires in both directions. Flushing on every tab focus would upload constantly.
    const onHide = vi.fn();
    const doc = fakeTarget({ visibilityState: 'visible' });
    installPageHideFlush(onHide, { document: doc.target });
    doc.fire('visibilitychange');
    expect(onHide).not.toHaveBeenCalled();
  });

  it('flushes ONCE when hidden is followed by pagehide', () => {
    // The real mobile sequence: `visibilitychange`→hidden, then `pagehide`. Both are the same hide, and
    // the second flush would have nothing to write — but it would still cost a duplicate upload attempt.
    const onHide = vi.fn();
    const win = fakeTarget();
    const doc = fakeTarget({ visibilityState: 'hidden' });
    installPageHideFlush(onHide, { window: win.target, document: doc.target });
    doc.fire('visibilitychange');
    win.fire('pagehide');
    expect(onHide).toHaveBeenCalledTimes(1);
  });

  it('RE-ARMS when the page comes back — a bfcache restore must not be a one-shot', () => {
    // A page restored from the bfcache can be hidden and killed again, any number of times. Coalescing
    // that never resets would flush the first hide of a session and silently nothing after it.
    const onHide = vi.fn();
    const doc = fakeTarget({ visibilityState: 'hidden' });
    installPageHideFlush(onHide, { document: doc.target });
    doc.fire('visibilitychange');
    doc.state.visibilityState = 'visible';
    doc.fire('visibilitychange');
    doc.state.visibilityState = 'hidden';
    doc.fire('visibilitychange');
    expect(onHide).toHaveBeenCalledTimes(2);
  });

  it('does not throw back into the browser’s dispatch when the flush fails', () => {
    // This is a host boundary: the listener runs inside the browser's own event dispatch, at
    // the exact moment the page is going away.
    const onError = vi.fn();
    const win = fakeTarget();
    installPageHideFlush(
      () => {
        throw new Error('flush blew up');
      },
      { window: win.target, onError },
    );
    expect(() => win.fire('pagehide')).not.toThrow();
    expect(onError).toHaveBeenCalled();
  });

  it('removes every listener on uninstall', () => {
    const win = fakeTarget();
    const doc = fakeTarget();
    const uninstall = installPageHideFlush(() => {}, { window: win.target, document: doc.target });
    expect(win.count('pagehide')).toBe(1);
    expect(doc.count('visibilitychange')).toBe(1);
    uninstall();
    expect(win.count('pagehide')).toBe(0);
    expect(doc.count('visibilitychange')).toBe(0);
  });

  it('degrades to a no-op where neither global exists (a worker)', () => {
    const onHide = vi.fn();
    expect(() => installPageHideFlush(onHide, {})()).not.toThrow();
    expect(onHide).not.toHaveBeenCalled();
  });
});

describe('documentVisibility', () => {
  it('reads the live state and subscribes to visibilitychange only, with a working unsubscribe', () => {
    const f = fakeTarget();
    const vis = documentVisibility(f.target);
    const listener = vi.fn();
    expect(vis.isHidden()).toBe(false);
    const off = vis.subscribe(listener);
    expect(f.count('visibilitychange')).toBe(1);
    f.state.visibilityState = 'hidden';
    expect(vis.isHidden()).toBe(true);
    f.fire('visibilitychange');
    expect(listener).toHaveBeenCalledTimes(1);
    off();
    expect(f.count('visibilitychange')).toBe(0);
  });

  it('survives a document whose listeners throw (torn-down frame)', () => {
    const vis = documentVisibility({
      visibilityState: 'visible',
      addEventListener: () => {
        throw new Error('torn down');
      },
      removeEventListener: () => {
        throw new Error('torn down');
      },
    });
    expect(() => vis.subscribe(() => undefined)()).not.toThrow();
    const vis2 = documentVisibility({
      visibilityState: 'visible',
      addEventListener: () => undefined,
      removeEventListener: () => {
        throw new Error('torn down');
      },
    });
    expect(() => vis2.subscribe(() => undefined)()).not.toThrow();
  });
});

describe('documentVisibility failure handling', () => {
  it('an unreadable visibilityState counts as visible', () => {
    const vis = documentVisibility({
      get visibilityState(): DocumentVisibilityState {
        throw new Error('torn down');
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    expect(vis.isHidden()).toBe(false);
  });

  it('when the listener cannot be attached, a hidden tab counts as visible (it could never be told it is back)', () => {
    const vis = documentVisibility({
      visibilityState: 'hidden',
      addEventListener: () => {
        throw new Error('torn down');
      },
      removeEventListener: () => undefined,
    });
    expect(vis.isHidden()).toBe(true); // before the attach attempt it reads the real state
    vis.subscribe(() => undefined);
    expect(vis.isHidden()).toBe(false);
  });
});
