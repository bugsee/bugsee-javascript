// Every SDK wrapper on the application's path registers its own frames (core's `markSdkWrapper`), so the frame where it calls what
// it wraps is never the user's, and so never the grouping location, even when the SDK is bundled into the application's own file.
// Each wrapper here wraps a NATIVE function that throws (no frame of its own), as a real `fetch`, `XMLHttpRequest.open` or
// `new WebSocket(badUrl)` does: without the registration the first user frame of the error was the wrapper; with it, the caller.
import { buildCrashJson, type CrashJson, parseV8Stack } from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import { createFetchInterceptor } from './fetch-interceptor';
import { createSendBeaconInterceptor } from './send-beacon-interceptor';
import { createSseInterceptor } from './sse-interceptor';
import { createWebSocketInterceptor } from './web-socket-interceptor';
import { createWebTransportInterceptor } from './web-transport-interceptor';
import { createXhrInterceptor } from './xhr-interceptor';

type Fn = (...args: unknown[]) => unknown;
type Ctor = new (...args: unknown[]) => object;

const firstUserMember = (error: unknown): string | undefined =>
  (buildCrashJson(error, { parseStack: parseV8Stack }) as CrashJson).exception.frames.find(
    (frame) => frame.user,
  )?.data?.member;

const thrownBy = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
};

/** A settable slot, the shape every interceptor's `target` has. */
const slot = <T>(initial: T) => {
  let current = initial;
  return {
    get: () => current,
    set: (value: T) => {
      current = value;
    },
  };
};

// A native function that throws on what these calls pass it.
const NATIVE_THROWER = JSON.parse as unknown as Fn;
// A native class whose constructor throws on what these calls pass it.
const NATIVE_REFUSING_CLASS = (globalThis as unknown as { URL: Ctor }).URL;

describe('the SDK wrappers register their frames: the caller is the first user frame', () => {
  it('fetch', () => {
    const target = slot<Fn | undefined>(NATIVE_THROWER);
    createFetchInterceptor({ target: target as never }).onAny(() => {});
    function appFetches(): unknown {
      return (target.get() as Fn)('{');
    }
    expect(firstUserMember(thrownBy(appFetches))).toBe('appFetches');
  });

  // Review on #345: the SDK's own traffic (and a call whose values cannot be read) is passed through at a call site of its own.
  it('fetch, passed through (the internal header)', () => {
    const target = slot<Fn | undefined>(NATIVE_THROWER);
    createFetchInterceptor({ target: target as never }).onAny(() => {});
    function appFetchesInternally(): unknown {
      return (target.get() as Fn)('{', { headers: { 'X-Bugsee-Internal': '1' } });
    }
    expect(firstUserMember(thrownBy(appFetchesInternally))).toBe('appFetchesInternally');
  });

  describe('XMLHttpRequest', () => {
    const xhr = () => {
      class Xhr {
        addEventListener(): void {}
      }
      const proto = Xhr.prototype as unknown as Record<string, Fn>;
      proto.open = NATIVE_THROWER;
      proto.send = NATIVE_THROWER;
      proto.setRequestHeader = NATIVE_THROWER;
      createXhrInterceptor({ target: { get: () => Xhr as never } }).onAny(() => {});
      return new Xhr() as unknown as Record<string, Fn>;
    };

    it('open', () => {
      const request = xhr();
      function appOpens(): unknown {
        return request.open?.call(request, '{', 'https://a.test/');
      }
      expect(firstUserMember(thrownBy(appOpens))).toBe('appOpens');
    });

    it('setRequestHeader', () => {
      const request = xhr();
      function appSetsAHeader(): unknown {
        return request.setRequestHeader?.call(request, '{', 'v');
      }
      expect(firstUserMember(thrownBy(appSetsAHeader))).toBe('appSetsAHeader');
    });

    it('send', () => {
      const request = xhr();
      function appSends(): unknown {
        return request.send?.call(request, '{');
      }
      expect(firstUserMember(thrownBy(appSends))).toBe('appSends');
    });
  });

  describe('WebSocket', () => {
    it('the constructor', () => {
      const target = slot<Ctor | undefined>(NATIVE_REFUSING_CLASS);
      createWebSocketInterceptor({ target: target as never }).onAny(() => {});
      function appConnects(): unknown {
        const Ws = target.get() as Ctor;
        return new Ws('not a url');
      }
      expect(firstUserMember(thrownBy(appConnects))).toBe('appConnects');
    });

    it('send (before the socket is open)', () => {
      class Socket {
        addEventListener(): void {}
        send(data: unknown): unknown {
          return NATIVE_THROWER(data);
        }
      }
      // `send` itself must be native for the wrapper to be the top non-native frame: bind the native thrower onto the instance.
      const Native = class extends Socket {
        constructor() {
          super();
          this.send = NATIVE_THROWER as never;
        }
      };
      const target = slot<Ctor | undefined>(Native as unknown as Ctor);
      createWebSocketInterceptor({ target: target as never }).onAny(() => {});
      const Ws = target.get() as Ctor;
      const socket = new Ws('wss://a.test/') as { send(data: unknown): unknown };
      function appSendsTooEarly(): unknown {
        return socket.send('{');
      }
      expect(firstUserMember(thrownBy(appSendsTooEarly))).toBe('appSendsTooEarly');
    });
  });

  describe('EventSource', () => {
    it('the constructor', () => {
      const target = slot<Ctor | undefined>(NATIVE_REFUSING_CLASS);
      createSseInterceptor({ target: target as never }).onAny(() => {});
      function appSubscribes(): unknown {
        const Es = target.get() as Ctor;
        return new Es('not a url');
      }
      expect(firstUserMember(thrownBy(appSubscribes))).toBe('appSubscribes');
    });

    it('close', () => {
      const Native = class {
        close = NATIVE_THROWER;
        addEventListener(): void {}
      };
      const target = slot<Ctor | undefined>(Native as unknown as Ctor);
      createSseInterceptor({ target: target as never }).onAny(() => {});
      const Es = target.get() as Ctor;
      const source = new Es('https://a.test/') as { close(): unknown };
      function appCloses(): unknown {
        return source.close();
      }
      expect(firstUserMember(thrownBy(appCloses))).toBe('appCloses');
    });
  });

  it('sendBeacon', () => {
    const target = slot<Fn | undefined>(NATIVE_THROWER);
    createSendBeaconInterceptor({ target: target as never }).onAny(() => {});
    function appBeacons(): unknown {
      return (target.get() as Fn)('{');
    }
    expect(firstUserMember(thrownBy(appBeacons))).toBe('appBeacons');
  });

  it('WebTransport', () => {
    const target = slot<Ctor | undefined>(NATIVE_REFUSING_CLASS);
    createWebTransportInterceptor({ target: target as never }).onAny(() => {});
    function appOpensATransport(): unknown {
      const Wt = target.get() as Ctor;
      return new Wt('not a url');
    }
    expect(firstUserMember(thrownBy(appOpensATransport))).toBe('appOpensATransport');
  });
});

// #757: a wrapper that a release left installed under a page library (it is inert: it captures nothing) is still on the application's
// path. Its call of what it wraps must be the same registered call site as when it is active, so the first user frame of what that call
// throws is the PAGE library's wrapper (the nearest non-SDK frame), never the SDK's.
describe('an inert wrapper (released, left under a page library) keeps its frames registered', () => {
  it('fetch', () => {
    const target = slot<Fn | undefined>(NATIVE_THROWER);
    const off = createFetchInterceptor({ target: target as never }).onAny(() => {});
    const ours = target.get() as Fn;
    target.set(function pageFetch(...args: unknown[]) {
      return ours(...args);
    });
    off();
    expect(firstUserMember(thrownBy(() => (target.get() as Fn)('{')))).toBe('pageFetch');
  });

  it('sendBeacon', () => {
    const target = slot<Fn | undefined>(NATIVE_THROWER);
    const off = createSendBeaconInterceptor({ target: target as never }).onAny(() => {});
    const ours = target.get() as Fn;
    target.set(function pageBeacon(...args: unknown[]) {
      return ours(...args);
    });
    off();
    expect(firstUserMember(thrownBy(() => (target.get() as Fn)('{')))).toBe('pageBeacon');
  });

  describe('XMLHttpRequest', () => {
    const released = () => {
      class Xhr {
        addEventListener(): void {}
      }
      const proto = Xhr.prototype as unknown as Record<string, Fn>;
      proto.open = NATIVE_THROWER;
      proto.send = NATIVE_THROWER;
      proto.setRequestHeader = NATIVE_THROWER;
      const off = createXhrInterceptor({ target: { get: () => Xhr as never } }).onAny(() => {});
      const ours = { ...proto };
      proto.open = function pageOpen(this: unknown, ...args: unknown[]) {
        return (ours.open as Fn).apply(this, args);
      };
      proto.send = function pageSend(this: unknown, ...args: unknown[]) {
        return (ours.send as Fn).apply(this, args);
      };
      proto.setRequestHeader = function pageSetHeader(this: unknown, ...args: unknown[]) {
        return (ours.setRequestHeader as Fn).apply(this, args);
      };
      off();
      return new Xhr() as unknown as Record<string, Fn>;
    };

    it('open', () => {
      const request = released();
      expect(
        firstUserMember(thrownBy(() => request.open?.call(request, '{', 'https://a.test/'))),
      ).toContain('pageOpen');
    });

    it('setRequestHeader', () => {
      const request = released();
      expect(
        firstUserMember(thrownBy(() => request.setRequestHeader?.call(request, '{', 'v'))),
      ).toContain('pageSetHeader');
    });

    it('send', () => {
      const request = released();
      expect(firstUserMember(thrownBy(() => request.send?.call(request, '{')))).toContain(
        'pageSend',
      );
    });
  });
});
