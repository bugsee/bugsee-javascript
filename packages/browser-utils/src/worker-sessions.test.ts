import { describe, expect, it, vi } from 'vitest';
import {
  announceWorkerSession,
  observeWorkerSessions,
  type PageEvents,
  WORKER_HEARTBEAT_MS,
  WORKER_SESSION_TTL_MS,
  WORKER_SESSIONS_CHANNEL,
  type WorkerSessionChannel,
} from './worker-sessions';

// An in-memory BroadcastChannel: every channel of one name sees the others' messages (never its own), async-free.
function fakeBus() {
  const channels = new Set<FakeChannel & { name: string }>();
  class FakeChannel implements WorkerSessionChannel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    closed = false;
    constructor(readonly name: string) {
      channels.add(this);
    }
    postMessage(data: unknown): void {
      for (const other of channels) {
        if (other !== this && !other.closed && other.name === this.name) {
          other.onmessage?.({ data });
        }
      }
    }
    close(): void {
      this.closed = true;
      channels.delete(this);
    }
  }
  return { factory: (name: string) => new FakeChannel(name), channels };
}

describe('worker sessions', () => {
  it('a worker announced AFTER the page started observing is recognised, by exact URL', () => {
    const bus = fakeBus();
    const page = observeWorkerSessions({ createChannel: bus.factory });
    page.start();
    announceWorkerSession({ url: 'https://a.test/w.js', createChannel: bus.factory });
    expect(page.owns('https://a.test/w.js')).toBe(true);
    expect(page.owns('https://a.test/other.js')).toBe(false);
  });

  it('a worker that announced BEFORE the page started answers the page request', () => {
    const bus = fakeBus();
    announceWorkerSession({ url: 'https://a.test/w.js', createChannel: bus.factory });
    const page = observeWorkerSessions({ createChannel: bus.factory });
    expect(page.owns('https://a.test/w.js')).toBe(false); // not started: nothing opened yet
    page.start();
    expect(page.owns('https://a.test/w.js')).toBe(true);
  });

  it('ignores the URL fragment on both sides', () => {
    const bus = fakeBus();
    const page = observeWorkerSessions({ createChannel: bus.factory });
    page.start();
    announceWorkerSession({ url: 'https://a.test/w.js#frag', createChannel: bus.factory });
    expect(page.owns('https://a.test/w.js')).toBe(true);
    expect(page.owns('https://a.test/w.js#x')).toBe(true);
  });

  it('owns() is false for non-strings and an empty value', () => {
    const bus = fakeBus();
    const page = observeWorkerSessions({ createChannel: bus.factory });
    page.start();
    announceWorkerSession({ url: 'https://a.test/w.js', createChannel: bus.factory });
    expect(page.owns('')).toBe(false);
    expect(page.owns(undefined as unknown as string)).toBe(false);
  });

  it('stopping the announcer withdraws the worker and closes its channel', () => {
    const bus = fakeBus();
    const page = observeWorkerSessions({ createChannel: bus.factory });
    page.start();
    const stop = announceWorkerSession({ url: 'https://a.test/w.js', createChannel: bus.factory });
    stop();
    expect(page.owns('https://a.test/w.js')).toBe(false);
    stop(); // idempotent
    page.start(); // a re-query finds nothing: the stopped worker no longer answers
    expect(page.owns('https://a.test/w.js')).toBe(false);
  });

  it('stopping the observer closes the channel, forgets sessions, and start() is idempotent', () => {
    const bus = fakeBus();
    const page = observeWorkerSessions({ createChannel: bus.factory });
    page.start();
    page.start();
    expect(bus.channels.size).toBe(1);
    announceWorkerSession({ url: 'https://a.test/w.js', createChannel: bus.factory });
    page.stop();
    page.stop();
    expect(bus.channels.size).toBe(1); // only the announcer remains
    expect(page.owns('https://a.test/w.js')).toBe(false);
  });

  it('uses the shared channel name', () => {
    const names: string[] = [];
    const page = observeWorkerSessions({
      createChannel: (name) => {
        names.push(name);
        return fakeBus().factory(name);
      },
    });
    page.start();
    expect(names).toEqual([WORKER_SESSIONS_CHANNEL]);
  });

  it('ignores malformed messages', () => {
    const bus = fakeBus();
    const page = observeWorkerSessions({ createChannel: bus.factory });
    page.start();
    const rogue = bus.factory(WORKER_SESSIONS_CHANNEL);
    for (const data of [
      null,
      'x',
      7,
      {},
      { t: 'worker' },
      { t: 'worker', url: 5 },
      { t: 'worker', url: 'u' },
      { t: 'worker', url: 5, id: 'i' },
      { t: 'worker', url: 'u', id: 7 },
      { t: 'gone', url: 'u' },
      { t: 'other', url: 'u' },
    ]) {
      rogue.postMessage(data);
    }
    expect(page.owns('u')).toBe(false);
    expect(page.owns('5')).toBe(false);
  });

  it('the announcer ignores messages that are not a page query', () => {
    const bus = fakeBus();
    const rogue = bus.factory(WORKER_SESSIONS_CHANNEL);
    const received: unknown[] = [];
    rogue.onmessage = (e) => received.push(e.data);
    announceWorkerSession({ url: 'https://a.test/w.js', createChannel: bus.factory });
    received.length = 0;
    rogue.postMessage({ t: 'noise' });
    rogue.postMessage(null);
    expect(received).toEqual([]);
  });

  it('an unavailable or throwing channel degrades to "owns nothing" and reports once', () => {
    const onError = vi.fn();
    const boom = (): WorkerSessionChannel => {
      throw new Error('no BroadcastChannel');
    };
    const page = observeWorkerSessions({ createChannel: boom, onError });
    expect(() => page.start()).not.toThrow();
    expect(page.owns('x')).toBe(false);
    expect(() => page.stop()).not.toThrow();
    const stop = announceWorkerSession({ url: 'u', createChannel: boom, onError });
    expect(() => stop()).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('with no BroadcastChannel global and no factory it is a silent no-op', () => {
    const saved = (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
    delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
    try {
      const onError = vi.fn();
      const page = observeWorkerSessions({ onError });
      page.start();
      announceWorkerSession({ url: 'u', onError })();
      expect(page.owns('u')).toBe(false);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = saved;
    }
  });

  it('works over the real BroadcastChannel (default factory)', async () => {
    const page = observeWorkerSessions({});
    page.start();
    const stop = announceWorkerSession({ url: 'https://real.test/w.js' });
    try {
      // real channel delivery latency is the machine's: poll instead of a fixed sleep (#307)
      await vi.waitFor(() => expect(page.owns('https://real.test/w.js')).toBe(true), {
        timeout: 5000,
        interval: 10,
      });
    } finally {
      stop();
      page.stop();
    }
  });

  it('a channel whose postMessage throws is reported, never rethrown', () => {
    const onError = vi.fn();
    const broken = (): WorkerSessionChannel => ({
      onmessage: null,
      postMessage: () => {
        throw new Error('detached');
      },
      close: () => undefined,
    });
    observeWorkerSessions({ createChannel: broken, onError }).start();
    const stop = announceWorkerSession({ url: 'u', createChannel: broken, onError });
    expect(() => stop()).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('a close() that throws is swallowed', () => {
    const throwingClose = (): WorkerSessionChannel => ({
      onmessage: null,
      postMessage: () => undefined,
      close: () => {
        throw new Error('closed');
      },
    });
    const page = observeWorkerSessions({ createChannel: throwingClose });
    page.start();
    expect(() => page.stop()).not.toThrow();
  });

  it('one of several same-URL workers stopping keeps the URL owned until the last one is gone', () => {
    const bus = fakeBus();
    const page = observeWorkerSessions({ createChannel: bus.factory });
    page.start();
    const a = announceWorkerSession({ url: 'https://a.test/w.js#1', createChannel: bus.factory });
    const b = announceWorkerSession({ url: 'https://a.test/w.js', createChannel: bus.factory });
    a();
    expect(page.owns('https://a.test/w.js')).toBe(true);
    b();
    expect(page.owns('https://a.test/w.js')).toBe(false);
  });

  it('a stopped observer can start again', () => {
    const bus = fakeBus();
    const page = observeWorkerSessions({ createChannel: bus.factory });
    page.start();
    page.stop();
    announceWorkerSession({ url: 'https://a.test/w.js', createChannel: bus.factory });
    page.start();
    expect(page.owns('https://a.test/w.js')).toBe(true);
  });

  it('stop() sends one withdrawal only', () => {
    const posted: unknown[] = [];
    const ch: WorkerSessionChannel = {
      onmessage: null,
      postMessage: (d) => void posted.push(d),
      close: () => undefined,
    };
    const stop = announceWorkerSession({ url: 'u', createChannel: () => ch });
    stop();
    stop();
    expect(posted.filter((d) => (d as { t: string }).t === 'gone')).toHaveLength(1);
  });

  it('a throwing onError inside the announcer does not escape its message handler', () => {
    const ch: WorkerSessionChannel = {
      onmessage: null,
      postMessage: () => {
        throw new Error('detached');
      },
      close: () => undefined,
    };
    announceWorkerSession({
      url: 'u',
      createChannel: () => ch,
      onError: () => {
        throw new Error('sink');
      },
    });
    expect(() => ch.onmessage?.({ data: { t: 'who' } })).not.toThrow();
  });

  it('never owns the empty filename of an opaque error, even if an empty URL was announced', () => {
    const bus = fakeBus();
    const page = observeWorkerSessions({ createChannel: bus.factory });
    page.start();
    const rogue = bus.factory(WORKER_SESSIONS_CHANNEL);
    rogue.postMessage({ t: 'worker', url: '', id: 'i' });
    rogue.postMessage({ t: 'worker', url: '#x', id: 'i' });
    expect(page.owns('')).toBe(false);
    expect(page.owns('#x')).toBe(false);
  });

  it('an unknown message type with a valid url and id does not withdraw an owned worker', () => {
    const bus = fakeBus();
    const page = observeWorkerSessions({ createChannel: bus.factory });
    page.start();
    const rogue = bus.factory(WORKER_SESSIONS_CHANNEL);
    rogue.postMessage({ t: 'worker', url: 'u', id: 'i' });
    rogue.postMessage({ t: 'other', url: 'u', id: 'i' });
    expect(page.owns('u')).toBe(true);
  });

  it('the observer contains a throwing onError for a failing channel and a failing postMessage', () => {
    const sink = () => {
      throw new Error('sink');
    };
    const failing = (): WorkerSessionChannel => {
      throw new Error('no channel');
    };
    expect(() =>
      observeWorkerSessions({ createChannel: failing, onError: sink }).start(),
    ).not.toThrow();
    const noPost = (): WorkerSessionChannel => ({
      onmessage: null,
      postMessage: () => {
        throw new Error('detached');
      },
      close: () => undefined,
    });
    expect(() =>
      observeWorkerSessions({ createChannel: noPost, onError: sink }).start(),
    ).not.toThrow();
  });

  describe('expiry of a worker that vanished without a gone (terminate())', () => {
    const clock = () => {
      let t = 1000;
      return {
        now: () => t,
        advance: (ms: number) => {
          t += ms;
        },
      };
    };

    it('forgets a silent worker after the TTL, and a heartbeat keeps a live one', () => {
      const bus = fakeBus();
      const c = clock();
      let beat: (() => void) | undefined;
      let cancelled = false;
      const page = observeWorkerSessions({ createChannel: bus.factory, now: c.now });
      page.start();
      announceWorkerSession({
        url: 'https://a.test/w.js',
        createChannel: bus.factory,
        every: (fn, ms) => {
          expect(ms).toBe(WORKER_HEARTBEAT_MS);
          beat = fn;
          return () => {
            cancelled = true;
          };
        },
      });
      announceWorkerSession({
        url: 'https://a.test/dead.js',
        createChannel: bus.factory,
        every: () => () => undefined,
      });
      c.advance(WORKER_SESSION_TTL_MS - 1);
      beat?.(); // only the first worker keeps talking
      expect(page.owns('https://a.test/w.js')).toBe(true);
      expect(page.owns('https://a.test/dead.js')).toBe(true);
      c.advance(2);
      expect(page.owns('https://a.test/dead.js')).toBe(false);
      expect(page.owns('https://a.test/w.js')).toBe(true);
      expect(cancelled).toBe(false);
    });

    it('prunes expired entries on incoming messages too, and stop() cancels the heartbeat', () => {
      const bus = fakeBus();
      const c = clock();
      const page = observeWorkerSessions({ createChannel: bus.factory, now: c.now });
      page.start();
      let cancelled = false;
      const stop = announceWorkerSession({
        url: 'https://a.test/old.js',
        createChannel: bus.factory,
        every: () => () => {
          cancelled = true;
        },
      });
      c.advance(WORKER_SESSION_TTL_MS + 1);
      announceWorkerSession({
        url: 'https://a.test/new.js',
        createChannel: bus.factory,
        every: () => () => undefined,
      });
      expect(page.owns('https://a.test/new.js')).toBe(true);
      expect(page.owns('https://a.test/old.js')).toBe(false);
      stop();
      expect(cancelled).toBe(true);
    });

    it("the default scheduler heartbeats on a real unref'd interval and stops on stop()", () => {
      vi.useFakeTimers();
      try {
        const bus = fakeBus();
        const page = observeWorkerSessions({ createChannel: bus.factory });
        page.start();
        const stop = announceWorkerSession({
          url: 'https://a.test/w.js',
          createChannel: bus.factory,
        });
        vi.advanceTimersByTime(WORKER_SESSION_TTL_MS - 1000);
        vi.advanceTimersByTime(WORKER_HEARTBEAT_MS);
        expect(page.owns('https://a.test/w.js')).toBe(true); // refreshed by heartbeats past the TTL
        stop();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('prunes expired sessions when ANY message arrives, without needing a lookup', () => {
    const bus = fakeBus();
    let t = 0;
    const page = observeWorkerSessions({ createChannel: bus.factory, now: () => t });
    page.start();
    const rogue = bus.factory(WORKER_SESSIONS_CHANNEL);
    rogue.postMessage({ t: 'worker', url: 'https://a.test/a.js', id: '1' });
    expect(page.size()).toBe(1);
    t += WORKER_SESSION_TTL_MS + 1;
    expect(page.size()).toBe(1); // size() itself never prunes
    rogue.postMessage({ t: 'worker', url: 'https://a.test/b.js', id: '2' });
    expect(page.size()).toBe(1); // a.js was swept by the message; only b.js remains
  });

  it('the default scheduler unrefs its interval', () => {
    const unref = vi.fn();
    const spy = vi.spyOn(globalThis, 'setInterval').mockReturnValue({ unref } as never);
    const clear = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => undefined);
    try {
      const bus = fakeBus();
      announceWorkerSession({ url: 'u', createChannel: bus.factory })();
      expect(unref).toHaveBeenCalledTimes(1);
      expect(clear).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      clear.mockRestore();
    }
  });

  it('size() counts every id of every URL', () => {
    const bus = fakeBus();
    const page = observeWorkerSessions({ createChannel: bus.factory });
    page.start();
    const rogue = bus.factory(WORKER_SESSIONS_CHANNEL);
    rogue.postMessage({ t: 'worker', url: 'https://a.test/a.js', id: '1' });
    rogue.postMessage({ t: 'worker', url: 'https://a.test/a.js', id: '2' });
    rogue.postMessage({ t: 'worker', url: 'https://a.test/b.js', id: '3' });
    expect(page.size()).toBe(3);
  });

  it('a pageshow that reaches a stopped observer (listener removal failed) does not reopen the channel', () => {
    const bus = fakeBus();
    let shown: (() => void) | undefined;
    const stubborn: PageEvents = {
      addEventListener: (t, l) => {
        if (t === 'pageshow') shown = () => l({ persisted: true });
      },
      removeEventListener: () => {
        throw new Error('torn down');
      },
    };
    const observer = observeWorkerSessions({ createChannel: bus.factory, page: stubborn });
    observer.start();
    observer.stop();
    expect(bus.channels.size).toBe(0);
    shown?.();
    expect(bus.channels.size).toBe(0);
  });

  describe('bfcache parking', () => {
    function fakePage() {
      const handlers = new Map<string, Set<(e: { persisted?: boolean }) => void>>();
      const page: PageEvents = {
        addEventListener: (t, l) => void handlers.set(t, (handlers.get(t) ?? new Set()).add(l)),
        removeEventListener: (t, l) => void handlers.get(t)?.delete(l),
      };
      return {
        page,
        fire: (t: string) => {
          for (const l of handlers.get(t) ?? []) l({ persisted: true });
        },
        count: (t: string) => handlers.get(t)?.size ?? 0,
      };
    }

    it('closes the channel on pagehide, reopens and re-asks on pageshow, detaches on stop', () => {
      const bus = fakeBus();
      const p = fakePage();
      const observer = observeWorkerSessions({ createChannel: bus.factory, page: p.page });
      observer.start();
      announceWorkerSession({ url: 'https://a.test/w.js', createChannel: bus.factory });
      expect(observer.owns('https://a.test/w.js')).toBe(true);
      expect(bus.channels.size).toBe(2);
      p.fire('pagehide');
      expect(bus.channels.size).toBe(1); // only the worker's channel: nothing of the page keeps listening
      expect(observer.owns('https://a.test/w.js')).toBe(false);
      p.fire('pageshow');
      expect(bus.channels.size).toBe(2);
      expect(observer.owns('https://a.test/w.js')).toBe(true); // the worker answered the new who
      p.fire('pageshow'); // idempotent
      expect(bus.channels.size).toBe(2);
      observer.stop();
      expect(p.count('pagehide')).toBe(0);
      expect(p.count('pageshow')).toBe(0);
      p.fire('pageshow'); // a late pageshow after stop() must not reopen
      expect(bus.channels.size).toBe(1);
    });

    it('a page whose addEventListener throws is reported and the observer still works', () => {
      const bus = fakeBus();
      const onError = vi.fn();
      const throwing: PageEvents = {
        addEventListener: () => {
          throw new Error('torn down');
        },
        removeEventListener: () => {
          throw new Error('torn down');
        },
      };
      const observer = observeWorkerSessions({
        createChannel: bus.factory,
        page: throwing,
        onError,
      });
      observer.start();
      announceWorkerSession({ url: 'https://a.test/w.js', createChannel: bus.factory });
      expect(observer.owns('https://a.test/w.js')).toBe(true);
      observer.stop();
      expect(onError).toHaveBeenCalledTimes(2); // start's attach and stop's detach each fail once, both contained
    });
  });
});
