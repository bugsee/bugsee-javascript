import { describe, expect, it, vi } from 'vitest';
import {
  AWAITED_FLUSH_TIMEOUT_MS,
  DEFERRED_FLUSH_TIMEOUT_MS,
  REMOTE_DEDUPE_MAX_ENTRIES,
  REMOTE_DEDUPE_WINDOW_MS,
  resolveEdgeStore,
  runInEdgeContext,
} from './edge-context';
import { type Bugsee, EdgeContextStoreToken } from './launch';
import { createEdgeRequestContextStore } from './request-context-store';

// A fake launched edge client: a real edge context store (single-slot in node), spied logException + flush.
function fakeClient(over: { withStore?: boolean } = {}) {
  const withStore = over.withStore ?? true;
  const store = createEdgeRequestContextStore();
  const logException = vi.fn((_e: unknown, _o?: unknown) => Promise.resolve({ ok: true }));
  const flush = vi.fn((_timeoutMs?: number) => Promise.resolve(true));
  const client = {
    logException,
    flush,
    getService: (token: unknown) => {
      if (token === EdgeContextStoreToken) {
        if (!withStore) throw new Error('not registered');
        return store;
      }
      return undefined;
    },
  } as unknown as Bugsee;
  return { client, store, logException, flush };
}

describe('runInEdgeContext', () => {
  it('runs fn inside a context stamped with the given attributes', async () => {
    const { client, store } = fakeClient();
    let id: string | undefined;
    let attrs: Record<string, unknown> | undefined;
    await runInEdgeContext(
      client,
      { attributes: { 'faas.trigger': 'timer' }, ctx: { waitUntil: vi.fn() } },
      () => {
        id = store.getCurrent()?.contextId;
        attrs = store.getCurrent()?.attributes;
        return 'ok';
      },
    );
    expect(typeof id).toBe('string');
    expect(attrs).toEqual({ 'faas.trigger': 'timer' });
  });

  it('opens a context with NO attributes when none are given (the undefined-attributes branch)', async () => {
    const { client, store } = fakeClient();
    let id: string | undefined;
    let attrs: unknown = 'untouched';
    await runInEdgeContext(client, {}, () => {
      id = store.getCurrent()?.contextId;
      attrs = store.getCurrent()?.attributes;
      return 0;
    });
    expect(typeof id).toBe('string');
    expect(attrs).toBeUndefined(); // contextId only — no attributes key
  });

  it("returns fn's result on a clean invocation and flushes a no-op via waitUntil", async () => {
    const { client, flush } = fakeClient();
    const waitUntil = vi.fn();
    const result = await runInEdgeContext(client, { ctx: { waitUntil } }, () => 42);
    expect(result).toBe(42);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(waitUntil.mock.calls[0]?.[0]).toBeInstanceOf(Promise); // the flush() promise is handed to waitUntil
  });

  it('captures + RETHROWS a thrown error WHILE the context is still active (correlated)', async () => {
    const { client, store, logException, flush } = fakeClient();
    let ctxIdAtLog: string | undefined;
    logException.mockImplementation(() => {
      ctxIdAtLog = store.getCurrent()?.contextId;
      return Promise.resolve({ ok: true });
    });
    const boom = new Error('boom');
    // sync throw → the catch (and logException) run inside run()'s frame (deterministic, no real-ALS timing)
    await expect(
      runInEdgeContext(client, { ctx: { waitUntil: vi.fn() } }, () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(logException).toHaveBeenCalledWith(boom, {
      mechanism: 'uncaught',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
    expect(logException.mock.calls[0]?.[1]).not.toHaveProperty('uncaught'); // the isolate survives: unhandled, never a crash (#678)
    expect(typeof ctxIdAtLog).toBe('string'); // logException fired INSIDE the context (report stays correlated)
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('BOUNDS the awaited flush, so a stuck upload cannot hold the customer’s response open', async () => {
    // A bundle's retry ladder is 10s + 20s + 40s inside createIssue and again inside the signed PUT, so
    // an unbounded flush can run ~140 s — and on the Durable Object path this one is holding the
    // CUSTOMER's HTTP response open for all of it. Bounding costs no delivery the platform would have
    // provided anyway: the isolate is killed at the platform's own budget regardless, so waiting longer
    // buys nothing and risks the request.
    //
    // The fake RESOLVES unconditionally and the assertion does the work. An earlier version resolved only
    // when given a deadline, so removing the bound made this fail by 30s test timeout — no expected /
    // received, 30s of CI wall clock per regression, and indistinguishable from runner flakiness, which
    // is how a hanging test gets "fixed" by raising the timeout instead of read.
    const { client, flush } = fakeClient();
    await runInEdgeContext(client, { ctx: { waitUntil: vi.fn() }, awaitFlush: true }, () => 'ok');
    expect(flush).toHaveBeenCalledWith(expect.any(Number));
  });

  it('lets the caller choose the flush deadline via flushTimeoutMs', async () => {
    const { client, flush } = fakeClient();
    await runInEdgeContext(
      client,
      { ctx: { waitUntil: vi.fn() }, awaitFlush: true, flushTimeoutMs: 1234 },
      () => 'ok',
    );
    expect(flush).toHaveBeenCalledWith(1234);
  });

  it('honours flushTimeoutMs on the DEFERRED path too, not only the awaited one', async () => {
    // The awaited path is the Durable Object one; `waitUntil` is the DEFAULT path, so an override that
    // worked only under `awaitFlush` was unreachable for almost every caller — and replacing the
    // deferred `??` with the bare constant passed the whole package suite.
    const { client, flush } = fakeClient();
    const held: Array<Promise<unknown>> = [];
    await runInEdgeContext(
      client,
      { ctx: { waitUntil: (p) => held.push(p) }, flushTimeoutMs: 777 },
      () => 'ok',
    );
    await Promise.all(held);
    expect(flush).toHaveBeenCalledWith(777);
  });

  it('treats a non-finite flushTimeoutMs as genuinely UNBOUNDED', async () => {
    // The TSDoc promised `Number.POSITIVE_INFINITY` restores the old unbounded behaviour. It did not:
    // `flush` races `sleep(timeout)`, and `setTimeout(fn, Infinity)` coerces to 0 and fires IMMEDIATELY,
    // so passing Infinity made the flush give up at once — the precise opposite of what was documented.
    const { client, flush } = fakeClient();
    await runInEdgeContext(
      client,
      { ctx: { waitUntil: vi.fn() }, awaitFlush: true, flushTimeoutMs: Number.POSITIVE_INFINITY },
      () => 'ok',
    );
    expect(flush).toHaveBeenCalledWith(undefined); // no deadline reaches the client
  });

  describe('flushTimeoutMs validation', () => {
    const run = async (flushTimeoutMs: unknown, extra: Record<string, unknown> = {}) => {
      const { client, flush } = fakeClient();
      const onError = vi.fn();
      const held: Array<Promise<unknown>> = [];
      await runInEdgeContext(
        client,
        {
          ctx: { waitUntil: (p: Promise<unknown>) => held.push(p) },
          onError,
          ...(flushTimeoutMs !== undefined ? { flushTimeoutMs } : {}),
          ...extra,
        } as never,
        () => 'ok',
      );
      await Promise.all(held);
      return { flush, onError };
    };

    it.each([
      [Number.NaN],
      [-1],
      [Number.NEGATIVE_INFINITY],
      ['5000'],
      [null],
    ])('an invalid %s falls back to the DEFERRED default and is reported', async (bad) => {
      const { flush, onError } = await run(bad);
      expect(flush).toHaveBeenCalledWith(DEFERRED_FLUSH_TIMEOUT_MS);
      expect(onError).toHaveBeenCalledTimes(1);
      expect((onError.mock.calls[0]?.[0] as Error).message).toContain('flushTimeoutMs');
    });

    it('an invalid value on the AWAITED path falls back to the awaited default', async () => {
      const { flush, onError } = await run(Number.NaN, { awaitFlush: true });
      expect(flush).toHaveBeenCalledWith(AWAITED_FLUSH_TIMEOUT_MS);
      expect(onError).toHaveBeenCalledTimes(1);
    });

    it.each([
      [Number.POSITIVE_INFINITY],
      [2 ** 31 - 1],
      [2 ** 31],
    ])('%s is unbounded and not reported', async (value) => {
      const { flush, onError } = await run(value);
      expect(flush).toHaveBeenCalledWith(undefined);
      expect(onError).not.toHaveBeenCalled();
    });

    it('unset keeps the default silently; a normal value is used', async () => {
      const unset = await run(undefined);
      expect(unset.flush).toHaveBeenCalledWith(DEFERRED_FLUSH_TIMEOUT_MS);
      expect(unset.onError).not.toHaveBeenCalled();
      expect((await run(4000)).flush).toHaveBeenCalledWith(4000);
    });

    it('a computed option that differs every request tells a sink a bounded number of times', async () => {
      const { client } = fakeClient();
      const onError = vi.fn();
      const held: Array<Promise<unknown>> = [];
      for (let i = 1; i <= 50; i++) {
        await runInEdgeContext(
          client,
          {
            ctx: { waitUntil: (p: Promise<unknown>) => held.push(p) },
            onError,
            flushTimeoutMs: -i,
          },
          () => 'ok',
        );
      }
      await Promise.all(held);
      expect(onError).toHaveBeenCalledTimes(8);
    });

    it('a shared sink is told each DISTINCT misconfiguration once', async () => {
      const { client } = fakeClient();
      const onError = vi.fn();
      const held: Array<Promise<unknown>> = [];
      for (const bad of [-5, Number.NaN, -5, Number.NaN]) {
        await runInEdgeContext(
          client,
          {
            ctx: { waitUntil: (p: Promise<unknown>) => held.push(p) },
            onError,
            flushTimeoutMs: bad,
          },
          () => 'ok',
        );
      }
      await Promise.all(held);
      expect(onError).toHaveBeenCalledTimes(2);
      expect(onError.mock.calls.map((c) => (c[0] as Error).message)).toEqual([
        expect.stringContaining('(-5)'),
        expect.stringContaining('(NaN)'),
      ]);
    });

    it('tells a given sink once, not once per invocation; no sink is fine', async () => {
      const { client, flush } = fakeClient();
      const onError = vi.fn();
      const held: Array<Promise<unknown>> = [];
      for (let i = 0; i < 3; i++) {
        await runInEdgeContext(
          client,
          { ctx: { waitUntil: (p) => held.push(p) }, onError, flushTimeoutMs: -5 },
          () => 'ok',
        );
      }
      await runInEdgeContext(
        client,
        { ctx: { waitUntil: (p) => held.push(p) }, flushTimeoutMs: -5 },
        () => 'ok',
      );
      await Promise.all(held);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(flush).toHaveBeenCalledTimes(4);
      expect(flush).toHaveBeenLastCalledWith(DEFERRED_FLUSH_TIMEOUT_MS);
    });
  });

  it('REPORTS a flush that ran out of time instead of dropping the report silently', async () => {
    // `client.flush(timeout)` is a race, not a cancel: it abandons and says so by returning false. On the
    // edge tier there is no durable queue and no next launch, so an abandoned flush is a permanently lost
    // incident. Nobody read the boolean, so the loss was invisible.
    const onError = vi.fn();
    const { client, flush } = fakeClient();
    flush.mockResolvedValue(false); // deadline won the race
    await runInEdgeContext(
      client,
      { ctx: { waitUntil: vi.fn() }, awaitFlush: true, onError },
      () => 'ok',
    );
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
  });

  it('an abandoned flush names the deadline, or says there was none when unbounded', async () => {
    for (const [timeout, expected] of [
      [1500, 'within 1500ms'],
      [Number.POSITIVE_INFINITY, 'no flush deadline was set'],
    ] as const) {
      const onError = vi.fn();
      const { client, flush } = fakeClient();
      flush.mockResolvedValue(false);
      await runInEdgeContext(
        client,
        { ctx: { waitUntil: vi.fn() }, awaitFlush: true, onError, flushTimeoutMs: timeout },
        () => 'ok',
      );
      const message = (onError.mock.calls[0]?.[0] as Error).message;
      expect(message).toContain(expected);
      expect(message).not.toContain('undefined');
    }
  });

  it('BOUNDS the deferred (waitUntil) flush too, with a longer deadline than the awaited one', async () => {
    // Off the response path, so it may run longer — but still not unbounded: the platform's extend-lifetime
    // budget is finite and an upload that outlives it is killed mid-flight either way.
    const { client, flush } = fakeClient();
    const held: Array<Promise<unknown>> = [];
    await runInEdgeContext(client, { ctx: { waitUntil: (p) => held.push(p) } }, () => 'ok');
    await Promise.all(held);
    const awaited = flush.mock.calls[0]?.[0];
    expect(awaited).toEqual(expect.any(Number));
    expect(awaited as number).toBeGreaterThan(AWAITED_FLUSH_TIMEOUT_MS);
  });

  it('AWAITS client.flush() in-request when awaitFlush is set (instead of deferring to waitUntil)', async () => {
    const { client, flush } = fakeClient();
    const waitUntil = vi.fn();
    let releaseFlush: (value: boolean) => void = () => {};
    flush.mockReturnValue(
      new Promise<boolean>((resolve) => {
        releaseFlush = resolve;
      }),
    );
    let settled = false;
    const call = runInEdgeContext(
      client,
      { ctx: { waitUntil }, awaitFlush: true },
      () => 'ok',
    ).then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false); // the invocation has NOT resolved — it is awaiting the flush
    expect(waitUntil).not.toHaveBeenCalled(); // and did NOT defer to waitUntil (which is inert on a DO)
    releaseFlush(true);
    await call;
    expect(settled).toBe(true); // resolves only once the flush completes
  });

  it('degrades to no context when the client has no edge store (still captures + rethrows + flushes)', async () => {
    const { client, logException, flush } = fakeClient({ withStore: false });
    await expect(
      runInEdgeContext(client, {}, () => {
        throw new Error('x');
      }),
    ).rejects.toThrow('x');
    expect(logException).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledTimes(1);
  });
});

describe('resolveEdgeStore', () => {
  it('returns the registered edge context store', () => {
    const { client, store } = fakeClient();
    expect(resolveEdgeStore(client)).toBe(store);
  });

  it('returns undefined when the client is not a launched edge client (getService throws)', () => {
    const { client } = fakeClient({ withStore: false });
    expect(resolveEdgeStore(client)).toBeUndefined();
  });
});

// The per-invocation context carries the TENANT.
//
// `contextId` is per-invocation; `owner` is the tenant, so a Durable Object's rolling window stays
// per-tenant and its incident bundle cannot pick up another DO's capture (proven on real workerd).
describe('runInEdgeContext — owner (tenant key)', () => {
  it('puts the supplied owner on the context the handler runs in', async () => {
    const { client, store } = fakeClient();
    let owner: string | undefined;
    await runInEdgeContext(client, { owner: 'do-tenant-A' }, () => {
      owner = store.getCurrent()?.owner;
    });
    expect(owner).toBe('do-tenant-A');
  });

  it('leaves owner undefined when none is supplied (fetch handlers are single-tenant)', async () => {
    const { client, store } = fakeClient();
    let owner: string | undefined = 'sentinel';
    await runInEdgeContext(client, {}, () => {
      owner = store.getCurrent()?.owner;
    });
    expect(owner).toBeUndefined();
  });

  it('keeps contextId per-invocation while owner stays constant across them', async () => {
    const { client, store } = fakeClient();
    const seen: Array<{ id?: string; owner?: string }> = [];
    const record = () =>
      seen.push({ id: store.getCurrent()?.contextId, owner: store.getCurrent()?.owner });
    await runInEdgeContext(client, { owner: 'do-tenant-A' }, record);
    await runInEdgeContext(client, { owner: 'do-tenant-A' }, record);
    expect(seen[0]?.owner).toBe('do-tenant-A');
    expect(seen[1]?.owner).toBe('do-tenant-A');
    expect(seen[0]?.id).not.toBe(seen[1]?.id); // per-invocation, as before
  });
});

describe('runInEdgeContext — a thrown non-Error', () => {
  it('is reported with a marker-led call site, and an Error with none', async () => {
    const { client, logException } = fakeClient();
    const ctx = { ctx: { waitUntil: vi.fn() } };
    await runInEdgeContext(client, ctx, () => {
      throw 'thrown string';
    }).catch(() => undefined);
    const options = logException.mock.calls[0]?.[1] as { callSiteStack?: string };
    expect(typeof options.callSiteStack).toBe('string');
    expect(options.callSiteStack).toContain('runInEdgeContext'); // the platform-side caller is context
    expect(options.callSiteStack).not.toMatch(/at (?:\S+\.)?capture /);
    await runInEdgeContext(client, ctx, () => {
      throw new Error('real');
    }).catch(() => undefined);
    // An Error is given it too (round 17): one whose stack was stripped is located by it, never by this SDK wrapper.
    expect((logException.mock.calls[1]?.[1] as { callSiteStack?: string }).callSiteStack).toContain(
      'runInEdgeContext',
    );
  });
});

describe('runInEdgeContext — the remote copy of an error already captured is not captured again', () => {
  const ctx = () => ({ ctx: { waitUntil: vi.fn() } });

  it('still captures and rethrows two DIFFERENT local errors', async () => {
    const { client, logException } = fakeClient();
    await runInEdgeContext(client, ctx(), () => {
      throw new Error('a');
    }).catch(() => undefined);
    await runInEdgeContext(client, ctx(), () => {
      throw new Error('b');
    }).catch(() => undefined);
    expect(logException).toHaveBeenCalledTimes(2);
  });

  it('captures a thrown primitive every time', async () => {
    const { client, logException } = fakeClient();
    for (let i = 0; i < 2; i++) {
      await runInEdgeContext(client, ctx(), () => {
        throw 'same string';
      }).catch(() => undefined);
    }
    expect(logException).toHaveBeenCalledTimes(2);
  });

  describe('a REMOTE copy (Durable Object stub rethrow)', () => {
    // workerd re-creates an exception thrown by a remote Durable Object in the caller as a NEW object
    // tagged `remote: true`, so identity alone cannot link it to the capture the DO side already made.
    const remote = (message: string, name = 'Error') =>
      Object.assign(new Error(message), { name, remote: true });

    it('is skipped when the same name+message was just captured in this isolate', async () => {
      const { client, logException } = fakeClient();
      await runInEdgeContext(client, ctx(), () => {
        throw new Error('do failed');
      }).catch(() => undefined);
      const copy = remote('do failed');
      await expect(
        runInEdgeContext(client, ctx(), () => {
          throw copy;
        }),
      ).rejects.toBe(copy); // skipped for capture, still rethrown
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('treats the remote copy as an Error even when it was built in another realm', async () => {
      const { client, logException } = fakeClient();
      await runInEdgeContext(client, ctx(), () => {
        throw new Error('realm do failed');
      }).catch(() => undefined);
      const copy = {
        name: 'Error',
        message: 'realm do failed',
        stack: 'Error: realm do failed\n    at f (a.js:1:1)',
        remote: true,
      };
      await expect(
        runInEdgeContext(client, ctx(), () => {
          throw copy;
        }),
      ).rejects.toBe(copy);
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('is captured when nothing like it was captured here (an uninstrumented remote)', async () => {
      const { client, logException } = fakeClient();
      await runInEdgeContext(client, ctx(), () => {
        throw remote('from another worker');
      }).catch(() => undefined);
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('keeps reporting a remote that nothing here captured (it never claims its own repeats)', async () => {
      const { client, logException } = fakeClient();
      for (let i = 0; i < 3; i++) {
        await runInEdgeContext(client, ctx(), () => {
          throw remote('uninstrumented remote keeps failing');
        }).catch(() => undefined);
      }
      expect(logException).toHaveBeenCalledTimes(3);
    });

    it('is captured when only the message OR only the name matches', async () => {
      const { client, logException } = fakeClient();
      await runInEdgeContext(client, ctx(), () => {
        throw new Error('shared message');
      }).catch(() => undefined);
      await runInEdgeContext(client, ctx(), () => {
        throw remote('shared message', 'TypeError');
      }).catch(() => undefined);
      await runInEdgeContext(client, ctx(), () => {
        throw remote('other message');
      }).catch(() => undefined);
      expect(logException).toHaveBeenCalledTimes(3);
    });

    it('is captured when the matching capture is older than the window', async () => {
      vi.useFakeTimers();
      try {
        const { client, logException } = fakeClient();
        await runInEdgeContext(client, ctx(), () => {
          throw new Error('stale one');
        }).catch(() => undefined);
        vi.advanceTimersByTime(REMOTE_DEDUPE_WINDOW_MS + 1);
        await runInEdgeContext(client, ctx(), () => {
          throw remote('stale one');
        }).catch(() => undefined);
        expect(logException).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('treats the window edge as inclusive and `remote` as strictly boolean true', async () => {
      vi.useFakeTimers();
      try {
        const { client, logException } = fakeClient();
        await runInEdgeContext(client, ctx(), () => {
          throw new Error('edge case');
        }).catch(() => undefined);
        vi.advanceTimersByTime(REMOTE_DEDUPE_WINDOW_MS); // exactly at the window: still a duplicate
        await runInEdgeContext(client, ctx(), () => {
          throw remote('edge case');
        }).catch(() => undefined);
        expect(logException).toHaveBeenCalledTimes(1);
        await runInEdgeContext(client, ctx(), () => {
          throw Object.assign(new Error('edge case'), { remote: 'yes' });
        }).catch(() => undefined);
        expect(logException).toHaveBeenCalledTimes(2); // truthy-but-not-true is a local error
      } finally {
        vi.useRealTimers();
      }
    });

    it('does NOT dedupe a local (non-remote) error that merely repeats an earlier message', async () => {
      const { client, logException } = fakeClient();
      for (let i = 0; i < 2; i++) {
        await runInEdgeContext(client, ctx(), () => {
          throw new Error('repeats legitimately');
        }).catch(() => undefined);
      }
      expect(logException).toHaveBeenCalledTimes(2);
    });

    it('is captured when it is not an Error instance, even if it looks like one', async () => {
      const { client, logException } = fakeClient();
      await runInEdgeContext(client, ctx(), () => {
        throw new Error('looks alike');
      }).catch(() => undefined);
      await runInEdgeContext(client, ctx(), () => {
        throw { name: 'Error', message: 'looks alike', remote: true };
      }).catch(() => undefined);
      expect(logException).toHaveBeenCalledTimes(2);
    });

    it('refreshes a fingerprint when the same error is captured again (eviction is by recency)', async () => {
      const { client, logException } = fakeClient();
      const local = (message: string) =>
        runInEdgeContext(client, ctx(), () => {
          throw new Error(message);
        }).catch(() => undefined);
      await local('refreshed'); // oldest
      for (let i = 0; i < REMOTE_DEDUPE_MAX_ENTRIES - 1; i++) {
        await local(`filler ${i}`);
      }
      await local('refreshed'); // captured again -> now the NEWEST, so it must outlive the next eviction
      await local('one more'); // overflows the table: evicts the oldest, which is now a filler
      const before = logException.mock.calls.length;
      await runInEdgeContext(client, ctx(), () => {
        throw remote('refreshed');
      }).catch(() => undefined);
      expect(logException.mock.calls.length).toBe(before); // still remembered -> deduped
    });

    it('keeps the fingerprint table bounded', async () => {
      const { client, logException } = fakeClient();
      for (let i = 0; i < REMOTE_DEDUPE_MAX_ENTRIES + 5; i++) {
        await runInEdgeContext(client, ctx(), () => {
          throw new Error(`distinct ${i}`);
        }).catch(() => undefined);
      }
      // the oldest fell out of the table → its remote copy is captured; the newest is still deduped
      await runInEdgeContext(client, ctx(), () => {
        throw remote('distinct 0');
      }).catch(() => undefined);
      await runInEdgeContext(client, ctx(), () => {
        throw remote(`distinct ${REMOTE_DEDUPE_MAX_ENTRIES + 4}`);
      }).catch(() => undefined);
      expect(logException).toHaveBeenCalledTimes(REMOTE_DEDUPE_MAX_ENTRIES + 5 + 1);
    });
  });
});
