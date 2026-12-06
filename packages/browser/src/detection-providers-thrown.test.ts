import { type Client, type ReportingRequest, thrownValueOf } from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import {
  createUnhandledRejectionProvider,
  createWindowErrorProvider,
  type WindowEvents,
} from './detection-providers';

// Each report carries the thrown value it was built from, so the client can tell that `logException` already
// reported this very object (a wrapper that captured and rethrew it) and file ONE report, not two.

function fakeWindow() {
  const listeners = new Map<string, (event: Event) => void>();
  const win: WindowEvents = {
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type) => listeners.delete(type),
  };
  return { win, emit: (type: string, event: unknown) => listeners.get(type)?.(event as Event) };
}

function start(provider: ReturnType<typeof createWindowErrorProvider>): ReportingRequest[] {
  const requests: ReportingRequest[] = [];
  provider.start({} as Client, (request) => requests.push(request));
  return requests;
}

describe('browser detection providers carry the thrown value', () => {
  it('window error: the event.error object', () => {
    const w = fakeWindow();
    const requests = start(createWindowErrorProvider(w.win));
    const error = new Error('boom');
    w.emit('error', { error, message: 'Uncaught Error: boom', filename: 'https://a.test/sw.js' });
    expect(thrownValueOf(requests[0] as ReportingRequest)).toBe(error);
  });

  it('window error: nothing when the event carries no thrown value (cross-origin "Script error.")', () => {
    const w = fakeWindow();
    const requests = start(createWindowErrorProvider(w.win));
    w.emit('error', { error: null, message: 'Script error.', filename: '' });
    expect(requests).toHaveLength(1);
    expect(thrownValueOf(requests[0] as ReportingRequest)).toBeUndefined();
  });

  // A rejected Event is DESCRIBED by a synthesized object; the identity that matters is the object rejected.
  it.each([
    ['an Error', () => new Error('rejected')],
    ['an Event', () => new Event('abort')],
  ])('unhandledrejection with %s: the reason exactly as the event carried it', (_label, make) => {
    const w = fakeWindow();
    const requests = start(createUnhandledRejectionProvider(w.win));
    const reason = make();
    w.emit('unhandledrejection', { reason });
    expect(thrownValueOf(requests[0] as ReportingRequest)).toBe(reason);
  });
});
