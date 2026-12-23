import type { Bugsee } from '@bugsee/browser';
import { buildCrashJson, parseV8Stack } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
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

  it('onCaughtError reports too (a boundary that does not itself report)', () => {
    const { client, logException } = fakeClient();
    const handlers = createBugseeErrorHandlers({ getClient: () => client });
    handlers.onCaughtError(new Error('caught'), errorInfo(null));
    expect(logException).toHaveBeenCalledTimes(1);
  });

  describe('classification: unhandled unless the app passed its own callback', () => {
    it('no app callback: onUncaughtError is UNHANDLED; onCaughtError (a boundary caught it) is HANDLED; both react.root_error', () => {
      const { client, logException } = fakeClient();
      const handlers = createBugseeErrorHandlers({ getClient: () => client });
      handlers.onUncaughtError(new Error('a'), errorInfo(null));
      handlers.onCaughtError(new Error('b'), errorInfo(null));
      expect(logException.mock.calls[0]?.[1]).toMatchObject({
        mechanism: 'react.root_error',
        unhandled: true,
      });
      expect(logException.mock.calls[1]?.[1]?.mechanism).toBe('react.root_error');
      expect('unhandled' in (logException.mock.calls[1]?.[1] ?? {})).toBe(false);
    });

    it('an app onUncaughtError makes THAT hook handled, runs after the report, and gets React`s arguments', () => {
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
      expect(order).toEqual(['report', 'app', 'report']);
      expect(onUncaughtError).toHaveBeenCalledWith(err, info);
      expect('unhandled' in (logException.mock.calls[0]?.[1] ?? {})).toBe(false);
      expect('unhandled' in (logException.mock.calls[1]?.[1] ?? {})).toBe(false); // caught by a boundary: handled
    });

    it('an app onCaughtError is chained after the report', () => {
      const { client, logException } = fakeClient();
      const onCaughtError = vi.fn();
      const handlers = createBugseeErrorHandlers({ getClient: () => client, onCaughtError });
      handlers.onCaughtError(new Error('b'), errorInfo(null));
      expect(onCaughtError).toHaveBeenCalledTimes(1);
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
