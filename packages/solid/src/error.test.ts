import type { Bugsee } from '@bugsee/browser';
import { BUGSEE_SDK_VERSION } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportSolidError, solidErrorHandler } from './error';

function fakeClient() {
  const logException = vi.fn(
    (
      _error: unknown,
      _options?: { mechanism?: string; unhandled?: boolean },
    ): Promise<{ ok: true }> => Promise.resolve({ ok: true }),
  );
  return { client: { logException } as unknown as Bugsee, logException };
}

afterEach(() => {
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

describe('reportSolidError', () => {
  it('reports the error HANDLED with the `solid.error_boundary` mechanism', () => {
    const { client, logException } = fakeClient();
    const err = new Error('boom');
    reportSolidError(err, { getClient: () => client });
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(err);
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('solid.error_boundary');
    expect('unhandled' in (logException.mock.calls[0]?.[1] ?? {})).toBe(false); // wired into a fallback / catchError: a recovery path
  });

  it('`handled: false` files an unhandled error (the app wired it where nothing recovers)', () => {
    const { client, logException } = fakeClient();
    reportSolidError(new Error('x'), { getClient: () => client, handled: false });
    expect(logException.mock.calls[0]?.[1]?.unhandled).toBe(true);
  });

  it('solidErrorHandler reports handled by default and honours `handled: false`', () => {
    const { client, logException } = fakeClient();
    solidErrorHandler({ getClient: () => client })(new Error('a'));
    solidErrorHandler({ getClient: () => client, handled: false })(new Error('b'));
    expect('unhandled' in (logException.mock.calls[0]?.[1] ?? {})).toBe(false);
    expect(logException.mock.calls[1]?.[1]?.unhandled).toBe(true);
  });

  it('applies a mechanism override', () => {
    const { client, logException } = fakeClient();
    reportSolidError(new Error('x'), { getClient: () => client, mechanism: 'programmatic' });
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('programmatic');
  });

  it('is a no-op when no client is resolvable', () => {
    expect(() => reportSolidError(new Error('x'), { getClient: () => undefined })).not.toThrow();
  });

  it('falls back to the carrier client when no getClient is injected', () => {
    const { client, logException } = fakeClient();
    (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__ = { [BUGSEE_SDK_VERSION]: { client } };
    reportSolidError(new Error('via-carrier'));
    expect(logException).toHaveBeenCalledTimes(1);
  });
});

describe('solidErrorHandler', () => {
  it('returns a handler (for Solid onError / an ErrorBoundary fallback) that reports the error', () => {
    const { client, logException } = fakeClient();
    const handler = solidErrorHandler({ getClient: () => client });
    const err = new Error('render boom');
    handler(err); // e.g. onError(handler) or <ErrorBoundary fallback={(e) => (handler(e), <Fallback/>)}>
    expect(logException.mock.calls[0]?.[0]).toBe(err);
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('solid.error_boundary');
  });

  it('threads the mechanism option through to the report', () => {
    const { client, logException } = fakeClient();
    solidErrorHandler({ getClient: () => client, mechanism: 'programmatic' })(new Error('x'));
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('programmatic');
  });
});
