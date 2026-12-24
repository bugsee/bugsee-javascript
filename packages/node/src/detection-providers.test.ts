import {
  type Client,
  type CrashJson,
  createDetectedReportLimiter,
  DETECTED_REPORT_LIMIT_DEFAULTS,
  type DetectionProvider,
  floodControlExemption,
  type ReportingRequest,
  type StackFrame,
  upgradeTargetOf,
} from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import {
  createFatalLatch,
  createUncaughtExceptionProvider,
  createUnhandledRejectionProvider,
  type ProcessEvents,
  UPGRADE_ON_EXIT_WINDOW_MS,
} from './detection-providers';

// A fake process event emitter: records listeners by event and can fire them.
function fakeProcess() {
  const listeners = new Map<string, Set<(value: unknown, extra?: unknown) => void>>();
  const proc: ProcessEvents = {
    on(event, listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener as (value: unknown, extra?: unknown) => void);
      listeners.set(event, set);
      return proc;
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener as (value: unknown, extra?: unknown) => void);
      return proc;
    },
  };
  return {
    proc,
    emit: (event: string, value: unknown, extra?: unknown) => {
      for (const l of listeners.get(event) ?? []) {
        l(value, extra);
      }
    },
    count: (event: string) => listeners.get(event)?.size ?? 0,
  };
}

const dummyClient = {} as Client;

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

function started(provider: DetectionProvider) {
  const requests: ReportingRequest[] = [];
  provider.start(dummyClient, (r) => requests.push(r));
  return requests;
}

describe('createUncaughtExceptionProvider', () => {
  it('registers on the uncaughtException event', () => {
    const p = fakeProcess();
    started(createUncaughtExceptionProvider(p.proc));
    expect(p.count('uncaughtException')).toBe(1);
    expect(p.count('unhandledRejection')).toBe(0);
  });

  it('reports a crash (mechanism uncaught) with summary + scrubbed stack on an Error', () => {
    const p = fakeProcess();
    const requests = started(createUncaughtExceptionProvider(p.proc));
    const err = new Error('boom');
    err.stack = 'Error: boom\n    at doWork (file:///app/work.js:3:7)';
    p.emit('uncaughtException', err);
    expect(requests).toHaveLength(1);
    const req = requests[0] as ReportingRequest;
    expect(req.source).toEqual({ type: 'crash', mechanism: 'uncaught' });
    expect(req.report.type).toBe('crash');
    expect(req.report.summary).toBe('boom');
    expect(req.report.description).toBe('    at doWork (/app/work.js:3:7)'); // file:// stripped
    // SC3: a structured crash.json is attached (handled:false — uncaught), with the parsed frame.
    expect((req.report.crash as CrashJson | undefined)?.handled).toBe(false);
    expect((req.report.crash as CrashJson | undefined)?.exception.name).toBe('Error');
    expect((req.report.crash as CrashJson | undefined)?.exception.frames[0]?.trace).toBe(
      'at doWork (/app/work.js:3:7)',
    );
  });

  it('uses String(value) and no description/crash for a non-Error throw', () => {
    const p = fakeProcess();
    const requests = started(createUncaughtExceptionProvider(p.proc));
    p.emit('uncaughtException', 'just a string');
    expect(requests[0]?.report.summary).toBe('just a string');
    expect(requests[0]?.report.description).toBeUndefined();
    // A non-Error still gets a usable crash document (a synthetic exception), rather than none.
    expect(requests[0]?.report.crash).toMatchObject({
      handled: false,
      exception: { name: 'String' },
    });
  });

  it('falls back to the error name, and omits the description, when message/stack are absent', () => {
    const p = fakeProcess();
    const requests = started(createUncaughtExceptionProvider(p.proc));
    const err = new TypeError('');
    err.stack = undefined; // an Error with no stack must not be parsed (would throw) and yields no description
    p.emit('uncaughtException', err);
    expect(requests[0]?.report.summary).toBe('TypeError');
    expect(requests[0]?.report.description).toBeUndefined();
    // crash.json is still built for the Error: nothing to symbolicate, so a marker frame named by the error is the only locator.
    expect((requests[0]?.report.crash as CrashJson | undefined)?.exception.name).toBe('TypeError');
    expect(
      (requests[0]?.report.crash as CrashJson | undefined)?.exception.frames.map(
        (f) => f.data?.member,
      ),
    ).toEqual(['TypeError']);
  });

  // A listener that throws inside `process.on('uncaughtException')` is itself fatal, so a hostile `stack` must cost the report's detail,
  // never the process.
  it.each([
    ['uncaughtException', createUncaughtExceptionProvider],
    ['unhandledRejection', createUnhandledRejectionProvider],
  ] as const)('reports (and does not throw on) a %s whose stack is not a string', (event, create) => {
    const p = fakeProcess();
    const requests = started(create(p.proc));
    const err = new Error('boom');
    (err as { stack?: unknown }).stack = { not: 'a string' };
    expect(() => p.emit(event, err)).not.toThrow();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.report.summary).toBe('boom');
  });

  it('a throwing frame enricher costs the enrichment, not the report or the process listener', () => {
    const p = fakeProcess();
    const requests = started(
      createUncaughtExceptionProvider(p.proc, () => {
        throw new Error('enricher failed');
      }),
    );
    expect(() => p.emit('uncaughtException', new Error('boom'))).not.toThrow();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.report.summary).toBe('boom');
  });

  it.each([
    ['uncaughtException', createUncaughtExceptionProvider],
    ['unhandledRejection', createUnhandledRejectionProvider],
  ] as const)('contains a throwing report sink of its own on %s', (event, create) => {
    const p = fakeProcess();
    create(p.proc).start(dummyClient, () => {
      throw new Error('sink failed');
    });
    expect(() => p.emit(event, new Error('boom'))).not.toThrow();
  });

  it.each([
    ['uncaughtException', createUncaughtExceptionProvider],
    ['unhandledRejection', createUnhandledRejectionProvider],
  ] as const)('treats a %s Error from another realm as an Error (its stack ships)', (event, create) => {
    const p = fakeProcess();
    const requests = started(create(p.proc));
    p.emit(event, foreignError('from a vm', 'TypeError: from a vm\n    at job (/app/job.js:4:2)'));
    expect(requests[0]?.report.summary).toBe('from a vm');
    expect(requests[0]?.report.description).toContain('at job (/app/job.js:4:2)');
    const crash = requests[0]?.report.crash as CrashJson;
    expect(crash.exception.name).toBe('TypeError');
    expect(crash.exception.frames.map((f) => f.data?.member)).toEqual(['job']);
  });

  it.each([
    ['uncaughtException', createUncaughtExceptionProvider],
    ['unhandledRejection', createUnhandledRejectionProvider],
  ] as const)('describes an Event thrown through %s instead of reporting `{}`', (event, create) => {
    const p = fakeProcess();
    const requests = started(create(p.proc));
    p.emit(event, { [Symbol.toStringTag]: 'Event', type: 'abort' });
    expect(requests[0]?.report.summary).toBe('Event: abort');
    expect((requests[0]?.report.crash as CrashJson).exception.name).toBe('Event');
  });

  it('unwraps an ErrorEvent rejection to the error it carries (a WebSocket `onerror` passed to reject)', () => {
    const p = fakeProcess();
    const requests = started(createUnhandledRejectionProvider(p.proc));
    const inner = new TypeError('connect failed');
    inner.stack = 'TypeError: connect failed\n    at open (/app/ws.js:2:2)';
    p.emit('unhandledRejection', {
      [Symbol.toStringTag]: 'ErrorEvent',
      error: inner,
      message: 'connect failed',
    });
    expect(requests[0]?.report.summary).toBe('connect failed');
    expect((requests[0]?.report.crash as CrashJson).exception.frames[0]?.data?.member).toBe('open');
  });

  it.each([
    ['uncaughtException', createUncaughtExceptionProvider],
    ['unhandledRejection', createUnhandledRejectionProvider],
  ] as const)('still reports a %s Error whose name and message getters throw', (event, create) => {
    const p = fakeProcess();
    const requests = started(create(p.proc));
    p.emit(event, hostileError());
    expect(requests).toHaveLength(1);
    expect(requests[0]?.report.summary).toBe('Error'); // its class: a summary is never empty;
  });

  it('lists the members of an unhandled AggregateError as `Suppressed:` lines (Promise.any)', () => {
    const member = new Error('member one');
    member.stack = 'Error: member one\n    at job (/app/job.js:2:2)';
    const agg = new AggregateError([member, 'plain'], 'All promises were rejected');
    agg.stack = 'AggregateError: All promises were rejected\n    at any (/app/any.js:1:1)';
    const p = fakeProcess();
    const requests = started(createUnhandledRejectionProvider(p.proc));
    p.emit('unhandledRejection', agg);
    const description = requests[0]?.report.description ?? '';
    expect(description).toContain('at any (/app/any.js:1:1)');
    expect(description).toContain('Suppressed: Error: member one\n    at job (/app/job.js:2:2)');
    expect(description).toContain('Suppressed: plain');
  });

  it('deregisters on stop (no report after stop)', () => {
    const p = fakeProcess();
    const provider = createUncaughtExceptionProvider(p.proc);
    const requests = started(provider);
    provider.stop();
    expect(p.count('uncaughtException')).toBe(0);
    p.emit('uncaughtException', new Error('late'));
    expect(requests).toHaveLength(0);
  });

  it('defaults to the global process', () => {
    const before = process.listenerCount('uncaughtException');
    const provider = createUncaughtExceptionProvider();
    provider.start(dummyClient, () => {});
    expect(process.listenerCount('uncaughtException')).toBe(before + 1);
    provider.stop();
    expect(process.listenerCount('uncaughtException')).toBe(before);
  });
});

describe('createUnhandledRejectionProvider', () => {
  it('registers on the unhandledRejection event', () => {
    const p = fakeProcess();
    started(createUnhandledRejectionProvider(p.proc));
    expect(p.count('unhandledRejection')).toBe(1);
  });

  it('reports an error (mechanism unhandledrejection) with summary + stack on an Error reason', () => {
    const p = fakeProcess();
    const requests = started(createUnhandledRejectionProvider(p.proc));
    const reason = new Error('rejected');
    reason.stack = 'Error: rejected\n    at f (/a.js:1:2)';
    p.emit('unhandledRejection', reason);
    const req = requests[0] as ReportingRequest;
    expect(req.source).toEqual({ type: 'error', mechanism: 'unhandledrejection' });
    expect(req.report.type).toBe('error');
    expect(req.report.summary).toBe('rejected');
    expect(req.report.description).toBe('    at f (/a.js:1:2)');
    expect((req.report.crash as CrashJson | undefined)?.exception.frames[0]?.trace).toBe(
      'at f (/a.js:1:2)',
    ); // SC3 crash.json attached
  });

  it('an Error with an empty message AND name is summarised by its class, never as empty', () => {
    const p = fakeProcess();
    const requests = started(createUnhandledRejectionProvider(p.proc));
    const reason = new RangeError('');
    reason.name = '';
    p.emit('unhandledRejection', reason);
    expect(requests[0]?.report.summary).toBe('RangeError');
    expect((requests[0]?.report.crash as CrashJson | undefined)?.exception.name).toBe('RangeError');
  });

  it('handles a non-Error rejection reason (no crash.json)', () => {
    const p = fakeProcess();
    const requests = started(createUnhandledRejectionProvider(p.proc));
    p.emit('unhandledRejection', { code: 42 });
    expect(requests[0]?.report.summary).toBe('Object: {"code":42}');
    expect(requests[0]?.report.description).toContain('Rejected with a value of type object');
    expect(requests[0]?.report.labels).toEqual(['rejection.reason:object']);
    expect(requests[0]?.report.crash).toMatchObject({
      handled: false,
      exception: { name: 'Object', reason: '{"code":42}' },
    });
  });

  it('a rejection that has its own stack gets neither the line nor a label; an uncaught throw gets no rejection label', () => {
    const p = fakeProcess();
    const requests = started(createUnhandledRejectionProvider(p.proc));
    const err = new Error('located');
    err.stack = 'Error: located\n    at f (/app/a.js:1:2)';
    p.emit('unhandledRejection', err);
    expect(requests[0]?.report.description).toBe('    at f (/app/a.js:1:2)');
    expect(requests[0]?.report.labels).toEqual([]);
    const u = fakeProcess();
    const uncaught = started(createUncaughtExceptionProvider(u.proc));
    u.emit('uncaughtException', 'thrown string');
    expect(uncaught[0]?.report.labels).toEqual([]);
  });

  it('defaults to the global process', () => {
    const before = process.listenerCount('unhandledRejection');
    const provider = createUnhandledRejectionProvider();
    provider.start(dummyClient, () => {});
    expect(process.listenerCount('unhandledRejection')).toBe(before + 1);
    provider.stop();
    expect(process.listenerCount('unhandledRejection')).toBe(before);
  });
});

describe('rejection origins on the unhandledRejection provider', () => {
  const reporting = () => ({
    enrichFrames: vi.fn((_e: unknown, frames: StackFrame[]) => frames),
    describeTarget: vi.fn(() => undefined),
    noteRejection: vi.fn(),
    adoptPromise: vi.fn(),
  });

  it('hands the rejected promise (the second event argument) to the recorder with the reason', () => {
    const p = fakeProcess();
    const origins = reporting();
    started(createUnhandledRejectionProvider(p.proc, undefined, origins));
    const promise = Promise.resolve();
    p.emit('unhandledRejection', 'a reason', promise);
    expect(origins.adoptPromise).toHaveBeenCalledWith('a reason', promise);
  });

  it('builds the crash through the recorder: a string rejection ships the call site as its frames', () => {
    const p = fakeProcess();
    const origins = reporting();
    origins.enrichFrames.mockImplementation((_e, frames) =>
      frames.length > 0
        ? frames
        : [{ function: 'chargeCard', file: '/app/pay.js', line: 9, column: 3, origin: 'call' }],
    );
    const requests = started(
      createUnhandledRejectionProvider(p.proc, origins.enrichFrames as never, origins),
    );
    p.emit('unhandledRejection', 'card declined', Promise.resolve());
    const crash = requests[0]?.report.crash as CrashJson | undefined;
    expect(crash?.exception.frames[0]?.trace).toContain('chargeCard');
    // …and the report says so in words, not only in crash.json
    expect(requests[0]?.report.description).toContain('Rejected at:');
    expect(requests[0]?.report.description).toContain('chargeCard');
    expect(requests[0]?.report.description).not.toContain('cannot be named');
  });

  it('describes no call site when the recorder located nothing', () => {
    const p = fakeProcess();
    const origins = reporting();
    const requests = started(
      createUnhandledRejectionProvider(p.proc, origins.enrichFrames as never, origins),
    );
    p.emit('unhandledRejection', 'nobody knows', Promise.resolve());
    expect(requests[0]?.report.description).not.toContain('Rejected at:');
    expect(requests[0]?.report.description).toContain('cannot be named');
  });

  it('a recorder that throws never loses the report', () => {
    const p = fakeProcess();
    const origins = reporting();
    origins.adoptPromise.mockImplementation(() => {
      throw new Error('recorder broke');
    });
    const requests = started(createUnhandledRejectionProvider(p.proc, undefined, origins));
    p.emit('unhandledRejection', 'still reported', Promise.resolve());
    expect(requests).toHaveLength(1);
  });

  it('works without a recorder or a promise', () => {
    const p = fakeProcess();
    const requests = started(createUnhandledRejectionProvider(p.proc));
    p.emit('unhandledRejection', 'plain');
    expect(requests).toHaveLength(1);
  });
});

describe('detection providers — the frame enricher', () => {
  // This path builds its OWN crash.json and never passes through `logException`, so an enricher
  // configured on the client was silently skipped for every UNCAUGHT crash — which is precisely the
  // case local variables exist for. Found by a real end-to-end run; the unit suites could not see it
  // because they drive `logException`, which does go through the client.
  const throwing = (): Error => {
    const err = new Error('boom');
    err.stack = 'Error: boom\n    at doWork (file:///app/work.js:3:7)';
    return err;
  };

  it('applies the enricher to an UNCAUGHT exception crash', () => {
    const p = fakeProcess();
    const requests = started(
      createUncaughtExceptionProvider(p.proc, (_e, frames) =>
        frames.map((f) => ({ ...f, variables: { orderId: '42' } })),
      ),
    );
    p.emit('uncaughtException', throwing());
    const crash = requests[0]?.report.crash as CrashJson | undefined;
    expect(crash?.exception.frames[0]?.variables).toEqual({ orderId: '42' });
  });

  it('applies the enricher to an unhandled REJECTION too', () => {
    const p = fakeProcess();
    const requests = started(
      createUnhandledRejectionProvider(p.proc, (_e, frames) =>
        frames.map((f) => ({ ...f, variables: { orderId: '42' } })),
      ),
    );
    p.emit('unhandledRejection', throwing());
    const crash = requests[0]?.report.crash as CrashJson | undefined;
    expect(crash?.exception.frames[0]?.variables).toEqual({ orderId: '42' });
  });

  it('builds the crash unenriched when no enricher is supplied', () => {
    const p = fakeProcess();
    const requests = started(createUncaughtExceptionProvider(p.proc));
    p.emit('uncaughtException', throwing());
    const crash = requests[0]?.report.crash as CrashJson | undefined;
    expect(crash?.exception.frames[0]).not.toHaveProperty('variables');
  });
});

describe('debug-ids on node crash frames', () => {
  // The worker symbolicates per frame by `debug_id`; a frame without one ships minified and the report still comes
  // back `ready`. The stub a build injects registers `new Error().stack` per bundle, keyed by its top frame's file.
  const withRegistered = (fn: () => void) => {
    const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
    const prev = g._bugseeDebugIds;
    g._bugseeDebugIds = { 'Error\n    at reg (file:///app/work.js:1:1)': 'dbg-node' };
    try {
      fn();
    } finally {
      if (prev === undefined) delete g._bugseeDebugIds;
      else g._bugseeDebugIds = prev;
    }
  };

  it.each([
    ['uncaughtException', createUncaughtExceptionProvider],
    ['unhandledRejection', createUnhandledRejectionProvider],
  ] as const)('stamps the frames of an Error on %s', (event, create) => {
    withRegistered(() => {
      const p = fakeProcess();
      const requests = started(create(p.proc));
      const err = new Error('boom');
      err.stack = 'Error: boom\n    at doWork (file:///app/work.js:3:7)'; // ESM: a file:// URL
      p.emit(event, err);
      const crash = requests[0]?.report.crash as CrashJson;
      expect(crash.exception.frames[0]?.debug_id).toBe('dbg-node');
    });
  });

  it('stamps the frames an enricher supplies for a rejected NON-Error', () => {
    withRegistered(() => {
      const p = fakeProcess();
      const requests = started(
        createUnhandledRejectionProvider(p.proc, () => [
          { function: 'origin', file: '/app/work.js', line: 9, column: 1 },
        ]),
      );
      p.emit('unhandledRejection', false);
      const crash = requests[0]?.report.crash as CrashJson;
      expect(crash.exception.frames[0]?.debug_id).toBe('dbg-node');
    });
  });
});

describe('a failed module load', () => {
  const notFound = () => {
    const error = Object.assign(
      new Error("Cannot find module '/app/lazy.mjs' imported from /app/main.mjs"),
      { code: 'ERR_MODULE_NOT_FOUND', url: 'file:///app/lazy.mjs' },
    );
    error.stack = `Error [ERR_MODULE_NOT_FOUND]: ${error.message}\n    at finalizeResolution (node:internal/modules/esm/resolve:241:11)`;
    return error;
  };

  it('is reported with the failed module as its first frame and in the description (uncaught)', () => {
    const p = fakeProcess();
    const requests = started(createUncaughtExceptionProvider(p.proc));
    p.emit('uncaughtException', notFound());
    const report = requests[0]?.report as unknown as { description: string; crash: CrashJson };
    expect(report.crash.exception.frames[0]?.trace).toBe('at import() (/app/lazy.mjs)');
    expect(report.description).toContain('Failed module: /app/lazy.mjs');
    expect(report.description).toContain('Imported from: /app/main.mjs');
    expect(report.description).toContain('finalizeResolution');
  });

  it('is reported the same way for an unhandled rejection, with no stack at all (bun)', () => {
    const error = notFound();
    error.stack = undefined;
    const p = fakeProcess();
    const requests = started(createUnhandledRejectionProvider(p.proc));
    p.emit('unhandledRejection', error);
    const report = requests[0]?.report as unknown as { description: string; crash: CrashJson };
    expect(report.crash.exception.frames).toHaveLength(1);
    expect(report.description).toContain('Code: ERR_MODULE_NOT_FOUND');
  });

  it('keeps the caller-supplied frame enricher, and still adds the module', () => {
    const p = fakeProcess();
    const seen: number[] = [];
    const requests: ReportingRequest[] = [];
    createUncaughtExceptionProvider(p.proc, (_error, frames) => {
      seen.push(frames.length);
      return frames;
    }).start(dummyClient, (r) => requests.push(r));
    p.emit('uncaughtException', notFound());
    expect(seen).toEqual([1]);
    expect(
      (requests[0]?.report as unknown as { crash: CrashJson }).crash.exception.frames,
    ).toHaveLength(2);
  });
});

describe('uncaughtException: crash only when the process will end, otherwise an unhandled error', () => {
  const emitWith = (isFatal?: () => boolean) => {
    const p = fakeProcess();
    const requests = started(createUncaughtExceptionProvider(p.proc, undefined, isFatal));
    p.emit('uncaughtException', new Error('boom'));
    return requests[0] as ReportingRequest;
  };

  it('the process will exit: a crash (type crash, mechanism uncaught, handled false)', () => {
    const req = emitWith(() => true);
    expect(req.source).toEqual({ type: 'crash', mechanism: 'uncaught' });
    expect(req.report.type).toBe('crash');
  });

  it('the process survives: an error (type error, mechanism uncaught), crash.json handled false, summary and frames kept', () => {
    const req = emitWith(() => false);
    expect(req.source).toEqual({ type: 'error', mechanism: 'uncaught' });
    expect(req.report.type).toBe('error');
    expect(req.report.summary).toBe('boom');
    const crash = req.report.crash as CrashJson | undefined;
    expect(crash?.handled).toBe(false);
    expect(crash?.exception.name).toBe('Error');
  });

  it('no predicate, or one that throws: unknown, so the legacy crash', () => {
    expect(emitWith().report.type).toBe('crash');
    expect(
      emitWith(() => {
        throw new Error('predicate');
      }).report.type,
    ).toBe('crash');
  });

  it('is asked per report, before it is built', () => {
    const p = fakeProcess();
    let exits = true;
    const requests = started(createUncaughtExceptionProvider(p.proc, undefined, () => exits));
    p.emit('uncaughtException', new Error('a'));
    exits = false;
    p.emit('uncaughtException', new Error('b'));
    expect(requests.map((r) => r.report.type)).toEqual(['crash', 'error']);
  });

  it('classifies by the unlatched answer: the 2nd exception in the flush window of a dying process is still a crash (though limited)', () => {
    const p = fakeProcess();
    const fatal = createFatalLatch()(() => true);
    const requests = started(createUncaughtExceptionProvider(p.proc, undefined, fatal));
    p.emit('uncaughtException', new Error('a'));
    fatal.spend?.(); // the first report was SENT: the latch is spent
    p.emit('uncaughtException', new Error('b'));
    expect(requests.map((r) => r.report.type)).toEqual(['crash', 'crash']);
    expect(requests.map(floodControlExemption)).toEqual(['marked', undefined]);
  });

  it('a surviving process spends no exemption', () => {
    const p = fakeProcess();
    const fatal = createFatalLatch()(() => false);
    const requests = started(createUncaughtExceptionProvider(p.proc, undefined, fatal));
    p.emit('uncaughtException', new Error('a'));
    expect(requests.map(floodControlExemption)).toEqual([undefined]);
  });
});

// A host listener that logs and then exits the process (`process.exit(1)`, a non-zero `exitCode` that lets the loop drain): the
// report was filed as a surviving error, but the process died. On `exit` with a non-zero code, the provider hands the sink an
// upgrade-only crash for the LAST such report (core upgrades it when assembly has not read it).
describe('createUncaughtExceptionProvider — upgrade on a non-zero exit', () => {
  const surviving = () => {
    const p = fakeProcess();
    const provider = createUncaughtExceptionProvider(p.proc, undefined, () => false);
    const requests = started(provider);
    return { p, provider, requests };
  };

  it('a non-zero exit after a surviving uncaught hands the sink a crash that upgrades THAT report', () => {
    const { p, provider, requests } = surviving();
    p.emit('uncaughtException', new Error('boom'));
    provider.upgradeOnExit(1);
    expect(requests).toHaveLength(2);
    const [error, crash] = requests as [ReportingRequest, ReportingRequest];
    expect(upgradeTargetOf(crash)).toBe(error);
    expect(crash.source).toEqual({ type: 'crash', mechanism: 'uncaught' });
    expect(crash.report.type).toBe('crash');
    expect((crash.report.crash as CrashJson).handled).toBe(false);
    expect(crash.report.summary).toBe('boom');
  });

  it('exit code 0 (or none) upgrades nothing', () => {
    const { p, provider, requests } = surviving();
    p.emit('uncaughtException', new Error('boom'));
    provider.upgradeOnExit(0);
    provider.upgradeOnExit(undefined);
    expect(requests).toHaveLength(1);
  });

  it('nothing to upgrade without a surviving uncaught', () => {
    const { provider, requests } = surviving();
    provider.upgradeOnExit(1);
    expect(requests).toHaveLength(0);
  });

  it('only the LAST uncaught exception is upgraded', () => {
    const { p, provider, requests } = surviving();
    p.emit('uncaughtException', new Error('first'));
    p.emit('uncaughtException', new Error('second'));
    provider.upgradeOnExit(1);
    expect(requests).toHaveLength(3);
    expect(upgradeTargetOf(requests[2] as ReportingRequest)).toBe(requests[1]);
  });

  it('a later exception that ends the process (a crash already) clears the pending one', () => {
    const p = fakeProcess();
    let exits = false;
    const provider = createUncaughtExceptionProvider(p.proc, undefined, () => exits);
    const requests = started(provider);
    p.emit('uncaughtException', new Error('survived'));
    exits = true;
    p.emit('uncaughtException', new Error('fatal'));
    provider.upgradeOnExit(1);
    expect(requests.map((r) => r.report.type)).toEqual(['error', 'crash']);
  });

  it('upgrades at most once per report', () => {
    const { p, provider, requests } = surviving();
    p.emit('uncaughtException', new Error('boom'));
    provider.upgradeOnExit(1);
    provider.upgradeOnExit(1);
    expect(requests).toHaveLength(2);
  });

  it('a crash classified report (the process exits anyway) has nothing pending', () => {
    const p = fakeProcess();
    const provider = createUncaughtExceptionProvider(p.proc, undefined, () => true);
    const requests = started(provider);
    p.emit('uncaughtException', new Error('boom'));
    provider.upgradeOnExit(1);
    expect(requests.map((r) => r.report.type)).toEqual(['crash']);
  });

  it('stop() forgets the pending report: a restarted provider upgrades nothing', () => {
    const { p, provider, requests } = surviving();
    p.emit('uncaughtException', new Error('boom'));
    provider.stop();
    provider.start(dummyClient, (r) => requests.push(r));
    provider.upgradeOnExit(1);
    expect(requests).toHaveLength(1);
  });

  it('only an exit within the window counts: a later one is not this exception\u2019s death', () => {
    let now = 1000;
    const p = fakeProcess();
    const provider = createUncaughtExceptionProvider(
      p.proc,
      undefined,
      () => false,
      () => now,
    );
    const requests = started(provider);
    p.emit('uncaughtException', new Error('late'));
    now += UPGRADE_ON_EXIT_WINDOW_MS + 1;
    provider.upgradeOnExit(1);
    expect(requests).toHaveLength(1);
  });

  it('an exit exactly at the window edge still counts', () => {
    let now = 1000;
    const p = fakeProcess();
    const provider = createUncaughtExceptionProvider(
      p.proc,
      undefined,
      () => false,
      () => now,
    );
    const requests = started(provider);
    p.emit('uncaughtException', new Error('edge'));
    now += UPGRADE_ON_EXIT_WINDOW_MS;
    provider.upgradeOnExit(1);
    expect(requests).toHaveLength(2);
  });

  it('a clock that throws costs only the upgrade, never the report', () => {
    const p = fakeProcess();
    const provider = createUncaughtExceptionProvider(
      p.proc,
      undefined,
      () => false,
      () => {
        throw new Error('clock');
      },
    );
    const requests = started(provider);
    p.emit('uncaughtException', new Error('boom'));
    provider.upgradeOnExit(1);
    expect(requests.map((r) => r.report.type)).toEqual(['error']);
  });

  it('a clock that throws only at exit never escapes the exit hook, and upgrades nothing', () => {
    let calls = 0;
    const p = fakeProcess();
    const provider = createUncaughtExceptionProvider(
      p.proc,
      undefined,
      () => false,
      () => {
        calls += 1;
        if (calls > 1) throw new Error('clock at exit');
        return 0;
      },
    );
    const requests = started(provider);
    p.emit('uncaughtException', new Error('boom'));
    expect(() => provider.upgradeOnExit(1)).not.toThrow();
    expect(requests).toHaveLength(1);
  });

  it('the window runs from the exception, not from the end of its (slow) filing', () => {
    let now = 0;
    const p = fakeProcess();
    const provider = createUncaughtExceptionProvider(
      p.proc,
      undefined,
      () => false,
      () => now,
    );
    const requests: ReportingRequest[] = [];
    provider.start(dummyClient, (r) => {
      requests.push(r);
      now += UPGRADE_ON_EXIT_WINDOW_MS + 1; // a `before` hook / marker write that takes longer than the window
    });
    p.emit('uncaughtException', new Error('slow to file'));
    provider.upgradeOnExit(1);
    expect(requests).toHaveLength(1);
  });

  it('a nested exception (raised while the outer one is still being filed) is the pending one', () => {
    const p = fakeProcess();
    const provider = createUncaughtExceptionProvider(p.proc, undefined, () => false);
    const requests: ReportingRequest[] = [];
    let nested = false;
    provider.start(dummyClient, (r) => {
      requests.push(r);
      if (!nested) {
        nested = true;
        p.emit('uncaughtException', new Error('nested')); // from the host's `before`
      }
    });
    p.emit('uncaughtException', new Error('outer'));
    provider.upgradeOnExit(1);
    expect(requests).toHaveLength(3);
    expect(upgradeTargetOf(requests[2] as ReportingRequest)).toBe(requests[1]); // the nested report, not the outer
  });

  it('a throwing sink never escapes the exit hook', () => {
    const p = fakeProcess();
    const provider = createUncaughtExceptionProvider(p.proc, undefined, () => false);
    let calls = 0;
    provider.start(dummyClient, () => {
      calls += 1;
      if (calls === 2) throw new Error('sink');
    });
    p.emit('uncaughtException', new Error('boom'));
    expect(() => provider.upgradeOnExit(1)).not.toThrow();
  });

  it('a non-error thrown value is upgraded too', () => {
    const { p, provider, requests } = surviving();
    p.emit('uncaughtException', 'a string');
    provider.upgradeOnExit(2);
    expect(requests.map((r) => r.report.type)).toEqual(['error', 'crash']);
  });
});

describe('a report that ends the process is exempt from flood control', () => {
  type Create = (proc: ProcessEvents, isFatal?: () => boolean) => DetectionProvider;
  const cases: Array<readonly [string, Create]> = [
    [
      'uncaughtException',
      (proc, isFatal) => createUncaughtExceptionProvider(proc, undefined, isFatal),
    ],
    [
      'unhandledRejection',
      (proc, isFatal) => createUnhandledRejectionProvider(proc, undefined, undefined, isFatal),
    ],
  ];

  for (const [event, create] of cases) {
    it(`${event}: marked exempt while the process WILL exit, limited while it will not (asked per report)`, () => {
      const p = fakeProcess();
      let fatal = true;
      const requests = started(create(p.proc, () => fatal));
      p.emit(event, new Error('a'));
      fatal = false;
      p.emit(event, new Error('b'));
      expect(requests.map(floodControlExemption)).toEqual(['marked', undefined]);
    });

    it(`${event}: without the predicate (or with one that throws) the report is limited, and still reported`, () => {
      const p = fakeProcess();
      const plain = started(create(p.proc));
      const hostile = started(
        create(p.proc, () => {
          throw new Error('predicate');
        }),
      );
      p.emit(event, new Error('a'));
      expect(plain.map(floodControlExemption)).toEqual([undefined]);
      expect(hostile.map(floodControlExemption)).toEqual([undefined]);
    });
  }
});

describe('createFatalLatch: only the first process-ending report SENT is exempt', () => {
  it('answers true until a report it marked is sent (spend), then false, while the predicate keeps answering true', () => {
    const latch = createFatalLatch();
    const fatal = latch(() => true);
    expect([fatal(), fatal()]).toEqual([true, true]); // asked, not yet sent
    fatal.spend?.();
    expect([fatal(), fatal()]).toEqual([false, false]);
  });

  it('answers false for a report that is not fatal (and that spends nothing)', () => {
    const latch = createFatalLatch();
    let isFatal = false;
    const fatal = latch(() => isFatal);
    expect(fatal()).toBe(false);
    isFatal = true;
    expect(fatal()).toBe(true);
  });

  it('is shared by every predicate it wraps (an uncaught exception and a rejection end the SAME process)', () => {
    const latch = createFatalLatch();
    const uncaught = latch(() => true);
    const rejection = latch(() => true);
    rejection.spend?.();
    expect([uncaught(), rejection()]).toEqual([false, false]);
  });

  it('a predicate that throws spends nothing (the provider treats the throw as not fatal)', () => {
    const latch = createFatalLatch();
    let throws = true;
    const fatal = latch(() => {
      if (throws) throw new Error('predicate');
      return true;
    });
    expect(() => fatal()).toThrow('predicate');
    throws = false;
    expect(fatal()).toBe(true);
  });

  /** A sink that runs each request through a real flood limiter; `sent(request)` decides whether the application's filters let it go. */
  const limitedSink = (sent: (request: ReportingRequest) => boolean = () => true) => {
    const limiter = createDetectedReportLimiter(
      { wallNow: () => 0, monotonicNow: () => 0 },
      DETECTED_REPORT_LIMIT_DEFAULTS,
    );
    const requests: ReportingRequest[] = [];
    const sink = (request: ReportingRequest): boolean => {
      requests.push(request);
      const admission = limiter.admit(request);
      if (admission.admitted && sent(request)) admission.commit();
      return true;
    };
    return { requests, sink };
  };

  it('a storm of uncaught exceptions in the flush window: one exempt report, the rest limited', () => {
    const p = fakeProcess();
    const latch = createFatalLatch();
    const { requests, sink } = limitedSink();
    createUncaughtExceptionProvider(
      p.proc,
      undefined,
      latch(() => true),
    ).start(dummyClient, sink);
    createUnhandledRejectionProvider(
      p.proc,
      undefined,
      undefined,
      latch(() => true),
    ).start(dummyClient, sink);
    for (let i = 0; i < 5; i++) p.emit('uncaughtException', new Error(`x${i}`));
    p.emit('unhandledRejection', new Error('late'));
    expect(requests.map(floodControlExemption)).toEqual([
      'marked',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  // Review on #346: the first fatal event the application FILTERS (ignoreErrors, `before` -> null) is never sent, so it must not take
  // the one exemption: the next process-ending report in the flush window is the reason the process died.
  it('a first fatal report the application filters out does not spend the exemption: the next one is marked', () => {
    const p = fakeProcess();
    const latch = createFatalLatch();
    const { requests, sink } = limitedSink((request) => request.report.summary !== 'ignored');
    createUncaughtExceptionProvider(
      p.proc,
      undefined,
      latch(() => true),
    ).start(dummyClient, sink);
    p.emit('uncaughtException', new Error('ignored'));
    p.emit('uncaughtException', new Error('the real one'));
    p.emit('uncaughtException', new Error('after it'));
    expect(requests.map(floodControlExemption)).toEqual(['marked', 'marked', undefined]);
  });
});
