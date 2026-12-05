import { type Client, type ReportingRequest, thrownValueOf } from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import { createEdgeUnhandledRejectionProvider, type EdgeGlobalEvents } from './detection';

// The report carries the thrown value it was built from, so the client can tell that `logException` already
// reported this very object (a wrapper that captured and rethrew it) and file ONE report, not two.

describe('createEdgeUnhandledRejectionProvider carries the thrown value', () => {
  // A rejected Event is DESCRIBED by a synthesized object; the identity that matters is the object rejected.
  it.each([
    ['an Error', () => new Error('rejected')],
    ['an Event', () => new Event('abort')],
  ])('%s: the reason exactly as the event carried it', (_label, make) => {
    let listener: ((event: unknown) => void) | undefined;
    const target: EdgeGlobalEvents = {
      addEventListener: (_type, l) => {
        listener = l;
      },
      removeEventListener: () => {},
    };
    const requests: ReportingRequest[] = [];
    createEdgeUnhandledRejectionProvider(target).start({} as Client, (r) => requests.push(r));
    const reason = make();
    listener?.({ reason, promise: Promise.resolve() });
    expect(thrownValueOf(requests[0] as ReportingRequest)).toBe(reason);
  });
});
