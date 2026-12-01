import { clearCarrierClient, setCarrierClient } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { captureEdgeError } from './capture-error';
import type { Bugsee } from './launch';

const clientWith = (logException: (e: unknown, o?: unknown) => Promise<unknown>) =>
  ({ logException }) as unknown as Bugsee;

describe('captureEdgeError', () => {
  it('reports the error through the given client as an uncaught-mechanism exception', () => {
    const logException = vi.fn(() => Promise.resolve({ ok: true }));
    const error = new Error('boom');
    captureEdgeError(error, { client: clientWith(logException) });
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException).toHaveBeenCalledWith(error, { mechanism: 'uncaught' });
  });

  it('falls back to the isolate singleton client (carrier) when none is given', () => {
    const logException = vi.fn(() => Promise.resolve({ ok: true }));
    const carrier = {};
    setCarrierClient(clientWith(logException), carrier);
    const error = new Error('x');
    captureEdgeError(error, { carrier });
    expect(logException).toHaveBeenCalledWith(error, { mechanism: 'uncaught' });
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
