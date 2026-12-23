import type { Bugsee } from '@bugsee/browser';
import {
  buildCrashJson,
  type CrashJson,
  createClient,
  parseV8Stack,
  type ReportingRequest,
  setCarrierClient,
  setCarrierPendingLaunch,
} from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { BugseeErrorBoundary } from './error-boundary';
import { createBugseeErrorHandlers } from './handlers';

/** The last link a report shows for `error` (the display-only component-stack link, when one was attached). */
const lastShown = (error: unknown) => {
  let link = buildCrashJson(error, { parseStack: parseV8Stack }).exception;
  while (link.cause !== undefined) link = link.cause;
  return link;
};

function fakeClient() {
  const logException = vi.fn(
    (
      _error: unknown,
      _options?: { mechanism?: string; unhandled?: boolean },
    ): Promise<{ ok: true }> => Promise.resolve({ ok: true }),
  );
  return { client: { logException } as unknown as Bugsee, logException };
}

const errorInfo = (componentStack: string | null) => ({ componentStack });
/** `onCaughtError` reports one microtask later (after a Bugsee boundary's own, synchronous report). */
const afterCaught = (): Promise<void> => Promise.resolve().then(() => {});

describe('createBugseeErrorHandlers', () => {
  it('returns onUncaughtError / onCaughtError that report the error with the component stack linked', () => {
    const { client, logException } = fakeClient();
    const handlers = createBugseeErrorHandlers({ getClient: () => client });
    const err = new Error('outside a boundary');
    handlers.onUncaughtError(err, errorInfo('\n    in Page'));
    expect(logException.mock.calls[0]?.[0]).toBe(err);
    const last = lastShown(err); // built once: a context applies to one report
    expect(last.reason).toContain('in Page'); // component stack linked through reportReactError
    expect(last.display_only).toBe(true);
  });

  it('onCaughtError reports too (a boundary that does not itself report), one microtask later, not synchronously', async () => {
    const { client, logException } = fakeClient();
    const handlers = createBugseeErrorHandlers({ getClient: () => client });
    handlers.onCaughtError(new Error('caught'), errorInfo(null));
    expect(logException).not.toHaveBeenCalled(); // a Bugsee boundary's componentDidCatch (same commit) files first
    await afterCaught();
    expect(logException).toHaveBeenCalledTimes(1);
  });

  it('the deferred onCaughtError report carries the call site captured at call time (a stackless value is located by the application, not by the microtask)', async () => {
    const { client, logException } = fakeClient();
    const handlers = createBugseeErrorHandlers({ getClient: () => client });
    handlers.onCaughtError('a thrown string', errorInfo(null));
    await afterCaught();
    const stack = (logException.mock.calls[0]?.[1] as { callSiteStack?: string }).callSiteStack;
    expect(typeof stack).toBe('string');
    expect(stack).toContain('handlers.test'); // this test (the caller) is on it
  });

  it('a throwing app onCaughtError still lets the report go first', async () => {
    const { client, logException } = fakeClient();
    const handlers = createBugseeErrorHandlers({
      getClient: () => client,
      onCaughtError: () => {
        throw new Error('app broke');
      },
    });
    const timers: Array<() => void> = [];
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      timers.push(fn);
      return 0;
    }) as never);
    handlers.onCaughtError(new Error('b'), errorInfo(null));
    await afterCaught();
    spy.mockRestore();
    expect(logException).toHaveBeenCalledTimes(1);
    // the app's own error is rethrown as an uncaught error (React's behaviour), never a rejection of the deferral
    expect(timers).toHaveLength(1);
    expect(() => timers[0]?.()).toThrow('app broke');
  });

  it('with a BugseeErrorBoundary that has NO fallback, the boundary`s own unhandled classification stands (the hook`s deferred report is a dedup no-op)', async () => {
    const report = vi.fn(async () => ({ ok: true }) as const);
    const client = createClient({
      triggerPipeline: { report } as never,
      scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    });
    client.launch();
    const handlers = createBugseeErrorHandlers({ getClient: () => client as never });
    const boundary = new BugseeErrorBoundary({ getClient: () => client as never, children: null });
    const error = new Error('render boom');
    handlers.onCaughtError(error, errorInfo(null)); // React 19 order: the root hook first,
    boundary.componentDidCatch(error, errorInfo(null) as never); // then the boundary
    await afterCaught();
    await afterCaught();
    expect(report).toHaveBeenCalledTimes(1);
    const sent = (report.mock.calls[0] as unknown as [ReportingRequest])[0];
    expect(sent.source).toEqual({ type: 'error', mechanism: 'react.error_boundary' });
    expect((sent.report.crash as CrashJson).handled).toBe(false);
  });

  describe('a thrown primitive caught by a BugseeErrorBoundary AND the root onCaughtError is filed once (#667)', () => {
    // Pairing needs the SAME resolver on both reporters: one per client, shared by the hook and the boundary built for it.
    const resolvers = new WeakMap<Bugsee, () => Bugsee>();
    const resolverOf = (client: Bugsee): (() => Bugsee) => {
      let r = resolvers.get(client);
      if (r === undefined) {
        r = () => client;
        resolvers.set(client, r);
      }
      return r;
    };
    const handlersOf = (client: Bugsee) =>
      createBugseeErrorHandlers({ getClient: resolverOf(client) });
    const boundaryOf = (client: Bugsee, props: Record<string, unknown> = {}) =>
      new BugseeErrorBoundary({ getClient: resolverOf(client), children: null, ...props } as never);
    /** React 19's order for one catch: the root hook (naming the boundary), then that boundary's `componentDidCatch`, synchronously. */
    const caughtBy = (
      handlers: ReturnType<typeof createBugseeErrorHandlers>,
      boundary: BugseeErrorBoundary,
      value: unknown,
      stack: string | null = '\n    in A',
      boundaryStack: string = stack ?? '',
    ): void => {
      handlers.onCaughtError(value, { componentStack: stack, errorBoundary: boundary });
      boundary.componentDidCatch(value as never, errorInfo(boundaryStack) as never);
    };
    const sym = Symbol('boom');
    const frozen = Object.freeze({ a: 1 });

    it.each([
      ['x'],
      [''],
      [null],
      [undefined],
      [42],
      [0],
      [Number.NaN],
      [true],
      [sym],
      [10n],
    ])('files primitive %s once, with the boundary`s classification', async (value) => {
      const { client, logException } = fakeClient();
      caughtBy(handlersOf(client), boundaryOf(client), value, '\n    in Page'); // no fallback: unhandled, react.error_boundary
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[1]).toMatchObject({
        mechanism: 'react.error_boundary',
        unhandled: true,
      });
    });

    it('still chains the app onCaughtError once when the boundary claimed the report', async () => {
      const { client } = fakeClient();
      const onCaughtError = vi.fn();
      const handlers = createBugseeErrorHandlers({ getClient: resolverOf(client), onCaughtError });
      caughtBy(handlers, boundaryOf(client), 'x');
      await afterCaught();
      expect(onCaughtError).toHaveBeenCalledTimes(1);
    });

    it('a boundary that is NOT ours leaves the hook`s report (handled, react.root_error) standing', async () => {
      const { client, logException } = fakeClient();
      handlersOf(client).onCaughtError('x', { componentStack: '\n    in A', errorBoundary: {} });
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('react.root_error');
    });

    it('a React that does not name the boundary never pairs: both file (as before)', async () => {
      const { client, logException } = fakeClient();
      const handlers = handlersOf(client);
      handlers.onCaughtError('x', errorInfo('\n    in A'));
      boundaryOf(client).componentDidCatch('x' as never, errorInfo('\n    in A') as never);
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(2);
    });

    it('two separate throws of the same primitive (two commits) are filed twice', async () => {
      const { client, logException } = fakeClient();
      const handlers = handlersOf(client);
      const boundary = boundaryOf(client);
      caughtBy(handlers, boundary, 'x');
      await afterCaught();
      caughtBy(handlers, boundary, 'x');
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(2);
    });

    it('a foreign-boundary catch and a Bugsee-boundary catch of the same value and stack in one tick: one report each', async () => {
      const { client, logException } = fakeClient();
      const handlers = handlersOf(client);
      handlers.onCaughtError('x', { componentStack: '\n    in A', errorBoundary: {} }); // a foreign boundary
      caughtBy(handlers, boundaryOf(client), 'x'); // a Bugsee boundary
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(2);
      expect(logException.mock.calls.map((c) => c[1]?.mechanism).sort()).toEqual([
        'react.error_boundary',
        'react.root_error',
      ]);
    });

    it('a Bugsee boundary in a root WITHOUT the hooks never claims another root`s entry (same value, same stack)', async () => {
      const { client, logException } = fakeClient();
      const handlers = handlersOf(client);
      handlers.onCaughtError('x', { componentStack: '\n    in A', errorBoundary: {} }); // root 1: foreign boundary
      boundaryOf(client).componentDidCatch('x' as never, errorInfo('\n    in A') as never); // root 2: no hook
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(2); // root 1's catch is NOT lost
    });

    it('two Bugsee boundaries catching the same primitive in one tick claim their own entry each: both file, the hook files nothing', async () => {
      const { client, logException } = fakeClient();
      const handlers = handlersOf(client);
      caughtBy(handlers, boundaryOf(client), 'x');
      caughtBy(handlers, boundaryOf(client), 'x');
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(2);
      expect(logException.mock.calls.every((c) => c[1]?.mechanism === 'react.error_boundary')).toBe(
        true,
      );
    });

    it.each([
      ['no client is launched', () => undefined],
      [
        'its client resolver throws',
        () => {
          throw new Error('resolver');
        },
      ],
    ])('a boundary whose report goes nowhere (%s) does not silence the hook', async (_n, dead) => {
      const { client, logException } = fakeClient();
      let boundaryPhase = true;
      // ONE resolver for both reporters (so they pair): dead while the boundary reports, live when the hook's deferred report resolves.
      const shared = (): Bugsee | undefined => (boundaryPhase ? dead() : client);
      const handlers = createBugseeErrorHandlers({ getClient: shared as never });
      caughtBy(
        handlers,
        new BugseeErrorBoundary({ getClient: shared, children: null } as never),
        'x',
      );
      boundaryPhase = false;
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('react.root_error');
    });

    it('reporters with DIFFERENT resolvers never pair (they may reach different clients): each files', async () => {
      const { client, logException } = fakeClient();
      const handlers = createBugseeErrorHandlers({ getClient: () => client });
      const boundary = new BugseeErrorBoundary({
        getClient: () => client,
        children: null,
      } as never);
      caughtBy(handlers, boundary, 'x');
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(2);
    });

    it('a boundary on a launch still in flight (default resolver) claims at the commit, not at the held delivery: filed once', async () => {
      const { client, logException } = fakeClient();
      let finish!: () => void;
      setCarrierPendingLaunch(
        new Promise<void>((resolve) => {
          finish = () => {
            setCarrierClient(client);
            resolve();
          };
        }),
      );
      try {
        caughtBy(
          createBugseeErrorHandlers({}),
          new BugseeErrorBoundary({ children: null } as never),
          'x',
        );
        await afterCaught();
        finish();
        await new Promise((r) => setTimeout(r, 20));
        expect(logException).toHaveBeenCalledTimes(1);
        expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('react.error_boundary');
      } finally {
        setCarrierPendingLaunch(undefined);
        setCarrierClient(undefined);
      }
    });

    it('a different value is a different catch', async () => {
      const { client, logException } = fakeClient();
      const handlers = handlersOf(client);
      const boundary = boundaryOf(client);
      handlers.onCaughtError('x', { componentStack: '\n    in A', errorBoundary: boundary });
      boundary.componentDidCatch('y' as never, errorInfo('\n    in A') as never);
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(2);
    });

    it('a boundary with no root hook leaves no residue that swallows a later hook report', async () => {
      const { client, logException } = fakeClient();
      const boundary = boundaryOf(client);
      boundary.componentDidCatch('x' as never, errorInfo('\n    in A') as never);
      handlersOf(client).onCaughtError('x', { componentStack: '\n    in A', errorBoundary: {} });
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['a function', () => {}],
      ['a frozen object', frozen],
    ])('%s is never paired, even on a shared resolver: the core`s instance dedup owns objects, so the hook still files its own report', async (_n, value) => {
      const { client, logException } = fakeClient(); // a fake client has no core dedup: both reports reach it
      caughtBy(handlersOf(client), boundaryOf(client), value);
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(2);
    });
  });

  describe('classification: unhandled unless the app passed its own callback', () => {
    it('no app callback: onUncaughtError is UNHANDLED; onCaughtError (a boundary caught it) is HANDLED; both react.root_error', async () => {
      const { client, logException } = fakeClient();
      const handlers = createBugseeErrorHandlers({ getClient: () => client });
      handlers.onUncaughtError(new Error('a'), errorInfo(null));
      handlers.onCaughtError(new Error('b'), errorInfo(null));
      await afterCaught();
      expect(logException.mock.calls[0]?.[1]).toMatchObject({
        mechanism: 'react.root_error',
        unhandled: true,
      });
      expect(logException.mock.calls[1]?.[1]?.mechanism).toBe('react.root_error');
      expect('unhandled' in (logException.mock.calls[1]?.[1] ?? {})).toBe(false);
    });

    it('an app onUncaughtError makes THAT hook handled, runs after the report, and gets React`s arguments', async () => {
      const { client, logException } = fakeClient();
      const order: string[] = [];
      logException.mockImplementation(() => {
        order.push('report');
        return Promise.resolve({ ok: true });
      });
      const onUncaughtError = vi.fn(() => {
        order.push('app');
      });
      const handlers = createBugseeErrorHandlers({ getClient: () => client, onUncaughtError });
      const err = new Error('a');
      const info = errorInfo('\n    in X');
      handlers.onUncaughtError(err, info);
      handlers.onCaughtError(new Error('b'), errorInfo(null)); // no app callback for THIS hook
      await afterCaught();
      expect(order).toEqual(['report', 'app', 'report']);
      expect(onUncaughtError).toHaveBeenCalledWith(err, info);
      expect('unhandled' in (logException.mock.calls[0]?.[1] ?? {})).toBe(false);
      expect('unhandled' in (logException.mock.calls[1]?.[1] ?? {})).toBe(false); // caught by a boundary: handled
    });

    it('an app onCaughtError is chained AFTER the report (so its own logException cannot claim the error first)', async () => {
      const { client, logException } = fakeClient();
      const order: string[] = [];
      logException.mockImplementation(() => {
        order.push('report');
        return Promise.resolve({ ok: true });
      });
      const onCaughtError = vi.fn(() => {
        order.push('app');
      });
      const handlers = createBugseeErrorHandlers({ getClient: () => client, onCaughtError });
      const err = new Error('b');
      const info = errorInfo(null);
      handlers.onCaughtError(err, info);
      await afterCaught();
      expect(order).toEqual(['report', 'app']);
      expect(onCaughtError).toHaveBeenCalledWith(err, info);
      expect('unhandled' in (logException.mock.calls[0]?.[1] ?? {})).toBe(false);
    });

    it('an explicit `handled` overrides the callback rule', () => {
      const { client, logException } = fakeClient();
      const handlers = createBugseeErrorHandlers({
        getClient: () => client,
        onUncaughtError: () => {},
        handled: false,
      });
      handlers.onUncaughtError(new Error('a'), errorInfo(null));
      expect(logException.mock.calls[0]?.[1]?.unhandled).toBe(true);
      const other = createBugseeErrorHandlers({ getClient: () => client, handled: true });
      other.onUncaughtError(new Error('c'), errorInfo(null));
      expect('unhandled' in (logException.mock.calls[1]?.[1] ?? {})).toBe(false);
    });

    it('a throwing app callback does not lose the report (it ran first)', () => {
      const { client, logException } = fakeClient();
      const handlers = createBugseeErrorHandlers({
        getClient: () => client,
        onUncaughtError: () => {
          throw new Error('app callback broke');
        },
      });
      expect(() => handlers.onUncaughtError(new Error('a'), errorInfo(null))).toThrow(
        'app callback broke',
      );
      expect(logException).toHaveBeenCalledTimes(1);
    });
  });

  it('threads the mechanism option through', () => {
    const { client, logException } = fakeClient();
    const handlers = createBugseeErrorHandlers({
      getClient: () => client,
      mechanism: 'programmatic',
    });
    handlers.onUncaughtError(new Error('x'), errorInfo(null));
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('programmatic');
  });

  it('tolerates a null component stack (nothing linked) and a missing errorInfo', () => {
    const { client, logException } = fakeClient();
    const handlers = createBugseeErrorHandlers({ getClient: () => client });
    const err = new Error('x');
    handlers.onUncaughtError(err, errorInfo(null));
    expect(lastShown(err).reason).not.toContain('React component stack'); // null stack → nothing linked
    expect(() =>
      handlers.onUncaughtError(new Error('y'), undefined as unknown as { componentStack: null }),
    ).not.toThrow(); // a missing errorInfo must not throw
    expect(logException).toHaveBeenCalledTimes(2);
  });

  it('is a no-op when no SDK is launched', () => {
    const handlers = createBugseeErrorHandlers({ getClient: () => undefined });
    expect(() => handlers.onUncaughtError(new Error('x'), errorInfo(null))).not.toThrow();
  });
});
