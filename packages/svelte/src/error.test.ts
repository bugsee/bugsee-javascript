import type { Bugsee } from '@bugsee/browser';
import { BUGSEE_SDK_VERSION } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleErrorWithBugsee, reportSvelteError } from './error';

function fakeClient() {
  const logException = vi.fn(
    (
      _error: unknown,
      _options?: { mechanism?: string; labels?: string[]; unhandled?: boolean },
    ): Promise<{ ok: true }> => Promise.resolve({ ok: true }),
  );
  return { client: { logException } as unknown as Bugsee, logException };
}

afterEach(() => {
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

describe('reportSvelteError', () => {
  it('reports the error (unhandled, `svelte.handle_error`) with the route id as a label', () => {
    const { client, logException } = fakeClient();
    reportSvelteError(new Error('boom'), { routeId: '/users/[id]', getClient: () => client });
    const opts = logException.mock.calls[0]?.[1];
    expect(opts?.mechanism).toBe('svelte.handle_error');
    expect(opts?.unhandled).toBe(true);
    expect(opts?.labels).toEqual(['svelte.route:/users/[id]']);
  });

  describe('handleErrorWithBugsee classification (#697): handled iff the app handleError recovered', () => {
    it('reports the error and the <500 decision read BEFORE the app handler mutated its input', () => {
      const { client, logException } = fakeClient();
      const original = new Error('original');
      handleErrorWithBugsee(
        (inp) => {
          inp.error = new Error('replaced');
          inp.status = 404;
          return undefined;
        },
        { getClient: () => client },
      )({ error: original, status: 500 });
      expect(logException).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[0]).toBe(original);

      const skipped = fakeClient();
      handleErrorWithBugsee(
        (inp) => {
          inp.status = 500;
          return undefined;
        },
        { getClient: () => skipped.client },
      )({ error: new Error('nf'), status: 404 });
      expect(skipped.logException).not.toHaveBeenCalled();
    });

    it('an unreadable input (throwing getter) is not reported and the app handler still runs', () => {
      const { client, logException } = fakeClient();
      const hostile = {
        get error(): never {
          throw new Error('getter');
        },
      } as unknown as Parameters<ReturnType<typeof handleErrorWithBugsee>>[0];
      const app = vi.fn(() => ({ message: 'rendered' }));
      const onError = vi.fn();
      expect(handleErrorWithBugsee(app, { getClient: () => client, onError })(hostile)).toEqual({
        message: 'rendered',
      });
      expect(logException).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
    });

    it('Kit 3: reads `input.error` ONCE, so the status is classified from the very value that is reported', () => {
      const { client, logException } = fakeClient();
      let reads = 0;
      const first = { status: 500, message: 'first' };
      const input = {
        kind: 'app',
        get error() {
          reads++;
          return reads === 1 ? first : { status: 404, message: 'later' };
        },
      } as unknown as Parameters<ReturnType<typeof handleErrorWithBugsee>>[0];
      handleErrorWithBugsee(() => undefined, { getClient: () => client })(input);
      expect(reads).toBe(1);
      expect(logException).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[0]).toBe(first);
    });

    it('no app handler: UNHANDLED', () => {
      const { client, logException } = fakeClient();
      handleErrorWithBugsee(undefined, { getClient: () => client })({ error: new Error('x') });
      expect(logException.mock.calls[0]?.[1]).toMatchObject({
        mechanism: 'svelte.handle_error',
        unhandled: true,
      });
    });

    it('an app handler that returns: HANDLED, filed AFTER the handler ran', () => {
      const { client, logException } = fakeClient();
      const order: string[] = [];
      logException.mockImplementation(() => {
        order.push('report');
        return Promise.resolve({ ok: true });
      });
      handleErrorWithBugsee(
        () => {
          order.push('handler');
          return { message: 'oops' };
        },
        { getClient: () => client },
      )({ error: new Error('x') });
      expect(order).toEqual(['handler', 'report']);
      expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('svelte.handle_error');
      expect('unhandled' in (logException.mock.calls[0]?.[1] ?? {})).toBe(false);
    });

    it('an app handler that throws: UNHANDLED and the same error is rethrown (#697)', () => {
      const { client, logException } = fakeClient();
      const boom = new Error('handler failed');
      expect(() =>
        handleErrorWithBugsee(
          () => {
            throw boom;
          },
          { getClient: () => client },
        )({ error: new Error('x') }),
      ).toThrow(boom);
      expect(logException).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[1]?.unhandled).toBe(true);
    });

    it('an async handler: nothing filed until it resolves, then HANDLED; the promise is forwarded', async () => {
      const { client, logException } = fakeClient();
      const out = handleErrorWithBugsee(() => Promise.resolve({ message: 'a' }), {
        getClient: () => client,
      })({ error: new Error('x') }) as Promise<unknown>;
      expect(logException).not.toHaveBeenCalled();
      await expect(out).resolves.toEqual({ message: 'a' });
      expect(logException).toHaveBeenCalledTimes(1);
      expect('unhandled' in (logException.mock.calls[0]?.[1] ?? {})).toBe(false);
    });

    it('an async handler that rejects: UNHANDLED, rejection forwarded, call-site stack taken at the hook', async () => {
      const { client, logException } = fakeClient();
      const boom = new Error('async failed');
      function frameworkHook(): Promise<unknown> {
        return handleErrorWithBugsee(() => Promise.reject(boom), { getClient: () => client })({
          error: new Error('x'),
        }) as Promise<unknown>;
      }
      await expect(frameworkHook()).rejects.toBe(boom);
      expect(logException.mock.calls[0]?.[1]?.unhandled).toBe(true);
      expect(
        String((logException.mock.calls[0]?.[1] as { callSiteStack?: string })?.callSiteStack),
      ).toContain('frameworkHook');
    });
  });

  it('omits labels entirely (no `labels` key) when there is no route id', () => {
    const { client, logException } = fakeClient();
    reportSvelteError(new Error('x'), { getClient: () => client });
    const opts = logException.mock.calls[0]?.[1] ?? {};
    expect('labels' in opts).toBe(false); // not even `labels: undefined` — the key is absent
  });

  it('applies a mechanism override', () => {
    const { client, logException } = fakeClient();
    reportSvelteError(new Error('x'), { getClient: () => client, mechanism: 'programmatic' });
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('programmatic');
  });

  it('is a no-op when no client is resolvable', () => {
    expect(() => reportSvelteError(new Error('x'), { getClient: () => undefined })).not.toThrow();
  });

  it('falls back to the carrier client when no getClient is injected', () => {
    const { client, logException } = fakeClient();
    (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__ = { [BUGSEE_SDK_VERSION]: { client } };
    reportSvelteError(new Error('via-carrier'));
    expect(logException).toHaveBeenCalledTimes(1);
  });
});

describe('handleErrorWithBugsee', () => {
  it('returns a handleError hook that reports the error, labeled with the navigation route id', () => {
    const { client, logException } = fakeClient();
    const handleError = handleErrorWithBugsee(undefined, { getClient: () => client });
    handleError({ error: new Error('render boom'), event: { route: { id: '/blog/[slug]' } } });
    expect(logException.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(logException.mock.calls[0]?.[1]?.labels).toEqual(['svelte.route:/blog/[slug]']);
  });

  it('DELEGATES to (and returns the value of) the app handleError, which still runs', () => {
    const { client } = fakeClient();
    const appHandler = vi.fn(() => ({ message: 'Custom error page' }));
    const handleError = handleErrorWithBugsee(appHandler, { getClient: () => client });
    const input = { error: new Error('x'), event: { route: { id: '/' } } };
    const result = handleError(input);
    expect(appHandler).toHaveBeenCalledWith(input); // the app's handler runs
    expect(result).toEqual({ message: 'Custom error page' }); // …and its return is forwarded to SvelteKit
  });

  it('skips expected <500 errors (Kit 3 kind bodies, Kit 2 status) but still delegates; reports 5xx/unknown', () => {
    const { client, logException } = fakeClient();
    const appHandler = vi.fn();
    const h = handleErrorWithBugsee(appHandler, { getClient: () => client });
    h({ kind: 'framework', error: { status: 404 } });
    h({ kind: 'app', error: { status: 403 } });
    h({ error: new Error('k2 404'), status: 404 });
    expect(logException).not.toHaveBeenCalled();
    expect(appHandler).toHaveBeenCalledTimes(3);
    h({ kind: 'app', error: { status: 503 } });
    h({ error: new Error('k2 500'), status: 500 });
    h({ kind: 'unknown', error: Object.assign(new Error('x'), { status: 404 }) }); // thrown value: not trusted
    h({ kind: 'app', error: null });
    h({ error: new Error('no status at all') });
    expect(logException).toHaveBeenCalledTimes(5);
  });

  it('Kit 3: does not read the deprecated top-level `status` getter', () => {
    const { client } = fakeClient();
    const getter = vi.fn(() => 404);
    const input = { kind: 'unknown', error: new Error('x') } as Record<string, unknown>;
    Object.defineProperty(input, 'status', { get: getter });
    handleErrorWithBugsee(undefined, { getClient: () => client })(
      input as unknown as Parameters<ReturnType<typeof handleErrorWithBugsee>>[0],
    );
    expect(getter).not.toHaveBeenCalled();
  });

  // The four cases below all describe a DEGRADED route shape: no label is expected, but THE ERROR MUST
  // STILL BE REPORTED. `expect(calls[0]?.[1]?.labels).toBeUndefined()` alone cannot say that — it passes
  // just as happily when `logException` was never called at all, which is exactly what happens if a
  // property read on the framework-supplied `event` throws into the surrounding `neverThrow`. Every one of
  // these therefore asserts the REPORT first and the absent label second.
  const expectReportedWithoutLabel = (
    logException: ReturnType<typeof fakeClient>['logException'],
    error: unknown,
  ) => {
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(error);
    const opts = logException.mock.calls[0]?.[1] ?? {};
    expect('labels' in opts).toBe(false);
  };

  it('tolerates a missing event entirely (server-thrown or pre-route error) — reports, no route label', () => {
    const { client, logException } = fakeClient();
    const handleError = handleErrorWithBugsee(undefined, { getClient: () => client });
    const error = new Error('x');
    handleError({ error });
    expectReportedWithoutLabel(logException, error);
  });

  it('tolerates an event with NO route object — reports, no route label', () => {
    // `HandleErrorInput` declares `route` optional, so this is a supported input, and it is the only shape
    // that exercises the second `?.` in `input.event?.route?.id`.
    const { client, logException } = fakeClient();
    const handleError = handleErrorWithBugsee(undefined, { getClient: () => client });
    const error = new Error('x');
    handleError({ error, event: {} });
    expectReportedWithoutLabel(logException, error);
  });

  it('tolerates a NULL route id (SvelteKit passes null for a route without an id) — no bogus label', () => {
    const { client, logException } = fakeClient();
    const handleError = handleErrorWithBugsee(undefined, { getClient: () => client });
    const error = new Error('x');
    handleError({ error, event: { route: { id: null } } });
    expectReportedWithoutLabel(logException, error); // not 'svelte.route:null'
  });

  it('treats an EMPTY route id as absent — no `svelte.route:` label with nothing after the colon', () => {
    // An empty id is not a route; labelling with a bare `svelte.route:` creates a meaningless
    // high-traffic label that groups unrelated issues together in the dashboard.
    const { client, logException } = fakeClient();
    const handleError = handleErrorWithBugsee(undefined, { getClient: () => client });
    const error = new Error('x');
    handleError({ error, event: { route: { id: '' } } });
    expectReportedWithoutLabel(logException, error);
  });
});
