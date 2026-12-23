import { clearCarrierClient, setCarrierClient } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { captureEdgeCallSite, captureEdgeError } from './capture-error';
import type { Bugsee } from './launch';

const clientWith = (logException: (e: unknown, o?: unknown) => Promise<unknown>) =>
  ({ logException }) as unknown as Bugsee;

describe('captureEdgeError', () => {
  it('a thrown string carries the application call site (not the SDK frames) so it can group', () => {
    const logException = vi.fn((_e: unknown, _o?: unknown) => Promise.resolve({ ok: true }));
    function honoErrorHook(): void {
      captureEdgeError('thrown string', { client: clientWith(logException) });
    }
    honoErrorHook();
    const options = logException.mock.calls[0]?.[1] as { callSiteStack?: string };
    expect(options.callSiteStack).toContain('honoErrorHook');
    expect(options.callSiteStack).not.toMatch(/at (?:\S+\.)?captureEdgeError /);
  });

  it('reports the error through the given client as an uncaught-mechanism exception', () => {
    const logException = vi.fn(() => Promise.resolve({ ok: true }));
    const error = new Error('boom');
    captureEdgeError(error, { client: clientWith(logException) });
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException).toHaveBeenCalledWith(error, {
      mechanism: 'uncaught',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
    expect((logException.mock.calls as unknown[][])[0]?.[1]).not.toHaveProperty('uncaught'); // never a crash (#678)
  });

  it('files a HANDLED report (no unhandled flag) when the app recovered, still never a crash (#684)', () => {
    const logException = vi.fn(() => Promise.resolve({ ok: true }));
    const error = new Error('boom');
    captureEdgeError(error, { client: clientWith(logException), recovered: true });
    expect(logException).toHaveBeenCalledWith(error, {
      mechanism: 'uncaught',
      detected: true,
      callSiteStack: expect.any(String),
    });
    captureEdgeError(error, { client: clientWith(logException), recovered: false });
    expect((logException.mock.calls as unknown[][])[1]?.[1]).toMatchObject({ unhandled: true });
  });

  it('uses a caller-captured call-site stack verbatim instead of capturing its own (#684)', () => {
    const logException = vi.fn(() => Promise.resolve({ ok: true }));
    captureEdgeError('x', {
      client: clientWith(logException),
      callSiteStack: 'at hook (app.ts:1:1)',
    });
    expect((logException.mock.calls as unknown[][])[0]?.[1]).toMatchObject({
      callSiteStack: 'at hook (app.ts:1:1)',
    });
  });

  it('captureEdgeCallSite returns the stack above the boundary (the hook caller), without the hook itself', () => {
    const hook = () => captureEdgeCallSite(hook);
    const callerOfHook = () => hook();
    const stack = callerOfHook();
    expect(stack).toContain('callerOfHook');
    expect(stack).not.toMatch(/at (?:\S+\.)?hook /);
  });

  it('falls back to the isolate singleton client (carrier) when none is given', () => {
    const logException = vi.fn(() => Promise.resolve({ ok: true }));
    const carrier = {};
    setCarrierClient(clientWith(logException), carrier);
    const error = new Error('x');
    captureEdgeError(error, { carrier });
    expect(logException).toHaveBeenCalledWith(error, {
      mechanism: 'uncaught',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
  });

  it('is a no-op (and does not throw) when no client is launched', () => {
    const onError = vi.fn();
    expect(() => captureEdgeError(new Error('x'), { carrier: {}, onError })).not.toThrow();
    expect(onError).not.toHaveBeenCalled();
  });

  it('contains a synchronous SDK failure and routes it to onError', () => {
    const sdkFailure = new Error('sdk');
    const onError = vi.fn();
    const client = clientWith(() => {
      throw sdkFailure;
    });
    expect(() => captureEdgeError(new Error('app'), { client, onError })).not.toThrow();
    expect(onError).toHaveBeenCalledWith(sdkFailure);
  });

  it('contains an asynchronous SDK failure (no unhandled rejection) and routes it to onError', async () => {
    const sdkFailure = new Error('async sdk');
    const onError = vi.fn();
    const client = clientWith(() => Promise.reject(sdkFailure));
    captureEdgeError(new Error('app'), { client, onError });
    await Promise.resolve();
    await Promise.resolve();
    expect(onError).toHaveBeenCalledWith(sdkFailure);
  });

  it('with no options resolves the client from the globalThis carrier', () => {
    const logException = vi.fn(() => Promise.resolve({ ok: true }));
    const client = clientWith(logException);
    setCarrierClient(client);
    try {
      captureEdgeError(new Error('x'));
      expect(logException).toHaveBeenCalledTimes(1);
    } finally {
      clearCarrierClient(client);
    }
  });

  it('an explicit client wins over the carrier', () => {
    const fromCarrier = vi.fn(() => Promise.resolve({ ok: true }));
    const explicit = vi.fn(() => Promise.resolve({ ok: true }));
    const carrier = {};
    setCarrierClient(clientWith(fromCarrier), carrier);
    captureEdgeError(new Error('x'), { client: clientWith(explicit), carrier });
    expect(explicit).toHaveBeenCalledTimes(1);
    expect(fromCarrier).not.toHaveBeenCalled();
  });
});
