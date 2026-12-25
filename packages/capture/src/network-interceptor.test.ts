import { createMultiKeyEmitter, type MultiKeyEmitter } from '@bugsee/core';
import type { NetworkEvent, NetworkStage } from '@bugsee/protocol';
import { describe, expect, it } from 'vitest';
import { createFetchInterceptor, type FetchTarget } from './fetch-interceptor';
import { createNetworkInterceptor } from './network-interceptor';
import type { RequestDecorator } from './request-decorator';

// A source that is also RequestDecoratable (like the fetch/xhr leaves), recording add/remove.
function mkDecoratableSource() {
  const added: RequestDecorator[] = [];
  const removed: RequestDecorator[] = [];
  const source = Object.assign(createMultiKeyEmitter<Record<NetworkStage, NetworkEvent>>(), {
    addRequestDecorator(decorator: RequestDecorator) {
      added.push(decorator);
      return () => removed.push(decorator);
    },
  });
  return { source, added, removed };
}

type FetchFn = (input: unknown, init?: unknown) => Promise<unknown>;
const mkSource = (): MultiKeyEmitter<Record<NetworkStage, NetworkEvent>> => createMultiKeyEmitter();
const netEvent = (over: Partial<NetworkEvent> = {}): NetworkEvent => ({
  timestamp: 1,
  id: 'n',
  sequence: 'n',
  mechanism: 'fetch',
  url: 'u',
  method: 'GET',
  type: 'complete',
  ...over,
});

describe('createNetworkInterceptor (umbrella)', () => {
  it('is named "network"', () => {
    expect(createNetworkInterceptor().name).toBe('network');
  });

  it('forwards events from every source to its subscribers (stage + event)', () => {
    const a = mkSource();
    const b = mkSource();
    const umbrella = createNetworkInterceptor(a, b);
    const seen: Array<[NetworkStage, NetworkEvent]> = [];
    umbrella.onAny((stage, event) => seen.push([stage, event]));
    const evA = netEvent({ type: 'before', url: 'a' });
    const evB = netEvent({ type: 'complete', url: 'b' });
    a.emit('before', evA);
    b.emit('complete', evB);
    expect(seen).toEqual([
      ['before', evA],
      ['complete', evB],
    ]);
  });

  it('supports per-stage subscription on the umbrella', () => {
    const a = mkSource();
    const umbrella = createNetworkInterceptor(a);
    const completes: NetworkEvent[] = [];
    umbrella.on('complete', (e) => completes.push(e));
    a.emit('before', netEvent({ type: 'before' })); // other stage → not delivered to on('complete')
    const ev = netEvent({ type: 'complete' });
    a.emit('complete', ev);
    expect(completes).toEqual([ev]);
  });

  it('only forwards while active (subscribes to sources on activate, unsubscribes on deactivate)', () => {
    const a = mkSource();
    const umbrella = createNetworkInterceptor(a);
    const seen: NetworkEvent[] = [];
    a.emit('complete', netEvent({ url: '0' })); // umbrella idle → not subscribed to a → not forwarded
    const off = umbrella.onAny((_stage, event) => seen.push(event)); // activate → subscribe to a
    a.emit('complete', netEvent({ url: '1' })); // forwarded
    off(); // last subscriber gone → deactivate → unsubscribe from a
    a.emit('complete', netEvent({ url: '2' })); // not forwarded
    expect(seen.map((e) => e.url)).toEqual(['1']);
  });

  it('cascades activation: subscribing to the umbrella activates a real sub-interceptor', () => {
    const impl: FetchFn = async () => ({
      status: 200,
      statusText: 'OK',
      redirected: false,
      headers: {},
    });
    let current: FetchFn = impl;
    const target: FetchTarget = {
      get: () => current,
      set: (fn) => {
        current = fn;
      },
    };
    const fetchIc = createFetchInterceptor({ target });
    const umbrella = createNetworkInterceptor(fetchIc);
    expect(target.get()).toBe(impl); // fetch not patched while the umbrella is idle
    const off = umbrella.onAny(() => {}); // subscribe → umbrella subscribes to fetchIc → fetchIc activates
    expect(target.get()).not.toBe(impl); // patched via the cascade
    off(); // deactivate cascade → fetchIc restores
    expect(target.get()).toBe(impl);
  });
});

describe('createNetworkInterceptor — request-decorator fan-out', () => {
  it('fans addRequestDecorator out to the decoratable leaves only (ws/sse/wt skipped)', () => {
    const d1 = mkDecoratableSource();
    const plain = createMultiKeyEmitter<Record<NetworkStage, NetworkEvent>>(); // not decoratable
    const d2 = mkDecoratableSource();
    const umbrella = createNetworkInterceptor(d1.source, plain, d2.source);
    const decorator: RequestDecorator = () => ({ traceparent: 'X' });

    const off = umbrella.addRequestDecorator(decorator);
    expect(d1.added).toEqual([decorator]);
    expect(d2.added).toEqual([decorator]); // both decoratable leaves got it
    // the plain source has no addRequestDecorator and was simply skipped (no throw)

    off(); // combined unsubscribe removes from every decoratable leaf
    expect(d1.removed).toEqual([decorator]);
    expect(d2.removed).toEqual([decorator]);
  });

  it('is a harmless no-op when no source is decoratable', () => {
    const umbrella = createNetworkInterceptor(
      createMultiKeyEmitter<Record<NetworkStage, NetworkEvent>>(),
    );
    const off = umbrella.addRequestDecorator(() => undefined);
    expect(() => off()).not.toThrow();
  });
});

describe('createNetworkInterceptor — setSourceEnabled (a leaf switched at runtime)', () => {
  it("a source that is not one of the umbrella's changes nothing", () => {
    const a = mkSource();
    const stranger = mkSource();
    const umbrella = createNetworkInterceptor(a);
    const seen: string[] = [];
    umbrella.onAny((_s, e) => seen.push(e.id));
    umbrella.setSourceEnabled(stranger, false);
    umbrella.setSourceEnabled(stranger, true);
    a.emit('complete', netEvent({ id: 'a' }));
    stranger.emit('complete', netEvent({ id: 'stranger' })); // never adopted by a switch
    expect(seen).toEqual(['a']);
  });

  it('an INACTIVE umbrella subscribes to nothing when a leaf is switched on (only the choice is recorded)', () => {
    const a = mkSource();
    let subscribed = 0;
    const real = a.onAny.bind(a);
    a.onAny = ((handler: never) => {
      subscribed++;
      return real(handler);
    }) as never;
    const umbrella = createNetworkInterceptor(a);
    umbrella.setSourceEnabled(a, true);
    umbrella.setSourceEnabled(a, false);
    umbrella.setSourceEnabled(a, true);
    expect(subscribed).toBe(0);
    const off = umbrella.onAny(() => undefined);
    expect(subscribed).toBe(1);
    off();
  });

  it('a leaf switched off BEFORE activation is not subscribed when the umbrella activates', () => {
    const a = mkSource();
    const b = mkSource();
    const umbrella = createNetworkInterceptor(a, b);
    umbrella.setSourceEnabled(b, false);
    const seen: string[] = [];
    umbrella.onAny((_s, e) => seen.push(e.id));
    a.emit('complete', netEvent({ id: 'a' }));
    b.emit('complete', netEvent({ id: 'b' }));
    expect(seen).toEqual(['a']);
  });

  it('off unsubscribes the leaf (it is stopped, not filtered); on resubscribes it; deactivation releases only what is live', () => {
    const a = mkSource();
    const b = mkSource();
    const count = (s: typeof a) => {
      const real = s.onAny.bind(s);
      let n = 0;
      s.onAny = ((h: never) => {
        n++;
        const off = real(h);
        let done = false;
        return () => {
          if (!done) {
            done = true;
            n--;
          }
          off();
        };
      }) as never;
      return () => n;
    };
    const na = count(a);
    const nb = count(b);
    const umbrella = createNetworkInterceptor(a, b);
    const seen: string[] = [];
    const off = umbrella.onAny((_s, e) => seen.push(e.id));
    expect([na(), nb()]).toEqual([1, 1]);
    umbrella.setSourceEnabled(b, false);
    expect([na(), nb()]).toEqual([1, 0]);
    b.emit('complete', netEvent({ id: 'b-off' }));
    umbrella.setSourceEnabled(b, false); // idempotent
    expect([na(), nb()]).toEqual([1, 0]);
    umbrella.setSourceEnabled(b, true);
    umbrella.setSourceEnabled(b, true); // idempotent
    expect([na(), nb()]).toEqual([1, 1]);
    b.emit('complete', netEvent({ id: 'b-on' }));
    umbrella.setSourceEnabled(a, false);
    off(); // deactivate with a already released
    expect([na(), nb()]).toEqual([0, 0]);
    expect(seen).toEqual(['b-on']);
  });

  it('a leaf whose release throws does not stay recorded as subscribed: a later switch-on subscribes it again', () => {
    const a = mkSource();
    let subscribed = 0;
    let throwOnRelease = true;
    const real = a.onAny.bind(a);
    a.onAny = ((handler: never) => {
      subscribed++;
      const off = real(handler);
      return () => {
        off();
        if (throwOnRelease) {
          throwOnRelease = false;
          throw new Error('restore failed');
        }
      };
    }) as never;
    const umbrella = createNetworkInterceptor(a);
    const seen: string[] = [];
    umbrella.onAny((_s, e) => seen.push(e.id));
    expect(() => umbrella.setSourceEnabled(a, false)).toThrow('restore failed');
    umbrella.setSourceEnabled(a, true);
    expect(subscribed).toBe(2);
    a.emit('complete', netEvent({ id: 'again' }));
    expect(seen).toEqual(['again']);
  });

  it('deactivation releases EVERY leaf even when one release throws, then reports the failure', () => {
    const a = mkSource();
    const b = mkSource();
    const c = mkSource();
    let live = 0;
    const track = (src: typeof a, failing: boolean) => {
      const real = src.onAny.bind(src);
      src.onAny = ((handler: never) => {
        live++;
        const off = real(handler);
        return () => {
          live--;
          off();
          if (failing) throw new Error('restore failed');
        };
      }) as never;
    };
    track(a, false);
    track(b, true);
    track(c, false);
    const umbrella = createNetworkInterceptor(a, b, c);
    const off = umbrella.onAny(() => undefined);
    expect(live).toBe(3);
    expect(() => off()).toThrow('restore failed');
    expect(live).toBe(0); // a and c were released although b threw in between
    // and the umbrella reactivates cleanly afterwards
    const seen: string[] = [];
    umbrella.onAny((_s, e) => seen.push(e.id));
    a.emit('complete', netEvent({ id: 'a' }));
    expect(seen).toEqual(['a']);
  });

  it('deactivation rethrows the FIRST failure and leaves no stale handle behind', () => {
    const a = mkSource();
    const b = mkSource();
    let releases = 0;
    const failing = (src: typeof a, label: string) => {
      const real = src.onAny.bind(src);
      src.onAny = ((handler: never) => {
        const off = real(handler);
        return () => {
          releases++;
          off();
          throw new Error(label);
        };
      }) as never;
    };
    failing(a, 'first');
    failing(b, 'second');
    const umbrella = createNetworkInterceptor(a, b);
    const off = umbrella.onAny(() => undefined);
    expect(() => off()).toThrow('first');
    expect(releases).toBe(2);
    // the slots were cleared: a later per-leaf switch must not release the stale handles again
    umbrella.setSourceEnabled(a, false);
    umbrella.setSourceEnabled(b, false);
    expect(releases).toBe(2);
  });
});

describe('createNetworkInterceptor — a leaf that throws while the umbrella activates', () => {
  it('releases the leaves already subscribed, and a later attempt subscribes every leaf exactly once', () => {
    const a = mkSource();
    const b = mkSource();
    let live = 0;
    const real = a.onAny.bind(a);
    a.onAny = ((handler: never) => {
      live++;
      const off = real(handler);
      return () => {
        live--;
        off();
      };
    }) as never;
    let failing = true;
    const realB = b.onAny.bind(b);
    b.onAny = ((handler: never) => {
      if (failing) {
        throw new Error('subscribe failed');
      }
      return realB(handler);
    }) as never;
    const umbrella = createNetworkInterceptor(a, b);
    const seen: string[] = [];
    expect(() => umbrella.onAny((_s, e) => seen.push(e.id))).toThrow('subscribe failed');
    expect(live).toBe(0); // the failed attempt did not leak the first leaf
    failing = false;
    umbrella.onAny((_s, e) => seen.push(e.id));
    expect(live).toBe(1);
    a.emit('complete', netEvent({ id: 'a' }));
    b.emit('complete', netEvent({ id: 'b' }));
    expect(seen).toEqual(['a', 'b']);
  });

  it('a leaf that emits while it is being subscribed cannot make a reentrant switch subscribe it twice', () => {
    const a = mkSource();
    const b = mkSource();
    let live = 0;
    const realB = b.onAny.bind(b);
    let umbrella: ReturnType<typeof createNetworkInterceptor>;
    b.onAny = ((handler: never) => {
      live++;
      const off = realB(handler);
      b.emit('complete', netEvent({ id: 'during' })); // emits synchronously while subscribing
      return () => {
        live--;
        off();
      };
    }) as never;
    umbrella = createNetworkInterceptor(a, b);
    umbrella.onAny(() => umbrella.setSourceEnabled(b, true));
    expect(live).toBe(1);
    umbrella.setSourceEnabled(b, false);
    expect(live).toBe(0);
  });

  it('a release that throws while rolling back a failed activation does not hide the activation failure', () => {
    const a = mkSource();
    const b = mkSource();
    const real = a.onAny.bind(a);
    a.onAny = ((handler: never) => {
      const off = real(handler);
      return () => {
        off();
        throw new Error('release failed');
      };
    }) as never;
    b.onAny = (() => {
      throw new Error('subscribe failed');
    }) as never;
    const umbrella = createNetworkInterceptor(a, b);
    expect(() => umbrella.onAny(() => undefined)).toThrow('subscribe failed');
  });

  it('a switch made by a leaf while the umbrella activates is applied once activation completes', () => {
    const a = mkSource();
    const b = mkSource();
    const live = { a: 0, b: 0 };
    const track = (src: typeof a, key: 'a' | 'b', onSubscribe?: () => void) => {
      const real = src.onAny.bind(src);
      src.onAny = ((handler: never) => {
        live[key]++;
        const off = real(handler);
        onSubscribe?.();
        return () => {
          live[key]--;
          off();
        };
      }) as never;
    };
    const umbrella = createNetworkInterceptor(a, b);
    umbrella.setSourceEnabled(a, false); // a starts disabled; b's subscription then enables a and disables b
    track(a, 'a');
    track(b, 'b', () => {
      umbrella.setSourceEnabled(a, true);
      umbrella.setSourceEnabled(b, false);
    });
    const seen: string[] = [];
    umbrella.onAny((_s, e) => seen.push(e.id));
    expect(live).toEqual({ a: 1, b: 0 });
    a.emit('complete', netEvent({ id: 'a' }));
    b.emit('complete', netEvent({ id: 'b' }));
    expect(seen).toEqual(['a']);
  });

  // A leaf that counts its live subscriptions and runs `onSubscribe` after it subscribed (a custom leaf may emit right away).
  const tracked = (onSubscribe?: () => void) => {
    const source = mkSource();
    const state = { live: 0, source };
    const real = source.onAny.bind(source);
    source.onAny = ((handler: never) => {
      state.live++;
      const off = real(handler);
      onSubscribe?.();
      return () => {
        state.live--;
        off();
      };
    }) as never;
    return state;
  };

  it('switches made from inside subscribe callbacks during the reconcile of another switch still end in the requested state', () => {
    let umbrella: ReturnType<typeof createNetworkInterceptor>;
    const a = tracked();
    const b = tracked(() => umbrella.setSourceEnabled(a.source, false));
    const c = tracked(() => umbrella.setSourceEnabled(b.source, true));
    umbrella = createNetworkInterceptor(a.source, b.source, c.source);
    umbrella.setSourceEnabled(b.source, false);
    const seen: string[] = [];
    umbrella.onAny((_s, e) => seen.push(e.id));
    expect([a.live, b.live, c.live]).toEqual([0, 1, 1]);
    a.source.emit('complete', netEvent({ id: 'a' }));
    b.source.emit('complete', netEvent({ id: 'b' }));
    expect(seen).toEqual(['b']);
  });

  it('an umbrella deactivated from inside a leaf subscribe callback releases what was in flight and stays released', () => {
    let emitting: MultiKeyEmitter<Record<NetworkStage, NetworkEvent>> | undefined;
    // the leaf emits while it subscribes; the umbrella's only listener is a once(), so it is consumed and the umbrella deactivates
    const a = tracked(() => emitting?.emit('complete', netEvent({ id: 'during' })));
    const b = tracked();
    emitting = a.source;
    const umbrella = createNetworkInterceptor(a.source, b.source);
    const seen: string[] = [];
    umbrella.once('complete', (e) => seen.push(e.id));
    expect(seen).toEqual(['during']);
    expect([a.live, b.live]).toEqual([0, 0]);
    // a later activation starts clean (nothing was leaked or overwritten)
    emitting = undefined;
    const off = umbrella.onAny(() => undefined);
    expect([a.live, b.live]).toEqual([1, 1]);
    off();
    expect([a.live, b.live]).toEqual([0, 0]);
  });

  it('an umbrella deactivated and re-activated from inside a leaf subscribe callback keeps that leaf subscribed', () => {
    let umbrella: ReturnType<typeof createNetworkInterceptor> | undefined;
    let firstOnly = true;
    const seen: string[] = [];
    const a = tracked(() => {
      if (!firstOnly) return;
      firstOnly = false;
      // the once() listener is consumed by this emit (the umbrella goes idle), then the app listens again (it re-activates)
      a.source.emit('complete', netEvent({ id: 'during' }));
      umbrella?.onAny((_s, e) => seen.push(e.id));
    });
    const b = tracked();
    umbrella = createNetworkInterceptor(a.source, b.source);
    umbrella.once('complete', () => undefined);
    expect([a.live, b.live]).toEqual([1, 1]);
    a.source.emit('complete', netEvent({ id: 'after-a' }));
    b.source.emit('complete', netEvent({ id: 'after-b' }));
    expect(seen).toEqual(['after-a', 'after-b']);
  });

  it('switching a leaf off and on while the umbrella is idle subscribes nothing; the next activation subscribes it once', () => {
    const a = tracked();
    const umbrella = createNetworkInterceptor(a.source);
    const off = umbrella.onAny(() => undefined);
    off();
    expect(a.live).toBe(0);
    umbrella.setSourceEnabled(a.source, false);
    umbrella.setSourceEnabled(a.source, true);
    expect(a.live).toBe(0); // idle: only the choice is recorded
    const seen: string[] = [];
    umbrella.onAny((_s, e) => seen.push(e.id));
    expect(a.live).toBe(1);
    a.source.emit('complete', netEvent({ id: 'x' }));
    expect(seen).toEqual(['x']);
  });
});
