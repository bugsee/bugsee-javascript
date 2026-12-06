import { type Client, type ReportingRequest, thrownValueOf } from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import {
  createUncaughtExceptionProvider,
  createUnhandledRejectionProvider,
  type ProcessEvents,
} from './detection-providers';

// Each report carries the thrown value it was built from, so the client can tell that `logException` already
// reported this very object (a wrapper that captured and rethrew it) and file ONE report, not two.

function fakeProcess() {
  const listeners = new Map<string, (value: unknown, extra?: unknown) => void>();
  const proc: ProcessEvents = {
    on(event, listener) {
      listeners.set(event, listener as (value: unknown, extra?: unknown) => void);
      return proc;
    },
    off(event) {
      listeners.delete(event);
      return proc;
    },
  };
  return { proc, emit: (event: string, value: unknown) => listeners.get(event)?.(value) };
}

function start(provider: ReturnType<typeof createUncaughtExceptionProvider>): ReportingRequest[] {
  const requests: ReportingRequest[] = [];
  provider.start({} as Client, (request) => requests.push(request));
  return requests;
}

describe('node detection providers carry the thrown value', () => {
  it('uncaughtException: the thrown object', () => {
    const p = fakeProcess();
    const requests = start(createUncaughtExceptionProvider(p.proc));
    const error = new Error('boom');
    p.emit('uncaughtException', error);
    expect(thrownValueOf(requests[0] as ReportingRequest)).toBe(error);
  });

  it('unhandledRejection: the reason exactly as the event carried it', () => {
    const p = fakeProcess();
    const requests = start(createUnhandledRejectionProvider(p.proc));
    const reason = { code: 'E_REJECTED' };
    p.emit('unhandledRejection', reason);
    expect(thrownValueOf(requests[0] as ReportingRequest)).toBe(reason);
  });

  // A thrown Event is DESCRIBED by a synthesized object; the identity that matters is the object thrown.
  it.each([
    ['uncaughtException', createUncaughtExceptionProvider],
    ['unhandledRejection', createUnhandledRejectionProvider],
  ] as const)('%s: the raw thrown Event, not its synthesized description', (event, create) => {
    const p = fakeProcess();
    const requests = start(create(p.proc));
    const thrown = new Event('abort');
    p.emit(event, thrown);
    expect(thrownValueOf(requests[0] as ReportingRequest)).toBe(thrown);
  });
});
