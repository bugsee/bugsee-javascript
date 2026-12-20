import { describe, expect, it, vi } from 'vitest';
import {
  PRESSURE_SAMPLE_INTERVAL_MS,
  type PressureObserverCtor,
  type PressureRecordLike,
  PressureTracker,
  pressureTrackerFor,
  resetPressureTracker,
} from './pressure-tracker';

function mkObserverClass(observe?: () => Promise<void>) {
  const instances: Array<{
    cb: (r: readonly PressureRecordLike[]) => void;
    observe: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];
  const Ctor = class {
    observe = vi.fn(observe ?? (() => Promise.resolve()));
    disconnect = vi.fn();
    constructor(public cb: (r: readonly PressureRecordLike[]) => void) {
      instances.push(this);
    }
  };
  return { Ctor: Ctor as unknown as PressureObserverCtor, instances };
}
const rec = (state: unknown, source: unknown = 'cpu'): PressureRecordLike => ({
  source,
  state,
  time: 1,
});
const flush = (): Promise<void> => Promise.resolve().then(() => Promise.resolve());

const mkTarget = () => {
  const l = new Map<string, Set<() => void>>();
  return {
    addEventListener: (t: string, f: () => void) => {
      const set = l.get(t) ?? new Set<() => void>();
      set.add(f);
      l.set(t, set);
    },
    removeEventListener: (t: string, f: () => void) => void l.get(t)?.delete(f),
    fire: (t: string) =>
      l.get(t)?.forEach((f) => {
        f();
      }),
    count: () => [...l.values()].reduce((n, set) => n + set.size, 0),
  };
};

const liveDoc = () => ({
  ...mkTarget(),
  visibilityState: 'visible',
  hasFocus: (): boolean => true,
});

describe('PressureTracker', () => {
  it('does nothing at construction and nothing without a PressureObserver', () => {
    const { Ctor, instances } = mkObserverClass();
    new PressureTracker({ PressureObserver: Ctor });
    expect(instances).toHaveLength(0);
    const onError = vi.fn();
    const win = mkTarget();
    const t = new PressureTracker({ window: win }, onError);
    const seen: string[] = [];
    const off = t.on('state', (e) => seen.push(e.state));
    expect(win.count()).toBe(0); // no observer, so nothing to keep fresh: no listeners either
    off();
    expect(seen).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
    expect(t.current()).toBeUndefined();
  });

  it('observes cpu at the sample interval on the first subscriber only, and emits the state', async () => {
    const { Ctor, instances } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor });
    const a: string[] = [];
    const b: string[] = [];
    t.on('state', (e) => a.push(e.state));
    t.on('state', (e) => b.push(e.state));
    expect(instances).toHaveLength(1);
    expect(instances[0]?.observe).toHaveBeenCalledTimes(1);
    expect(instances[0]?.observe).toHaveBeenCalledWith('cpu', {
      sampleInterval: PRESSURE_SAMPLE_INTERVAL_MS,
    });
    expect(PRESSURE_SAMPLE_INTERVAL_MS).toBe(1000);
    instances[0]?.cb([rec('fair')]);
    expect(a).toEqual(['fair']);
    expect(b).toEqual(['fair']);
    expect(t.current()).toBe('fair');
    await flush(); // the resolved observe() is a quiet no-op
    expect(a).toEqual(['fair']);
  });

  it('takes the LAST valid cpu record of a batch and ignores other sources and unknown states', () => {
    const { Ctor, instances } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor });
    const seen: string[] = [];
    t.on('state', (e) => seen.push(e.state));
    instances[0]?.cb([rec('serious'), rec('critical', 'gpu'), rec('weird'), rec(undefined)]);
    expect(seen).toEqual(['serious']);
    instances[0]?.cb([rec('critical', 'gpu'), rec(7)]);
    expect(seen).toEqual(['serious']); // nothing usable: no emit
    instances[0]?.cb([rec('nominal'), rec('critical')]);
    expect(seen).toEqual(['serious', 'critical']);
  });

  it('accepts each of the four states', () => {
    const { Ctor, instances } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor });
    const seen: string[] = [];
    t.on('state', (e) => seen.push(e.state));
    for (const s of ['nominal', 'fair', 'serious', 'critical']) instances[0]?.cb([rec(s)]);
    expect(seen).toEqual(['nominal', 'fair', 'serious', 'critical']);
  });

  it('disconnects on the last unsubscribe, ignores late records, keeps the last state, and re-observes on resubscribe', () => {
    const { Ctor, instances } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor });
    const seen: string[] = [];
    const off1 = t.on('state', (e) => seen.push(e.state));
    const off2 = t.on('state', () => {});
    instances[0]?.cb([rec('fair')]);
    off1();
    expect(instances[0]?.disconnect).not.toHaveBeenCalled();
    off2();
    expect(instances[0]?.disconnect).toHaveBeenCalledTimes(1);
    instances[0]?.cb([rec('critical')]); // queued before the disconnect
    expect(t.current()).toBe('fair');
    t.on('state', (e) => seen.push(e.state));
    expect(instances).toHaveLength(2);
    instances[0]?.cb([rec('critical')]); // the OLD observer is dead
    instances[1]?.cb([rec('serious')]);
    expect(seen).toEqual(['fair', 'serious']);
  });

  it('swallows a rejected observe() quietly (permissions policy, unsupported source): no error, no state', async () => {
    const onError = vi.fn();
    const { Ctor, instances } = mkObserverClass(() => Promise.reject(new Error('NotAllowedError')));
    const t = new PressureTracker({ PressureObserver: Ctor }, onError);
    t.on('state', () => {});
    await flush();
    expect(onError).not.toHaveBeenCalled();
    expect(t.current()).toBeUndefined();
    expect(instances[0]?.observe).toHaveBeenCalled();
  });

  it('swallows a synchronously throwing observe()', () => {
    const onError = vi.fn();
    const { Ctor } = mkObserverClass(() => {
      throw new Error('boom');
    });
    const t = new PressureTracker({ PressureObserver: Ctor }, onError);
    expect(() => t.on('state', () => {})).not.toThrow();
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports a throwing constructor and stays inert', () => {
    const onError = vi.fn();
    const Boom = class {
      constructor() {
        throw new Error('ctor');
      }
    } as unknown as PressureObserverCtor;
    const t = new PressureTracker({ PressureObserver: Boom }, onError);
    expect(() => t.on('state', () => {})).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('tolerates a throwing disconnect()', () => {
    const { Ctor, instances } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor });
    const off = t.on('state', () => {});
    instances[0]?.disconnect.mockImplementation(() => {
      throw new Error('x');
    });
    expect(() => off()).not.toThrow();
    t.reset(); // the dead observer was forgotten: not disconnected a second time
    expect(instances[0]?.disconnect).toHaveBeenCalledTimes(1);
  });

  it('a throwing `state` getter is reported and skipped too', () => {
    const onError = vi.fn();
    const { Ctor, instances } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor }, onError);
    const seen: string[] = [];
    t.on('state', (e) => seen.push(e.state));
    const hostile = {
      source: 'cpu',
      get state(): string {
        throw new Error('revoked');
      },
    };
    expect(() => instances[0]?.cb([rec('fair'), hostile])).not.toThrow();
    expect(seen).toEqual(['fair']);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('survives hostile record getters and a throwing subscriber without throwing into the browser', () => {
    const onError = vi.fn();
    const { Ctor, instances } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor }, onError);
    const seen: string[] = [];
    t.on('state', (e) => seen.push(e.state));
    const hostile = {
      get source(): string {
        throw new Error('revoked');
      },
      state: 'critical',
    };
    expect(() => instances[0]?.cb([hostile, rec('fair')])).not.toThrow();
    expect(seen).toEqual(['fair']);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('routes a throwing subscriber to onError without breaking the others', () => {
    const onError = vi.fn();
    const { Ctor, instances } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor }, onError);
    const seen: string[] = [];
    t.on('state', () => {
      throw new Error('subscriber');
    });
    t.on('state', (e) => seen.push(e.state));
    expect(() => instances[0]?.cb([rec('fair')])).not.toThrow();
    expect(seen).toEqual(['fair']);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('reset() disconnects and forgets the state', () => {
    const { Ctor, instances } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor });
    t.on('state', () => {});
    instances[0]?.cb([rec('fair')]);
    t.reset();
    expect(instances[0]?.disconnect).toHaveBeenCalledTimes(1);
    expect(t.current()).toBeUndefined();
    instances[0]?.cb([rec('critical')]);
    expect(t.current()).toBeUndefined();
  });

  it('rebind replaces the reporter and the constructor, but undefined never clobbers', () => {
    const first = mkObserverClass();
    const second = mkObserverClass();
    const e1 = vi.fn();
    const e2 = vi.fn();
    const t = new PressureTracker({ PressureObserver: first.Ctor }, e1);
    t.rebind({}); // keeps both
    const off = t.on('state', () => {});
    expect(first.instances).toHaveLength(1);
    off();
    t.rebind({ PressureObserver: second.Ctor }, e2);
    const seen: string[] = [];
    t.on('state', (e) => seen.push(e.state));
    expect(second.instances).toHaveLength(1);
    second.instances[0]?.cb([rec('fair')]);
    expect(seen).toEqual(['fair']);
    expect(first.instances).toHaveLength(1);
    // the latest reporter receives errors, the replaced one does not
    const hostile = {
      get source(): string {
        throw new Error('revoked');
      },
    };
    second.instances[0]?.cb([hostile]);
    expect(e2).toHaveBeenCalledTimes(1);
    expect(e1).not.toHaveBeenCalled();
  });
});

describe('PressureTracker.currentLive', () => {
  const doc = (visibilityState: unknown, focus: unknown) => ({
    visibilityState: visibilityState as string,
    hasFocus: (): boolean => focus as boolean,
  });
  const withState = (document: object | undefined, onError?: (e: unknown) => void) => {
    const { Ctor, instances } = mkObserverClass();
    const t = new PressureTracker(
      { PressureObserver: Ctor, ...(document !== undefined ? { document } : {}) },
      onError,
    );
    t.on('state', () => {});
    return { t, instances };
  };

  it('answers the last state only while the document is visible AND focused', () => {
    const { t, instances } = withState(doc('visible', true));
    expect(t.currentLive()).toBeUndefined(); // no record yet
    instances[0]?.cb([rec('serious')]);
    expect(t.currentLive()).toBe('serious');
  });

  it.each([
    ['hidden', doc('hidden', true)],
    ['unfocused', doc('visible', false)],
    ['no document', undefined],
    ['no hasFocus', { visibilityState: 'visible' }],
    ['no visibilityState', { hasFocus: (): boolean => true }],
    ['non-boolean focus', doc('visible', 1)],
  ])('answers undefined when %s', (_label, document) => {
    const { t, instances } = withState(document as object | undefined);
    instances[0]?.cb([rec('serious')]);
    expect(t.current()).toBe('serious');
    expect(t.currentLive()).toBeUndefined();
  });

  it('reports a throwing document read and answers undefined', () => {
    const onError = vi.fn();
    const hostile = {
      get visibilityState(): string {
        throw new Error('torn down');
      },
      hasFocus: (): boolean => true,
    };
    const { t, instances } = withState(hostile, onError);
    instances[0]?.cb([rec('fair')]);
    expect(t.currentLive()).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('calls hasFocus as a METHOD of the document (a real document throws when it is detached)', () => {
    const real = {
      visibilityState: 'visible',
      hasFocus(this: unknown): boolean {
        if (this !== real) throw new TypeError('Illegal invocation');
        return true;
      },
    };
    const { t, instances } = withState(real);
    instances[0]?.cb([rec('fair')]);
    expect(t.currentLive()).toBe('fair');
  });

  it('does not re-state a state retained from before a stop until the new observer delivers', () => {
    const { Ctor, instances } = mkObserverClass();
    const t = new PressureTracker({
      PressureObserver: Ctor,
      document: doc('visible', true),
    });
    const off = t.on('state', () => {});
    instances[0]?.cb([rec('critical')]);
    expect(t.currentLive()).toBe('critical');
    off();
    t.on('state', () => {});
    expect(t.current()).toBe('critical'); // retained
    expect(t.currentLive()).toBeUndefined(); // but not the one in force
    instances[1]?.cb([rec('nominal')]);
    expect(t.currentLive()).toBe('nominal');
  });

  it('a blur makes the state outdated until the next record', () => {
    const win = mkTarget();
    const { Ctor, instances } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor, window: win, document: liveDoc() });
    t.on('state', () => {});
    instances[0]?.cb([rec('fair')]);
    expect(t.currentLive()).toBe('fair');
    win.fire('blur');
    expect(t.currentLive()).toBeUndefined();
    expect(instances).toHaveLength(1); // a blur alone does not re-observe
    instances[0]?.cb([rec('serious')]);
    expect(t.currentLive()).toBe('serious');
  });

  it.each([
    ['focus', 'win'],
    ['visibilitychange', 'doc'],
  ] as const)('a %s observes AGAIN with a new observer, so a steady state is re-delivered', (event, host) => {
    const win = mkTarget();
    const document = liveDoc();
    const { Ctor, instances } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor, window: win, document });
    t.on('state', () => {});
    instances[0]?.cb([rec('fair')]);
    win.fire('blur');
    expect(t.currentLive()).toBeUndefined();
    (host === 'win' ? win : document).fire(event);
    expect(instances).toHaveLength(2);
    expect(instances[0]?.disconnect).toHaveBeenCalledTimes(1);
    expect(instances[1]?.observe).toHaveBeenCalledWith('cpu', {
      sampleInterval: PRESSURE_SAMPLE_INTERVAL_MS,
    });
    expect(t.currentLive()).toBeUndefined(); // nothing from the new observer yet
    instances[0]?.cb([rec('critical')]); // the old observer is dead
    expect(t.currentLive()).toBeUndefined();
    instances[1]?.cb([rec('fair')]);
    expect(t.currentLive()).toBe('fair');
  });

  it('a re-observation whose constructor now throws is reported, the tracker keeps listening, and the dead observer is no longer re-stated', () => {
    const onError = vi.fn();
    const win = mkTarget();
    const document = liveDoc();
    let throwNow = false;
    const callbacks: Array<(r: unknown[]) => void> = [];
    const Flaky = class {
      observe = vi.fn(() => Promise.resolve());
      disconnect = vi.fn();
      constructor(cb: (r: unknown[]) => void) {
        if (throwNow) throw new Error('later');
        callbacks.push(cb);
      }
    } as unknown as PressureObserverCtor;
    const t = new PressureTracker({ PressureObserver: Flaky, window: win, document }, onError);
    t.on('state', () => {});
    callbacks[0]?.([rec('fair')]);
    expect(t.currentLive()).toBe('fair');
    throwNow = true;
    document.fire('visibilitychange');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(win.count()).toBe(2);
    expect(t.currentLive()).toBeUndefined(); // no observer is alive to vouch for the state
  });

  it('listens only while active and removes its listeners on the last unsubscribe and on reset', () => {
    const win = mkTarget();
    const document = { ...mkTarget(), visibilityState: 'visible', hasFocus: (): boolean => true };
    const { Ctor } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor, window: win, document });
    expect(win.count() + document.count()).toBe(0);
    const off = t.on('state', () => {});
    expect(win.count()).toBe(2);
    expect(document.count()).toBe(1);
    off();
    expect(win.count() + document.count()).toBe(0);
    t.on('state', () => {});
    expect(win.count() + document.count()).toBe(3);
    t.reset();
    expect(win.count() + document.count()).toBe(0);
  });

  it('rebind hands the tracker the latest window; undefined never clobbers it', () => {
    const win = mkTarget();
    const { Ctor } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor });
    t.rebind({ window: win });
    t.rebind({});
    t.on('state', () => {});
    expect(win.count()).toBe(2);
  });

  it('a running tracker moves its listeners to a rebound document and window', () => {
    const win1 = mkTarget();
    const doc1 = { ...mkTarget(), visibilityState: 'visible', hasFocus: (): boolean => true };
    const { Ctor, instances } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor, window: win1, document: doc1 });
    t.on('state', () => {});
    const win2 = mkTarget();
    const doc2 = { ...mkTarget(), visibilityState: 'visible', hasFocus: (): boolean => true };
    t.rebind({ window: win2, document: doc2 });
    expect(win1.count() + doc1.count()).toBe(0);
    expect(win2.count()).toBe(2);
    expect(doc2.count()).toBe(1);
    instances[0]?.cb([rec('fair')]);
    doc2.fire('visibilitychange');
    expect(t.currentLive()).toBeUndefined();
    t.rebind({ window: win2, document: doc2 }); // same targets: nothing to move
    expect(win2.count()).toBe(2);
    t.reset();
    expect(win2.count() + doc2.count()).toBe(0);
  });

  it('a running tracker follows a rebound window alone', () => {
    const win1 = mkTarget();
    const doc = { ...mkTarget(), visibilityState: 'visible', hasFocus: (): boolean => true };
    const { Ctor } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor, window: win1, document: doc });
    t.on('state', () => {});
    const win2 = mkTarget();
    t.rebind({ window: win2 });
    expect(win1.count()).toBe(0);
    expect(win2.count()).toBe(2);
    expect(doc.count()).toBe(1);
  });

  it('a running tracker follows a rebound document alone', () => {
    const win = mkTarget();
    const doc1 = liveDoc();
    const { Ctor } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor, window: win, document: doc1 });
    t.on('state', () => {});
    const doc2 = liveDoc();
    t.rebind({ document: doc2 });
    expect(doc1.count()).toBe(0);
    expect(doc2.count()).toBe(1);
    expect(win.count()).toBe(2);
  });

  it('rebinding a STOPPED tracker attaches nothing, and the next run leaves nothing behind', () => {
    const win1 = mkTarget();
    const { Ctor } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor, window: win1 });
    t.on('state', () => {})();
    const win2 = mkTarget();
    t.rebind({ window: win2 });
    expect(win2.count()).toBe(0);
    const off = t.on('state', () => {});
    expect(win2.count()).toBe(2);
    off();
    expect(win1.count() + win2.count()).toBe(0);
  });

  it('attaches no listeners when the observer constructor throws', () => {
    const win = mkTarget();
    const Boom = class {
      constructor() {
        throw new Error('ctor');
      }
    } as unknown as PressureObserverCtor;
    const t = new PressureTracker({ PressureObserver: Boom, window: win }, () => {});
    t.on('state', () => {});
    expect(win.count()).toBe(0);
  });

  it('a hostile addEventListener / removeEventListener is reported, never thrown', () => {
    const onError = vi.fn();
    const boom = (): void => {
      throw new Error('torn down');
    };
    const { Ctor } = mkObserverClass();
    const t = new PressureTracker(
      { PressureObserver: Ctor, window: { addEventListener: boom, removeEventListener: boom } },
      onError,
    );
    let off = (): void => {};
    expect(() => {
      off = t.on('state', () => {});
    }).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(2); // add (blur, focus)
    expect(() => off()).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(4); // remove
  });

  it('rebind replaces the document and the reporter', () => {
    const onError = vi.fn();
    const { Ctor, instances } = mkObserverClass();
    const t = new PressureTracker({ PressureObserver: Ctor, document: doc('hidden', true) });
    t.on('state', () => {});
    instances[0]?.cb([rec('fair')]);
    expect(t.currentLive()).toBeUndefined();
    t.rebind({ document: doc('visible', true) }, onError);
    expect(t.currentLive()).toBe('fair');
    t.rebind({
      document: {
        get visibilityState(): string {
          throw new Error('x');
        },
      },
    });
    expect(t.currentLive()).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1); // the replaced reporter received it
    t.rebind({ document: doc('visible', true) });
    t.rebind({}); // undefined never clobbers the document
    expect(t.currentLive()).toBe('fair');
  });
});

describe('pressureTrackerFor', () => {
  it('is one tracker per window, rebound by every call, and resettable', () => {
    const win = {};
    const a = mkObserverClass();
    const b = mkObserverClass();
    const t1 = pressureTrackerFor({ window: win, PressureObserver: a.Ctor });
    const t2 = pressureTrackerFor({ window: win, PressureObserver: b.Ctor });
    expect(t2).toBe(t1);
    t1.on('state', () => {});
    expect(b.instances).toHaveLength(1); // the latest launch's constructor
    expect(a.instances).toHaveLength(0);
    resetPressureTracker({ window: win });
    expect(b.instances[0]?.disconnect).toHaveBeenCalled();
    expect(pressureTrackerFor({ window: win })).not.toBe(t1);
  });

  it('falls back to the env object as key without a window, and without a PressureObserver', () => {
    const env = {};
    const t = pressureTrackerFor(env);
    expect(pressureTrackerFor(env)).toBe(t);
    t.on('state', () => {})();
    expect(t.current()).toBeUndefined();
    resetPressureTracker(env);
  });
});
