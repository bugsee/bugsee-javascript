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
    const boundaryOf = (client: Bugsee, props: Record<string, unknown> = {}) =>
      new BugseeErrorBoundary({ getClient: () => client, children: null, ...props } as never);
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
      const handlers = createBugseeErrorHandlers({ getClient: () => client });
      const boundary = boundaryOf(client); // no fallback: unhandled, react.error_boundary
      handlers.onCaughtError(value, errorInfo('\n    in Page')); // React 19 order: root hook first,
      boundary.componentDidCatch(value as never, errorInfo('\n    in Page') as never); // then the boundary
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
      const handlers = createBugseeErrorHandlers({ getClient: () => client, onCaughtError });
      handlers.onCaughtError('x', errorInfo('\n    in A'));
      boundaryOf(client).componentDidCatch('x' as never, errorInfo('\n    in A') as never);
      await afterCaught();
      expect(onCaughtError).toHaveBeenCalledTimes(1);
    });

    it('a null stack on the hook and an empty one on the boundary are the same catch', async () => {
      const { client, logException } = fakeClient();
      const handlers = createBugseeErrorHandlers({ getClient: () => client });
      handlers.onCaughtError('x', errorInfo(null));
      boundaryOf(client).componentDidCatch('x' as never, errorInfo('') as never);
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('a boundary that is NOT ours leaves the hook`s report (handled, react.root_error) standing', async () => {
      const { client, logException } = fakeClient();
      const handlers = createBugseeErrorHandlers({ getClient: () => client });
      handlers.onCaughtError('x', errorInfo('\n    in A'));
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('react.root_error');
    });

    it('two separate throws of the same primitive (two commits) are filed twice', async () => {
      const { client, logException } = fakeClient();
      const handlers = createBugseeErrorHandlers({ getClient: () => client });
      handlers.onCaughtError('x', errorInfo('\n    in A'));
      boundaryOf(client).componentDidCatch('x' as never, errorInfo('\n    in A') as never);
      await afterCaught();
      handlers.onCaughtError('x', errorInfo('\n    in A'));
      boundaryOf(client).componentDidCatch('x' as never, errorInfo('\n    in A') as never);
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(2);
    });

    it('a Bugsee-boundary catch and a foreign-boundary catch of the same value in one tick: one report each (one entry pairs with one catch)', async () => {
      const { client, logException } = fakeClient();
      const handlers = createBugseeErrorHandlers({ getClient: () => client });
      handlers.onCaughtError('x', errorInfo('\n    in A')); // caught by a Bugsee boundary
      boundaryOf(client).componentDidCatch('x' as never, errorInfo('\n    in A') as never);
      handlers.onCaughtError('x', errorInfo('\n    in A')); // caught by a foreign boundary
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(2);
      expect(logException.mock.calls.map((c) => c[1]?.mechanism).sort()).toEqual([
        'react.error_boundary',
        'react.root_error',
      ]);
    });

    it('two Bugsee boundaries catching the same primitive in one tick claim one entry each: both file, the hook files nothing', async () => {
      const { client, logException } = fakeClient();
      const handlers = createBugseeErrorHandlers({ getClient: () => client });
      handlers.onCaughtError('x', errorInfo('\n    in A'));
      handlers.onCaughtError('x', errorInfo('\n    in A'));
      boundaryOf(client).componentDidCatch('x' as never, errorInfo('\n    in A') as never);
      boundaryOf(client).componentDidCatch('x' as never, errorInfo('\n    in A') as never);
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
    ])('a boundary whose report goes nowhere (%s) does not silence the hook', async (_n, getClient) => {
      const { client, logException } = fakeClient();
      const handlers = createBugseeErrorHandlers({ getClient: () => client });
      handlers.onCaughtError('x', errorInfo('\n    in A'));
      boundaryOf(undefined as never, { getClient, onError: undefined }).componentDidCatch(
        'x' as never,
        errorInfo('\n    in A') as never,
      );
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('react.root_error');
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
        const handlers = createBugseeErrorHandlers({});
        handlers.onCaughtError('x', errorInfo('\n    in A'));
        new BugseeErrorBoundary({ children: null } as never).componentDidCatch(
          'x' as never,
          errorInfo('\n    in A') as never,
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

    it('a different value or a different component stack is a different catch', async () => {
      const { client, logException } = fakeClient();
      const handlers = createBugseeErrorHandlers({ getClient: () => client });
      handlers.onCaughtError('x', errorInfo('\n    in A'));
      boundaryOf(client).componentDidCatch('y' as never, errorInfo('\n    in A') as never);
      handlers.onCaughtError('z', errorInfo('\n    in A'));
      boundaryOf(client).componentDidCatch('z' as never, errorInfo('\n    in B') as never);
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(4);
    });

    it('a boundary with no root hook leaves no residue that swallows a later hook report', async () => {
      const { client, logException } = fakeClient();
      boundaryOf(client).componentDidCatch('x' as never, errorInfo('\n    in A') as never);
      const handlers = createBugseeErrorHandlers({ getClient: () => client });
      handlers.onCaughtError('x', errorInfo('\n    in A'));
      await afterCaught();
      expect(logException).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['a function', () => {}],
      ['a frozen object', frozen],
    ])('%s is never paired: a boundary on ANOTHER client that files it does not silence the hook (the core`s instance dedup owns objects)', async (_n, value) => {
      const hook = fakeClient();
      const other = fakeClient();
      const handlers = createBugseeErrorHandlers({ getClient: () => hook.client });
      handlers.onCaughtError(value, errorInfo('\n    in A'));
      boundaryOf(other.client).componentDidCatch(value as never, errorInfo('\n    in A') as never);
      await afterCaught();
      expect(other.logException).toHaveBeenCalledTimes(1); // the boundary did file (so it would have claimed a primitive)
      expect(hook.logException).toHaveBeenCalledTimes(1);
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
