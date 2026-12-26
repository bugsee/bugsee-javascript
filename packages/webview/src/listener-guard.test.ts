import { describe, expect, it, vi } from 'vitest';
import {
  createListenerGuard,
  findRunningGuard,
  publishGuard,
  REARM_MARKER,
  retireGuard,
} from './listener-guard';

type L = (event?: unknown) => void;

/** A DOM-faithful event target: a listener is registered once per (type, listener, capture); `erase()` is what `document.open()` does. */
class Target {
  readonly map = new Map<string, Set<L>>();
  addEventListener(type: string, listener: L, _options?: unknown): void {
    let set = this.map.get(type);
    if (set === undefined) {
      set = new Set();
      this.map.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: L, _options?: unknown): void {
    this.map.get(type)?.delete(listener);
  }
  dispatchEvent(event: { type: string }): boolean {
    for (const l of [...(this.map.get(event.type) ?? [])]) l(event);
    return true;
  }
  erase(): void {
    this.map.clear();
  }
  count(type: string): number {
    return this.map.get(type)?.size ?? 0;
  }
}

class FakeObserver {
  static all: FakeObserver[] = [];
  disconnected = false;
  constructor(readonly cb: () => void) {
    FakeObserver.all.push(this);
  }
  observe(): void {}
  disconnect(): void {
    this.disconnected = true;
  }
}

function dom() {
  FakeObserver.all = [];
  const win = Object.assign(new Target(), {
    Event: class {
      constructor(readonly type: string) {}
    },
    MutationObserver: FakeObserver,
  });
  const doc = Object.assign(new Target(), {
    writes: 0,
    open(): string {
      win.erase();
      doc.erase();
      return 'opened';
    },
    write(): void {
      doc.writes += 1;
    },
    writeln(): void {},
    close(): void {},
  });
  return { win, doc };
}

const sdkListeners = (win: Target, doc: Target) => {
  const onFocus = vi.fn();
  const onError = vi.fn();
  doc.addEventListener('focusin', onFocus);
  win.addEventListener('error', onError);
  return { onFocus, onError };
};

describe('createListenerGuard', () => {
  it('re-attaches the SDK listeners (and only those) after document.open() erased them', () => {
    const { win, doc } = dom();
    const guard = createListenerGuard(win as never, doc as never);
    guard.begin();
    const sdk = sdkListeners(win, doc);
    guard.end();
    const page = vi.fn();
    doc.addEventListener('click', page);
    expect(doc.open()).toBe('opened'); // the wrapper passes the result through
    expect(doc.count('focusin')).toBe(1);
    expect(win.count('error')).toBe(1);
    expect(doc.count('click')).toBe(0); // the page's own listener stays erased: the spec's behaviour is the page's to expect
    doc.dispatchEvent({ type: 'focusin' });
    win.dispatchEvent({ type: 'error' });
    expect(sdk.onFocus).toHaveBeenCalledTimes(1);
    expect(sdk.onError).toHaveBeenCalledTimes(1);
    expect(page).not.toHaveBeenCalled();
  });

  it('does nothing visible when nothing was erased: no listener is added twice', () => {
    const { win, doc } = dom();
    const guard = createListenerGuard(win as never, doc as never);
    guard.begin();
    sdkListeners(win, doc);
    guard.end();
    doc.write();
    doc.writeln();
    doc.close();
    expect(doc.writes).toBe(1);
    expect(doc.count('focusin')).toBe(1);
    expect(win.count('error')).toBe(1);
  });

  it('re-arms after a write that erased them (the implicit open of a loaded document)', () => {
    const { win, doc } = dom();
    const guard = createListenerGuard(win as never, doc as never);
    guard.begin();
    sdkListeners(win, doc);
    guard.end();
    doc.write = (() => {
      win.erase();
      doc.erase();
      doc.writes += 1;
    }) as never;
    // the guard wrapped the ORIGINAL write at begin(); the page's later replacement bypasses it, so the DOM-side detection must catch it
    doc.write();
    expect(doc.count('focusin')).toBe(0);
    for (const o of FakeObserver.all) o.cb();
    expect(doc.count('focusin')).toBe(1);
    expect(win.count('error')).toBe(1);
  });

  it('survives a page that replaces document.open with its own wrapper: the document mutation re-arms', () => {
    const { win, doc } = dom();
    const guard = createListenerGuard(win as never, doc as never);
    guard.begin();
    sdkListeners(win, doc);
    guard.end();
    const guarded = doc.open;
    doc.open = function (this: unknown) {
      return guarded.call(this);
    } as never;
    const original = Object.getPrototypeOf(doc);
    void original;
    // a page wrapper that erases without going through our wrapper at all
    doc.open = (() => {
      win.erase();
      doc.erase();
      return 'page';
    }) as never;
    expect(doc.open()).toBe('page');
    expect(doc.count('focusin')).toBe(0);
    for (const o of FakeObserver.all) o.cb();
    expect(doc.count('focusin')).toBe(1);
    expect(win.count('error')).toBe(1);
  });

  it('forgets a listener the SDK removed itself before the rewrite, and one removed with another capture flag stays', () => {
    const { win, doc } = dom();
    const guard = createListenerGuard(win as never, doc as never);
    guard.begin();
    const a = vi.fn();
    const b = vi.fn();
    doc.addEventListener('keydown', a as never, true as never);
    doc.addEventListener('keyup', b as never);
    doc.removeEventListener('keydown', a as never, true as never);
    doc.removeEventListener('keyup', b as never, true as never); // capture differs: the registration is still there
    guard.end();
    doc.open();
    expect(doc.count('keydown')).toBe(0);
    expect(doc.count('keyup')).toBe(1);
  });

  it('passes capture options through when it re-adds', () => {
    const { win, doc } = dom();
    const seen: unknown[] = [];
    const add = win.addEventListener.bind(win);
    win.addEventListener = ((type: string, l: L, o?: unknown) => {
      seen.push([type, o]);
      add(type, l);
    }) as never;
    const guard = createListenerGuard(win as never, doc as never);
    guard.begin();
    win.addEventListener('scroll', (() => {}) as never, { capture: true, passive: true } as never);
    guard.end();
    seen.length = 0;
    doc.open();
    expect(seen).toContainEqual(['scroll', { capture: true, passive: true }]);
  });

  it('end() puts the original addEventListener back (own property or prototype), and stops recording', () => {
    const { win, doc } = dom();
    const protoAdd = Target.prototype.addEventListener;
    const guard = createListenerGuard(win as never, doc as never);
    guard.begin();
    expect(Object.hasOwn(win, 'addEventListener')).toBe(true);
    guard.end();
    guard.end(); // idempotent
    expect(Object.hasOwn(win, 'addEventListener')).toBe(false);
    expect(win.addEventListener).toBe(protoAdd);
    expect(Object.hasOwn(win, 'removeEventListener')).toBe(false); // neither wrapper outlives the launch window
    win.addEventListener('late', (() => {}) as never); // after end: not recorded
    doc.open();
    expect(win.count('late')).toBe(0);
  });

  it('restores an OWN addEventListener that was there before', () => {
    const { win, doc } = dom();
    const own = vi.fn();
    (win as unknown as { addEventListener: unknown }).addEventListener = own;
    const guard = createListenerGuard(win as never, doc as never);
    guard.begin();
    guard.end();
    expect(win.addEventListener).toBe(own);
  });

  it('dispose() restores the document methods, drops the probes and observer, and stops re-arming', () => {
    const { win, doc } = dom();
    const open = doc.open;
    const guard = createListenerGuard(win as never, doc as never);
    guard.begin();
    sdkListeners(win, doc);
    guard.end();
    expect(doc.open).not.toBe(open);
    guard.dispose();
    guard.dispose(); // idempotent
    expect(doc.open).toBe(open);
    expect(FakeObserver.all).toHaveLength(1);
    expect(FakeObserver.all.every((o) => o.disconnected)).toBe(true);
    expect(win.count('__bugsee_alive__')).toBe(0);
    expect(doc.count('__bugsee_alive__')).toBe(0);
    doc.open();
    expect(doc.count('focusin')).toBe(0); // stopped: nothing is brought back
    guard.rearm();
    guard.begin(); // a disposed guard never records again
    expect(win.addEventListener).toBe(Target.prototype.addEventListener);
  });

  it('without a way to probe (no Event constructor) it re-adds unconditionally', () => {
    const { win, doc } = dom();
    (win as unknown as { Event?: unknown }).Event = undefined;
    const guard = createListenerGuard(win as never, doc as never);
    guard.begin();
    sdkListeners(win, doc);
    guard.end();
    doc.open();
    expect(doc.count('focusin')).toBe(1);
    expect(win.count('error')).toBe(1);
  });

  it('a sentinel that still fires means nothing is replayed (probe hit)', () => {
    const { win, doc } = dom();
    let adds = 0;
    const real = doc.addEventListener.bind(doc);
    (doc as unknown as { addEventListener: unknown }).addEventListener = (t: string, l: L) => {
      adds += 1;
      real(t, l);
    };
    const guard = createListenerGuard(win as never, doc as never);
    guard.begin();
    doc.addEventListener('keydown', (() => {}) as never);
    guard.end();
    adds = 0;
    doc.write(); // nothing was erased: the probe is heard, so the replay is skipped
    expect(adds).toBe(0);
    doc.open(); // erased: the probe is not heard, the replay runs
    expect(adds).toBeGreaterThan(0);
  });

  it('works on a window only, or a document only, and ignores a target that cannot listen', () => {
    const { win, doc } = dom();
    const g1 = createListenerGuard(win as never, undefined);
    g1.begin();
    win.addEventListener('x', (() => {}) as never);
    g1.end();
    win.erase();
    g1.rearm();
    expect(win.count('x')).toBe(1);
    const g2 = createListenerGuard({} as never, doc as never);
    g2.begin();
    g2.end();
    g2.rearm();
    const g3 = createListenerGuard(undefined, undefined);
    g3.begin();
    g3.rearm();
    g3.dispose();
  });

  it('a hostile target (a throwing accessor) is not guarded and never throws out; the error goes to onError', () => {
    const { win, doc } = dom();
    const hostile = {};
    Object.defineProperty(hostile, 'addEventListener', {
      get() {
        throw new Error('hostile page');
      },
    });
    const onError = vi.fn();
    const guard = createListenerGuard(hostile as never, doc as never, onError);
    expect(() => {
      guard.begin();
      guard.end();
      guard.rearm();
      guard.dispose();
    }).not.toThrow();
    expect(onError).toHaveBeenCalled();
    void win;
  });

  it('a target whose own-property lookup throws is left alone at begin and at end, and a check after dispose does nothing', () => {
    const { win, doc } = dom();
    const hostile = new Proxy(win, {
      getOwnPropertyDescriptor() {
        throw new Error('hostile page');
      },
    });
    const onError = vi.fn();
    const guard = createListenerGuard(hostile as never, doc as never, onError);
    guard.begin();
    guard.end();
    expect(onError).toHaveBeenCalled();
    guard.dispose();
    for (const o of FakeObserver.all) o.cb(); // the observer was disconnected, but a queued callback may still arrive
    expect(doc.count('focusin')).toBe(0);
  });

  it('a listener whose re-add throws is reported and does not stop the others', () => {
    const { win, doc } = dom();
    const onError = vi.fn();
    let failing = false;
    const real = win.addEventListener.bind(win);
    (win as unknown as { addEventListener: unknown }).addEventListener = (type: string, l: L) => {
      if (failing && type === 'a') {
        throw new Error('boom');
      }
      real(type, l);
    };
    const guard = createListenerGuard(win as never, doc as never, onError);
    guard.begin();
    win.addEventListener('a', (() => {}) as never);
    win.addEventListener('b', (() => {}) as never);
    guard.end();
    win.erase();
    failing = true;
    guard.rearm();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(win.count('b')).toBe(1);
  });

  it('a probe that cannot run (a throwing dispatchEvent, a replaced Event) is reported and the listeners are re-attached anyway', () => {
    const { win, doc } = dom();
    const onError = vi.fn();
    const guard = createListenerGuard(win as never, doc as never, onError);
    guard.begin();
    sdkListeners(win, doc);
    guard.end();
    doc.dispatchEvent = () => {
      throw new Error('no dispatch');
    };
    expect(doc.open()).toBe('opened');
    expect(onError).toHaveBeenCalled();
    expect(doc.count('focusin')).toBe(1);
    expect(win.count('error')).toBe(1);
  });

  it('a document method that throws still gets the check, and the throw reaches the caller', () => {
    const { win, doc } = dom();
    const guard = createListenerGuard(win as never, doc as never);
    doc.write = () => {
      throw new Error('page write');
    };
    guard.begin();
    sdkListeners(win, doc);
    guard.end();
    win.erase();
    doc.erase();
    expect(() => doc.write()).toThrow('page write');
    expect(doc.count('focusin')).toBe(1);
  });

  it('a document that lacks some methods, or whose property cannot be redefined, is tolerated', () => {
    const { win } = dom();
    const bare = Object.assign(new Target(), {});
    const g = createListenerGuard(win as never, bare as never);
    g.begin();
    g.end();
    g.dispose();
    const frozen = Object.freeze(Object.assign(new Target(), { open: () => 'x' }));
    const onError = vi.fn();
    const g2 = createListenerGuard(win as never, frozen as never, onError);
    expect(() => {
      g2.begin();
      g2.dispose();
    }).not.toThrow();
  });
});

describe('createListenerGuard - lifecycle edges', () => {
  it('a listener the SDK removes DURING the launch window is forgotten; one removed AFTER end() is a known limit (re-added until stop)', () => {
    const { win, doc } = dom();
    const guard = createListenerGuard(win as never, doc as never);
    guard.begin();
    const gone = vi.fn();
    win.addEventListener('visibilitychange', gone as never);
    win.removeEventListener('visibilitychange', gone as never);
    const late = vi.fn();
    win.addEventListener('error', late as never);
    guard.end();
    win.removeEventListener('error', late as never); // after end(): not tracked
    doc.open();
    expect(win.count('visibilitychange')).toBe(0);
    expect(win.count('error')).toBe(1); // the documented limit
  });

  it('restores a page-own removeEventListener at end()', () => {
    const { win, doc } = dom();
    const own = vi.fn();
    (win as unknown as { removeEventListener: unknown }).removeEventListener = own;
    const guard = createListenerGuard(win as never, doc as never);
    guard.begin();
    expect(win.removeEventListener).not.toBe(own);
    guard.end();
    expect(win.removeEventListener).toBe(own);
  });

  it('closes the recording window by itself when launch threw before calling end()', async () => {
    const { win, doc } = dom();
    const guard = createListenerGuard(win as never, doc as never);
    const open = doc.open;
    guard.begin(); // ... and `launch` throws here, never reaching end()
    expect(Object.hasOwn(win, 'addEventListener')).toBe(true);
    expect(doc.open).not.toBe(open);
    await Promise.resolve();
    expect(Object.hasOwn(win, 'addEventListener')).toBe(false);
    expect(doc.open).toBe(open); // torn down whole: nothing of a failed launch stays on the page
    expect(FakeObserver.all.every((o) => o.disconnected)).toBe(true);
    win.addEventListener('page', (() => {}) as never); // not recorded
    win.erase();
    guard.rearm();
    expect(win.count('page')).toBe(0);
  });

  it('dispose() leaves a document method that the page replaced after launch alone, and restores its own', () => {
    const { win, doc } = dom();
    const guard = createListenerGuard(win as never, doc as never);
    guard.begin();
    guard.end();
    const pageWrite = vi.fn();
    doc.write = pageWrite as never; // a postscribe-style library wrapping the wrapper's slot
    const ownOpen = doc.open;
    guard.dispose();
    expect(doc.write).toBe(pageWrite);
    expect(doc.open).not.toBe(ownOpen); // restored to the original
  });

  it('two guards on one document: the first dispose does not delete the second guard wrapper', () => {
    const { win, doc } = dom();
    const first = createListenerGuard(win as never, doc as never);
    first.begin();
    first.end();
    const second = createListenerGuard(win as never, doc as never);
    second.begin();
    sdkListeners(win, doc);
    second.end();
    first.dispose();
    win.erase();
    doc.erase();
    doc.close(); // still wrapped by the second guard
    expect(doc.count('focusin')).toBe(1);
    second.dispose();
  });
});

describe('the cross-copy marker', () => {
  const guardOf = () => {
    const { win, doc } = dom();
    return { win, guard: createListenerGuard(win as never, doc as never), doc };
  };

  it('a second copy finds the running guard through a non-configurable, non-writable marker and re-arms it', () => {
    const { win, doc, guard } = guardOf();
    guard.begin();
    doc.addEventListener('focusin', (() => {}) as never);
    guard.end();
    publishGuard(win, guard);
    const descriptor = Object.getOwnPropertyDescriptor(win, REARM_MARKER);
    expect(descriptor?.configurable).toBe(false);
    expect(descriptor?.writable).toBe(false);
    expect(descriptor?.enumerable).toBe(false);
    expect(() => {
      Object.defineProperty(win, REARM_MARKER, { value: {} });
    }).toThrow(TypeError);
    expect(Object.isFrozen(descriptor?.value)).toBe(true);
    doc.erase();
    const found = findRunningGuard(win);
    expect(found).toBeDefined();
    found?.rearm();
    expect(doc.count('focusin')).toBe(1);
    retireGuard(guard);
  });

  it('is not found once the launch stopped, and a relaunch in the same window is found again', () => {
    const { win, guard } = guardOf();
    publishGuard(win, guard);
    expect(findRunningGuard(win)?.alive()).toBe(true);
    retireGuard(guard);
    expect(findRunningGuard(win)).toBeUndefined();
    const { guard: next } = guardOf();
    publishGuard(win, next); // the marker stays the first one; the holder follows the new guard
    expect(findRunningGuard(win)).toBeDefined();
    retireGuard(guard); // a stale guard does not retire the newer launch
    expect(findRunningGuard(win)).toBeDefined();
    retireGuard(next);
    expect(findRunningGuard(win)).toBeUndefined();
  });

  it('ignores a marker that is not shaped like a handle, and a window that cannot be read', () => {
    const win = {} as Record<string, unknown>;
    expect(findRunningGuard(undefined)).toBeUndefined();
    expect(findRunningGuard(win)).toBeUndefined();
    win[REARM_MARKER] = { alive: () => true };
    expect(findRunningGuard(win)).toBeUndefined();
    win[REARM_MARKER] = null;
    expect(findRunningGuard(win)).toBeUndefined();
    const hostile = {};
    Object.defineProperty(hostile, REARM_MARKER, {
      get() {
        throw new Error('x');
      },
    });
    expect(findRunningGuard(hostile)).toBeUndefined();
    const { guard } = guardOf();
    expect(() => publishGuard(undefined, guard)).not.toThrow();
    expect(() => publishGuard(Object.freeze({}), guard)).not.toThrow();
    retireGuard(guard);
  });

  it('supersede runs the running copy retire hook; with none, or after the guard was retired, it does nothing', () => {
    const { win, guard } = guardOf();
    const retire = vi.fn();
    publishGuard(win, guard, retire);
    findRunningGuard(win)?.supersede();
    expect(retire).toHaveBeenCalledTimes(1);
    retireGuard(guard); // the owner stopped: the hook is forgotten with the holder
    const handle = (win as unknown as Record<string, { supersede(): void }>)[REARM_MARKER];
    handle?.supersede();
    expect(retire).toHaveBeenCalledTimes(1);
    const { guard: bare } = guardOf();
    publishGuard(win, bare); // no hook: supersede is a no-op, not an error
    expect(() => findRunningGuard(win)?.supersede()).not.toThrow();
    retireGuard(bare);
  });

  it('a later publish adopts the marker: the handle then answers for the NEW holder, and a malformed adopt is ignored', () => {
    const { win, guard } = guardOf();
    publishGuard(win, guard);
    const handle = (
      win as unknown as Record<string, { adopt(e: unknown): void; alive(): boolean }>
    )[REARM_MARKER] as { adopt(e: unknown): void; alive(): boolean };
    const before = handle.alive();
    handle.adopt(null);
    handle.adopt({ alive: () => false });
    expect(handle.alive()).toBe(before); // nothing malformed took the slot
    const entry = { alive: () => false, rearm: () => undefined, supersede: () => undefined };
    handle.adopt(entry);
    expect(handle.alive()).toBe(false);
    expect(findRunningGuard(win)).toBeUndefined();
  });

  it('a planted marker (no adopt, or null) is left alone by publishGuard, and the page supersede is the page own', () => {
    const win = {} as Record<string, unknown>;
    const pageSupersede = vi.fn();
    Object.defineProperty(win, REARM_MARKER, {
      value: Object.freeze({ alive: () => true, rearm: () => undefined, supersede: pageSupersede }),
    });
    const { guard } = guardOf();
    expect(() => publishGuard(win, guard)).not.toThrow();
    findRunningGuard(win)?.supersede();
    expect(pageSupersede).toHaveBeenCalledTimes(1);
    retireGuard(guard);
    const nullMarker = {} as Record<string, unknown>;
    Object.defineProperty(nullMarker, REARM_MARKER, { value: null });
    expect(() => publishGuard(nullMarker, guard)).not.toThrow();
    retireGuard(guard);
  });
});
