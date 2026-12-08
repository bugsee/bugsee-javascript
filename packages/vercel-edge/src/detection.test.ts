import type { Client, CrashJson, ReportingRequest } from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import { createEdgeUnhandledRejectionProvider, type EdgeGlobalEvents } from './detection';

// A fake global event target: records listeners by type + dispatches synthetic events.
// An Error built in ANOTHER realm (an iframe, a vm context) is not `instanceof Error` here. `process.getBuiltinModule` keeps this test
// file free of a `node:vm` import (and of Node typings).
const foreignError = (message: string, stack: string): Error => {
  const vm = (
    globalThis as unknown as {
      process: { getBuiltinModule(id: string): { runInNewContext(source: string): unknown } };
    }
  ).process.getBuiltinModule('node:vm');
  const error = vm.runInNewContext(`new TypeError(${JSON.stringify(message)})`) as Error;
  error.stack = stack;
  return error;
};

const hostileError = (): Error => {
  const error = new Error('x');
  for (const key of ['name', 'message']) {
    Object.defineProperty(error, key, {
      get() {
        throw new Error('hostile');
      },
    });
  }
  return error;
};

function fakeTarget() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const target: EdgeGlobalEvents = {
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
  };
  return {
    target,
    emit: (type: string, event: unknown) => {
      for (const l of listeners.get(type) ?? []) l(event);
    },
    count: (type: string) => listeners.get(type)?.size ?? 0,
  };
}

const start = (provider: ReturnType<typeof createEdgeUnhandledRejectionProvider>) => {
  const requests: ReportingRequest[] = [];
  provider.start({} as Client, (r) => requests.push(r));
  return requests;
};

describe('createEdgeUnhandledRejectionProvider', () => {
  it('has the stable provider name + default target (globalThis)', () => {
    expect(createEdgeUnhandledRejectionProvider().name).toBe('edge-unhandled-rejection');
  });

  it('reports a rejection whose stack is not a string, and does not throw', () => {
    const t = fakeTarget();
    const requests = start(createEdgeUnhandledRejectionProvider(t.target));
    const err = new Error('rejected');
    (err as { stack?: unknown }).stack = 42;
    expect(() => t.emit('unhandledrejection', { reason: err })).not.toThrow();
    expect(requests[0]?.report.summary).toBe('rejected');
    expect(requests[0]?.report.description).toContain(
      'Rejected with an error that carries no stack',
    );
  });

  it('an Error with an empty message AND name is summarised by its class, never as empty', () => {
    const t = fakeTarget();
    const requests = start(createEdgeUnhandledRejectionProvider(t.target));
    const err = new RangeError('');
    err.name = '';
    t.emit('unhandledrejection', { reason: err });
    expect(requests[0]?.report.summary).toBe('RangeError');
  });

  it('treats a rejection Error from another realm as an Error (its stack ships)', () => {
    const t = fakeTarget();
    const requests = start(createEdgeUnhandledRejectionProvider(t.target));
    t.emit('unhandledrejection', {
      reason: foreignError('from a vm', 'TypeError: from a vm\n    at job (worker.js:4:2)'),
    });
    expect(requests[0]?.report.summary).toBe('from a vm');
    expect(requests[0]?.report.description).toContain('job');
    expect((requests[0]?.report.crash as CrashJson).exception.name).toBe('TypeError');
  });

  it('describes an Event rejection and unwraps an ErrorEvent to its error', () => {
    const t = fakeTarget();
    const requests = start(createEdgeUnhandledRejectionProvider(t.target));
    t.emit('unhandledrejection', { reason: { [Symbol.toStringTag]: 'Event', type: 'abort' } });
    const inner = new TypeError('socket');
    inner.stack = 'TypeError: socket\n    at open (worker.js:2:2)';
    t.emit('unhandledrejection', {
      reason: { [Symbol.toStringTag]: 'ErrorEvent', error: inner, message: 'socket' },
    });
    expect(requests.map((r) => r.report.summary)).toEqual(['Event: abort', 'socket']);
  });

  it('never throws out of the global listener, even when reading the reason throws', () => {
    const t = fakeTarget();
    const requests = start(createEdgeUnhandledRejectionProvider(t.target));
    const hostile = {
      get reason(): never {
        throw new Error('hostile');
      },
    };
    expect(() => t.emit('unhandledrejection', hostile)).not.toThrow();
    expect(requests).toHaveLength(0);
  });

  it('still reports a rejection Error whose name and message getters throw', () => {
    const t = fakeTarget();
    const requests = start(createEdgeUnhandledRejectionProvider(t.target));
    t.emit('unhandledrejection', { reason: hostileError() });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.report.summary).toBe('Error'); // its class: a summary is never empty;
  });

  it('lists the members of an unhandled AggregateError as `Suppressed:` lines (Promise.any)', () => {
    const member = new Error('member one');
    member.stack = 'Error: member one\n    at job (/app/job.js:2:2)';
    const agg = new AggregateError([member, 'plain'], 'All promises were rejected');
    agg.stack = 'AggregateError: All promises were rejected\n    at any (/app/any.js:1:1)';
    const t = fakeTarget();
    const requests = start(createEdgeUnhandledRejectionProvider(t.target));
    t.emit('unhandledrejection', { reason: agg });
    const description = requests[0]?.report.description ?? '';
    expect(description).toContain('at any (/app/any.js:1:1)');
    expect(description).toContain('Suppressed: Error: member one\n    at job (/app/job.js:2:2)');
    expect(description).toContain('Suppressed: plain');
  });

  it('registers on the global unhandledrejection event + removes on stop', () => {
    const t = fakeTarget();
    const provider = createEdgeUnhandledRejectionProvider(t.target);
    provider.start({} as Client, () => {});
    expect(t.count('unhandledrejection')).toBe(1);
    provider.stop();
    expect(t.count('unhandledrejection')).toBe(0);
  });

  it('reports an error (mechanism unhandledrejection) with summary + V8-parsed stack from the reason', () => {
    const t = fakeTarget();
    const requests = start(createEdgeUnhandledRejectionProvider(t.target));
    const err = new Error('rejected');
    err.stack = 'Error: rejected\n    at handler (worker.js:5:9)'; // V8 dialect
    t.emit('unhandledrejection', { reason: err });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.source).toEqual({ type: 'error', mechanism: 'unhandledrejection' });
    expect(requests[0]?.report.type).toBe('error');
    expect(requests[0]?.report.summary).toBe('rejected');
    expect(requests[0]?.report.description).toContain('worker.js:5:9');
    // SC3: structured crash.json attached (handled:false), V8-parsed frame.
    expect((requests[0]?.report.crash as CrashJson | undefined)?.handled).toBe(false);
    expect((requests[0]?.report.crash as CrashJson | undefined)?.exception.frames[0]?.trace).toBe(
      'at handler (worker.js:5:9)',
    );
  });

  it('uses the error NAME when the message is empty', () => {
    const t = fakeTarget();
    const requests = start(createEdgeUnhandledRejectionProvider(t.target));
    const err = new TypeError(''); // empty message → fall back to the name
    t.emit('unhandledrejection', { reason: err });
    expect(requests[0]?.report.summary).toBe('TypeError');
  });

  it('says an Error with no stack carries none (no structural label: it is an Error)', () => {
    const t = fakeTarget();
    const requests = start(createEdgeUnhandledRejectionProvider(t.target));
    const err = new Error('nostack');
    delete (err as { stack?: string }).stack;
    t.emit('unhandledrejection', { reason: err });
    expect(requests[0]?.report.summary).toBe('nostack');
    expect(requests[0]?.report.description).toContain(
      'Rejected with an error that carries no stack',
    );
    expect(requests[0]?.report.labels).toEqual([]);
  });

  it('describes a non-Error object rejection by its class and contents', () => {
    const t = fakeTarget();
    const requests = start(createEdgeUnhandledRejectionProvider(t.target));
    t.emit('unhandledrejection', { reason: { code: 42 } });
    expect(requests[0]?.report.summary).toBe('Object: {"code":42}');
  });

  it('reports a non-Error rejection via String(value), with the line and a structural label', () => {
    const t = fakeTarget();
    const requests = start(createEdgeUnhandledRejectionProvider(t.target));
    t.emit('unhandledrejection', { reason: 'boom-string' });
    expect(requests[0]?.report.summary).toBe('boom-string');
    expect(requests[0]?.report.description).toContain('Rejected with a value of type string');
    expect(requests[0]?.report.labels).toEqual(['rejection.reason:string']);
    // A non-Error still gets a usable crash document (a synthetic exception), rather than none.
    expect(requests[0]?.report.crash).toMatchObject({
      handled: false,
      exception: { name: 'String' },
    });
  });

  it('tolerates a null / undefined event (no `.reason` access throw) — reports String(undefined)', () => {
    const t = fakeTarget();
    const requests = start(createEdgeUnhandledRejectionProvider(t.target));
    expect(() => t.emit('unhandledrejection', undefined)).not.toThrow();
    expect(() => t.emit('unhandledrejection', null)).not.toThrow();
    expect(requests[0]?.report.summary).toBe('undefined'); // reason = undefined → String(undefined)
  });

  it('self-skips where the target has no addEventListener (non-edge runtime) — no throw', () => {
    const provider = createEdgeUnhandledRejectionProvider({}); // no add/removeEventListener
    expect(() => provider.start({} as Client, () => {})).not.toThrow();
    expect(() => provider.stop()).not.toThrow();
  });
});

describe('createEdgeUnhandledRejectionProvider — debug-ids', () => {
  it('stamps the V8 frames of the reason with the debug-id its bundle registered', () => {
    const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
    const prev = g._bugseeDebugIds;
    g._bugseeDebugIds = { 'Error\n    at reg (worker.js:1:1)': 'dbg-edge' };
    try {
      const t = fakeTarget();
      const requests = start(createEdgeUnhandledRejectionProvider(t.target));
      const err = new Error('rejected');
      err.stack = 'Error: rejected\n    at handler (worker.js:5:9)';
      t.emit('unhandledrejection', { reason: err });
      const crash = requests[0]?.report.crash as CrashJson;
      expect(crash.exception.frames[0]?.debug_id).toBe('dbg-edge');
    } finally {
      if (prev === undefined) delete g._bugseeDebugIds;
      else g._bugseeDebugIds = prev;
    }
  });
});
