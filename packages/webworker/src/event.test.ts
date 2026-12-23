import { describe, expect, it, vi } from 'vitest';
import { type ExtendableEventLike, SW_FLUSH_TIMEOUT_MS, withBugseeEvent } from './event';
import type { Bugsee } from './launch';

function fakeClient() {
  const logException = vi.fn((_e: unknown, _o?: unknown) => Promise.resolve({ ok: true }));
  const flush = vi.fn(() => Promise.resolve(true));
  return { client: { logException, flush } as unknown as Bugsee, logException, flush };
}

const fakeEvent = () => {
  const waited: Promise<unknown>[] = [];
  const event: ExtendableEventLike = {
    waitUntil: (p) => {
      waited.push(p);
    },
  };
  return { event, settle: () => Promise.all(waited) };
};

describe('withBugseeEvent', () => {
  it('flushes a clean sync handler via event.waitUntil', async () => {
    const { client, flush, logException } = fakeClient();
    const ran = vi.fn();
    const { event, settle } = fakeEvent();
    withBugseeEvent(client, () => ran())(event);
    expect(ran).toHaveBeenCalledTimes(1);
    await settle();
    expect(flush).toHaveBeenCalledTimes(1); // the flush was handed to waitUntil (keeps the SW alive)
    expect(logException).not.toHaveBeenCalled();
  });

  it('captures + RETHROWS a synchronous handler throw, then flushes via waitUntil', async () => {
    const { client, flush, logException } = fakeClient();
    const boom = new Error('sw boom');
    const { event, settle } = fakeEvent();
    expect(() =>
      withBugseeEvent(client, () => {
        throw boom;
      })(event),
    ).toThrow('sw boom');
    expect(logException).toHaveBeenCalledWith(boom, {
      mechanism: 'uncaught',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    }); // rethrown: unhandled, and never a crash (the worker survives the throw, #659)
    expect(logException.mock.calls[0]?.[1]).not.toHaveProperty('uncaught');
    await settle();
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('captures an async handler rejection (would be an unhandledrejection) then flushes', async () => {
    const { client, flush, logException } = fakeClient();
    const boom = new Error('sw async boom');
    const { event, settle } = fakeEvent();
    withBugseeEvent(client, async () => {
      throw boom;
    })(event);
    expect(logException).not.toHaveBeenCalled(); // not yet — the rejection settles async
    await settle();
    expect(logException).toHaveBeenCalledWith(boom, {
      mechanism: 'uncaught',
      detected: true,
      callSiteStack: expect.any(String),
    }); // swallowed: not a crash
    expect(flush).toHaveBeenCalledTimes(1); // flushed AFTER capturing the rejection
  });

  // Round 22: the handler's RESULT was inspected inside the same try that rethrows a handler throw. A result that cannot
  // be inspected (a revoked Proxy fails `instanceof`; a Promise whose `catch` throws) made the wrapper capture and THROW
  // the SDK's own TypeError into the worker's event dispatch. It is reported to onError; the flush is still kept alive.
  it('a returned value that cannot be inspected is reported, never thrown, and the flush is still kept alive', async () => {
    const { client, flush, logException } = fakeClient();
    const onError = vi.fn();
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const badCatch = Promise.resolve(1);
    Object.defineProperty(badCatch, 'catch', {
      value: () => {
        throw new Error('catch');
      },
    });
    for (const result of [revocable.proxy, badCatch]) {
      const { event, settle } = fakeEvent();
      expect(() => withBugseeEvent(client, () => result, { onError })(event)).not.toThrow();
      await settle();
    }
    expect(logException).not.toHaveBeenCalled(); // the handler did not fail: nothing to report as the app's
    expect(flush).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(2);
    expect((onError.mock.calls[1]?.[0] as Error).message).toBe('catch');
  });

  it('flushes after a clean async handler resolves (no capture)', async () => {
    const { client, flush, logException } = fakeClient();
    const { event, settle } = fakeEvent();
    let handlerDone = false;
    withBugseeEvent(client, async () => {
      await Promise.resolve();
      handlerDone = true;
    })(event);
    await settle();
    expect(handlerDone).toBe(true);
    expect(logException).not.toHaveBeenCalled();
    expect(flush).toHaveBeenCalledTimes(1);
  });
});

// HOST-BOUNDARY CONTAINMENT (the rule `neverThrow` exists for, and which the edge sibling already
// applies at the same seam — vercel-edge/src/edge-context.ts:80).
//
// `withBugseeEvent` wraps the APPLICATION's Service Worker handler, so the customer's own error is in
// flight in the catch path. `client.logException` is NOT total: it reads `.message`/`.stack` off the thrown
// value and stringifies non-Errors, so a thrown Proxy with a throwing trap, an Error with a throwing
// `stack` getter, or an object with a throwing `toString` — all things a real handler can throw — make it
// throw synchronously. Unguarded, that SDK failure REPLACES the customer's error (their own error handling
// then sees "Bugsee internal failure" instead of what actually went wrong) and skips the flush, so the
// incident is not uploaded either. `event.waitUntil` is host-supplied too and throws InvalidStateError on a
// no-longer-active event.
describe('withBugseeEvent — the SDK never becomes the app’s failure', () => {
  const throwingCapture = (sdkError: Error) => {
    const flush = vi.fn(() => Promise.resolve(true));
    const logException = vi.fn(() => {
      throw sdkError;
    });
    return { client: { logException, flush } as unknown as Bugsee, flush, logException };
  };

  it('rethrows the APPLICATION error (not the SDK one) when capturing it fails, and still flushes', async () => {
    const sdkError = new Error('sdk internal failure');
    const appError = new Error('the app’s own failure');
    const { client, flush } = throwingCapture(sdkError);
    const onError = vi.fn();
    const { event, settle } = fakeEvent();

    expect(() =>
      withBugseeEvent(
        client,
        () => {
          throw appError;
        },
        onError,
      )(event),
    ).toThrow(appError); // the customer's error survives the SDK's

    await settle();
    expect(flush).toHaveBeenCalledTimes(1); // and the incident is still flushed before the SW dies
    expect(onError).toHaveBeenCalledWith(sdkError); // the SDK failure is reported, not swallowed silently
  });

  it('still flushes when capturing an ASYNC handler rejection fails', async () => {
    const sdkError = new Error('sdk internal failure');
    const { client, flush } = throwingCapture(sdkError);
    const onError = vi.fn();
    const { event, settle } = fakeEvent();

    withBugseeEvent(
      client,
      async () => {
        throw new Error('async app failure');
      },
      onError,
    )(event);

    await settle(); // must not reject: a rejected waitUntil promise FAILS an install/activate event
    expect(flush).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(sdkError);
  });

  it('contains a throwing event.waitUntil (InvalidStateError) instead of failing the handler', () => {
    const { client } = fakeClient();
    const waitUntilError = new Error('InvalidStateError');
    const event: ExtendableEventLike = {
      waitUntil: () => {
        throw waitUntilError;
      },
    };
    const onError = vi.fn();
    const ran = vi.fn();
    expect(() => withBugseeEvent(client, () => ran(), onError)(event)).not.toThrow();
    expect(ran).toHaveBeenCalledTimes(1); // the app's handler still ran to completion
    expect(onError).toHaveBeenCalledWith(waitUntilError);
  });

  it('a throwing onError sink cannot defeat the guard', () => {
    const { client } = throwingCapture(new Error('sdk internal failure'));
    const appError = new Error('app failure');
    const { event } = fakeEvent();
    const badSink = () => {
      throw new Error('the sink itself throws');
    };
    expect(() =>
      withBugseeEvent(
        client,
        () => {
          throw appError;
        },
        badSink,
      )(event),
    ).toThrow(appError);
  });

  it('works without an onError sink (it is optional)', async () => {
    const { client, flush } = throwingCapture(new Error('sdk internal failure'));
    const appError = new Error('app failure');
    const { event, settle } = fakeEvent();
    expect(() =>
      withBugseeEvent(client, () => {
        throw appError;
      })(event),
    ).toThrow(appError);
    await settle();
    expect(flush).toHaveBeenCalledTimes(1);
  });
});

// A failing UPLOAD must not fail the Service Worker event: `waitUntil` rejecting is how an install/activate
// event is failed, which would unregister the worker over an SDK network error.
describe('withBugseeEvent — a failing flush never fails the event', () => {
  it('reports a rejected flush to onError and still settles the waitUntil promise', async () => {
    const uploadError = new Error('upload failed');
    const client = {
      logException: vi.fn(() => Promise.resolve({ ok: true })),
      flush: vi.fn(() => Promise.reject(uploadError)),
    } as unknown as Bugsee;
    const onError = vi.fn();
    const { event, settle } = fakeEvent();
    withBugseeEvent(client, () => {}, onError)(event);
    await expect(settle()).resolves.toBeDefined(); // resolved, not rejected
    expect(onError).toHaveBeenCalledWith(uploadError);
  });

  it('survives a rejected flush with no onError sink', async () => {
    const client = {
      logException: vi.fn(() => Promise.resolve({ ok: true })),
      flush: vi.fn(() => Promise.reject(new Error('upload failed'))),
    } as unknown as Bugsee;
    const { event, settle } = fakeEvent();
    withBugseeEvent(client, () => {})(event);
    await expect(settle()).resolves.toBeDefined();
  });
});

describe('withBugseeEvent — the flush deadline', () => {
  // A Service Worker is killed when idle, so the flush is handed to waitUntil to keep it alive. That is a
  // reason to bound it, not to leave it open: a bundle's retry ladder runs 10s + 20s + 40s in createIssue
  // and again in the signed PUT, so an unbounded flush can hold the worker alive ~140 s per bundle and
  // still be killed by the platform's own extend-lifetime budget before it finishes.
  const clientWith = (flush: (t?: number) => Promise<boolean>) =>
    ({
      logException: vi.fn(() => Promise.resolve({ ok: true })),
      flush: vi.fn(flush),
    }) as unknown as Parameters<typeof withBugseeEvent>[0];

  it('BOUNDS the flush handed to waitUntil', async () => {
    // The fake resolves unconditionally and the assertion does the work: a bare `flush()` fails this in
    // milliseconds with a readable diff, rather than by a 30s test timeout.
    const client = clientWith(() => Promise.resolve(true));
    const held: Array<Promise<unknown>> = [];
    withBugseeEvent(client, () => undefined)({ waitUntil: (p) => held.push(p) });
    await Promise.all(held);
    expect(client.flush).toHaveBeenCalledWith(expect.any(Number));
  });

  it('still accepts a bare onError function as the third argument', async () => {
    // The documented form in the package README. Reshaping the third parameter into an options object
    // must not break it.
    const onError = vi.fn();
    const client = clientWith(() => Promise.reject(new Error('flush blew up')));
    const held: Array<Promise<unknown>> = [];
    withBugseeEvent(client, () => undefined, onError)({ waitUntil: (p) => held.push(p) });
    await Promise.all(held);
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
  });

  it('REPORTS a flush that ran out of time rather than dropping it silently', async () => {
    // `flush` abandons on its deadline and says so by returning false; nobody read it.
    const onError = vi.fn();
    const client = clientWith(() => Promise.resolve(false));
    const held: Array<Promise<unknown>> = [];
    withBugseeEvent(client, () => undefined, { onError })({ waitUntil: (p) => held.push(p) });
    await Promise.all(held);
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
  });

  it('an abandoned flush with no deadline says so instead of printing undefinedms', async () => {
    const onError = vi.fn();
    const client = clientWith(() => Promise.resolve(false));
    const held: Array<Promise<unknown>> = [];
    withBugseeEvent(client, () => undefined, {
      onError,
      flushTimeoutMs: Number.POSITIVE_INFINITY,
    })({ waitUntil: (p) => held.push(p) });
    await Promise.all(held);
    const message = (onError.mock.calls[0]?.[0] as Error).message;
    expect(message).toContain('no flush deadline was set');
    expect(message).not.toContain('undefined');
  });

  describe('flushTimeoutMs validation', () => {
    const run = async (flushTimeoutMs?: unknown) => {
      const client = clientWith(() => Promise.resolve(true));
      const onError = vi.fn();
      const held: Array<Promise<unknown>> = [];
      const wrapped = withBugseeEvent(client, () => undefined, {
        onError,
        ...(flushTimeoutMs !== undefined ? { flushTimeoutMs } : {}),
      } as never);
      wrapped({ waitUntil: (p) => held.push(p) });
      wrapped({ waitUntil: (p) => held.push(p) });
      await Promise.all(held);
      return { client, onError };
    };

    it.each([
      [Number.NaN],
      [-1],
      [Number.NEGATIVE_INFINITY],
      ['5000'],
      [null],
    ])('an invalid %s falls back to the default and is reported once', async (bad) => {
      const { client, onError } = await run(bad);
      expect(client.flush).toHaveBeenCalledWith(SW_FLUSH_TIMEOUT_MS);
      expect(onError).toHaveBeenCalledTimes(1);
      expect((onError.mock.calls[0]?.[0] as Error).message).toContain('flushTimeoutMs');
    });

    it.each([
      [Number.POSITIVE_INFINITY],
      [2 ** 31 - 1],
      [2 ** 31],
    ])('%s is unbounded and not reported', async (value) => {
      const { client, onError } = await run(value);
      expect(client.flush).toHaveBeenCalledWith(undefined);
      expect(onError).not.toHaveBeenCalled();
    });

    it('unset keeps the default silently', async () => {
      const { client, onError } = await run();
      expect(client.flush).toHaveBeenCalledWith(SW_FLUSH_TIMEOUT_MS);
      expect(onError).not.toHaveBeenCalled();
    });
  });

  it('lets the caller choose the deadline', async () => {
    const client = clientWith(() => Promise.resolve(true));
    const held: Array<Promise<unknown>> = [];
    withBugseeEvent(client, () => undefined, { flushTimeoutMs: 4321 })({
      waitUntil: (p) => held.push(p),
    });
    await Promise.all(held);
    expect(client.flush).toHaveBeenCalledWith(4321);
  });
});
