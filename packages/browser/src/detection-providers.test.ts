import {
  createAsyncOriginReporting,
  installAsyncOrigins,
  installRejectionOrigins,
} from '@bugsee/capture';
import type { BreadcrumbInput, Client, CrashJson, ReportingRequest } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createUnhandledRejectionProvider,
  createWindowErrorProvider,
  type WindowEvents,
} from './detection-providers';
import { bufferEarlyWindowErrors, type EarlyErrorBuffer } from './early-errors';
import { nsNotInitialized } from './firefox-exception.test-helper';
import { createLateRejections } from './late-rejections';
import { parseStack } from './stack';

// A fake window event target: records listeners by type and can dispatch synthetic events.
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

function fakeWindow() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const win: WindowEvents = {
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
    win,
    emit: (type: string, event: unknown) => {
      for (const l of listeners.get(type) ?? []) {
        l(event as Event);
      }
    },
    count: (type: string) => listeners.get(type)?.size ?? 0,
  };
}

const dummyClient = {} as Client;

const createLate =
  (onHandled: (crumb: BreadcrumbInput) => void, now: () => number = () => Date.now()) =>
  (win: WindowEvents, early: EarlyErrorBuffer | undefined) =>
    createLateRejections(win, early, onHandled, now);

function started(provider: ReturnType<typeof createWindowErrorProvider>) {
  const requests: ReportingRequest[] = [];
  provider.start(dummyClient, (r) => requests.push(r));
  return requests;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createWindowErrorProvider', () => {
  it('registers on the window error event', () => {
    const w = fakeWindow();
    started(createWindowErrorProvider(w.win));
    expect(w.count('error')).toBe(1);
    expect(w.count('unhandledrejection')).toBe(0);
  });

  it('has the stable provider name', () => {
    expect(createWindowErrorProvider(fakeWindow().win).name).toBe('browser-window-error');
  });

  it('an error event with no thrown value and no message is summarised as its exception name, never as empty', () => {
    const w = fakeWindow();
    const requests = started(createWindowErrorProvider(w.win));
    w.emit('error', {
      error: null,
      message: '',
      filename: 'https://app.test/a.js',
      lineno: 3,
      colno: 4,
    });
    w.emit('error', { error: null, message: '', filename: '', lineno: 0, colno: 0 });
    expect(requests.map((r) => r.report.summary)).toEqual(['Error', 'Error']);
    expect(requests.map((r) => (r.report.crash as CrashJson).exception.name)).toEqual([
      'Error',
      'Error',
    ]);
  });

  it('a thrown Error with an empty message and name (window error) is summarised by its class', () => {
    const w = fakeWindow();
    const requests = started(createWindowErrorProvider(w.win));
    const thrown = new TypeError('');
    thrown.name = '';
    w.emit('error', { error: thrown, message: '', filename: '', lineno: 0, colno: 0 });
    expect(requests[0]?.report.summary).toBe('TypeError');
  });

  describe('benign ResizeObserver notices (#226)', () => {
    const notice = (message: string, extra: Record<string, unknown> = {}) => ({
      error: null,
      message,
      filename: 'https://app.test/',
      lineno: 0,
      colno: 0,
      ...extra,
    });

    it.each([
      'ResizeObserver loop completed with undelivered notifications.',
      'ResizeObserver loop limit exceeded',
    ])('does not report %s', (message) => {
      const w = fakeWindow();
      const requests = started(createWindowErrorProvider(w.win));
      w.emit('error', notice(message));
      expect(requests).toHaveLength(0);
    });

    it('does not report a notice whose error is undefined (not null)', () => {
      const w = fakeWindow();
      const requests = started(createWindowErrorProvider(w.win));
      w.emit(
        'error',
        notice('ResizeObserver loop completed with undelivered notifications.', {
          error: undefined,
        }),
      );
      expect(requests).toHaveLength(0);
    });

    it('still reports an unrelated errorless event', () => {
      const w = fakeWindow();
      const requests = started(createWindowErrorProvider(w.win));
      w.emit('error', notice('Script error.'));
      w.emit('error', notice('Something about ResizeObserver loop limit exceeded'));
      expect(requests).toHaveLength(2);
    });

    it('still reports a real thrown Error carrying that message', () => {
      const w = fakeWindow();
      const requests = started(createWindowErrorProvider(w.win));
      const error = new Error('ResizeObserver loop limit exceeded');
      w.emit('error', notice(error.message, { error }));
      expect(requests).toHaveLength(1);
    });

    it('tolerates a non-string message', () => {
      const w = fakeWindow();
      const requests = started(createWindowErrorProvider(w.win));
      w.emit('error', notice(undefined as unknown as string));
      expect(requests).toHaveLength(1);
    });
  });

  it('reports a crash (mechanism uncaught) with summary + scrubbed stack from event.error', () => {
    const w = fakeWindow();
    const requests = started(createWindowErrorProvider(w.win));
    const err = new Error('boom');
    err.stack = 'doWork@https://app.test/work.js:3:7'; // Firefox dialect
    w.emit('error', { error: err });
    expect(requests).toHaveLength(1);
    const req = requests[0] as ReportingRequest;
    expect(req.source).toEqual({ type: 'crash', mechanism: 'uncaught' });
    expect(req.report.type).toBe('crash');
    expect(req.report.summary).toBe('boom');
    expect(req.report.description).toBe('    at doWork (https://app.test/work.js:3:7)');
    // SC3: crash.json attached (handled:false), parsed with the browser's multi-engine parser (Firefox dialect).
    expect((req.report.crash as CrashJson | undefined)?.handled).toBe(false);
    expect((req.report.crash as CrashJson | undefined)?.exception.frames[0]?.trace).toBe(
      'at doWork (https://app.test/work.js:3:7)',
    );
  });

  it('stamps a source-map debug-ID (debugId=) when the bundle registered one', () => {
    const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
    const prev = g._bugseeDebugIds;
    // the injected stub's Error().stack — its top frame is the bundle's own file
    g._bugseeDebugIds = { 'Error\n    at reg (https://app.test/work.js:1:1)': 'dbg-77' };
    try {
      const w = fakeWindow();
      const requests = started(createWindowErrorProvider(w.win));
      const err = new Error('boom');
      err.stack = 'Error\n    at doWork (https://app.test/work.js:3:7)'; // V8 dialect
      w.emit('error', { error: err });
      const req = requests[0] as ReportingRequest;
      expect(req.report.description).toContain('debugId=dbg-77');
      // and the structured crash.json carries the per-frame debug_id (the worker's join key).
      expect((req.report.crash as CrashJson | undefined)?.exception.frames[0]?.debug_id).toBe(
        'dbg-77',
      );
    } finally {
      if (prev === undefined) delete g._bugseeDebugIds;
      else g._bugseeDebugIds = prev;
    }
  });

  it('falls back to message + filename:lineno:colno when event.error is absent', () => {
    const w = fakeWindow();
    const requests = started(createWindowErrorProvider(w.win));
    w.emit('error', {
      error: null,
      message: 'Uncaught ReferenceError: x is not defined',
      filename: 'https://app.test/page.js',
      lineno: 12,
      colno: 5,
    });
    expect(requests[0]?.report.summary).toBe('Uncaught ReferenceError: x is not defined');
    expect(requests[0]?.report.description).toBe(
      '    at <anonymous> (https://app.test/page.js:12:5)',
    );
    // Cross-origin "Script error." carries no thrown value, so the crash is synthesised from what the
    // EVENT knows — not from the absent value, whose synthetic form would say only "Null".
    expect(requests[0]?.report.crash).toMatchObject({
      exception_type: 'error',
      handled: false,
      exception: {
        name: 'Error',
        reason: 'Uncaught ReferenceError: x is not defined',
        frames: [{ trace: 'at <anonymous> (https://app.test/page.js:12:5)', user: true }],
      },
    });
  });

  it('gives the frame of an error event WITHOUT a thrown value its debug_id and structured position', () => {
    // The worker symbolicates per frame by `debug_id`, from the frame's `trace` (data is the fallback). This frame
    // used to be hand-built as `{ trace, user }`: no `debug_id`, so a minified `filename:lineno:colno` shipped as is.
    const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
    const prev = g._bugseeDebugIds;
    g._bugseeDebugIds = { 'Error\n    at reg (https://app.test/page.js:1:1)': 'dbg-event' };
    try {
      const w = fakeWindow();
      const requests = started(createWindowErrorProvider(w.win));
      w.emit('error', {
        error: null,
        message: 'Uncaught ReferenceError: x is not defined',
        filename: 'https://app.test/page.js',
        lineno: 12,
        colno: 5,
      });
      const crash = requests[0]?.report.crash as CrashJson;
      expect(crash.exception.frames).toEqual([
        {
          trace: 'at <anonymous> (https://app.test/page.js:12:5)',
          user: true,
          debug_id: 'dbg-event',
          data: { source: 'https://app.test/page.js', line: 12, column: 5 },
        },
      ]);
      expect(crash.exception.name).toBe('Error');
      expect(crash.exception.reason).toBe('Uncaught ReferenceError: x is not defined');
      expect(requests[0]?.report.description).toContain('debugId=dbg-event');
    } finally {
      if (prev === undefined) delete g._bugseeDebugIds;
      else g._bugseeDebugIds = prev;
    }
  });

  it('ships no reason for an error event with a filename but an EMPTY message (not a JSON dump of the carrier)', () => {
    const w = fakeWindow();
    const requests = started(createWindowErrorProvider(w.win));
    w.emit('error', {
      error: null,
      message: '',
      filename: 'https://app.test/page.js',
      lineno: 1,
      colno: 2,
    });
    const crash = requests[0]?.report.crash as CrashJson;
    expect(crash.exception.name).toBe('Error');
    expect('reason' in crash.exception).toBe(false);
  });

  it('ships no debug_id for an error event from a file no bundle registered', () => {
    const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
    const prev = g._bugseeDebugIds;
    g._bugseeDebugIds = { 'Error\n    at reg (https://app.test/other.js:1:1)': 'dbg-other' };
    try {
      const w = fakeWindow();
      const requests = started(createWindowErrorProvider(w.win));
      w.emit('error', {
        error: undefined,
        message: 'x',
        filename: 'https://app.test/page.js',
        lineno: 1,
        colno: 2,
      });
      const frame = (requests[0]?.report.crash as CrashJson).exception.frames[0];
      expect(frame?.debug_id).toBeUndefined();
      expect(requests[0]?.report.description).not.toContain('debugId=');
    } finally {
      if (prev === undefined) delete g._bugseeDebugIds;
      else g._bugseeDebugIds = prev;
    }
  });

  it('falls back to message when event.error is undefined (not just null)', () => {
    const w = fakeWindow();
    const requests = started(createWindowErrorProvider(w.win));
    // Some events carry `error: undefined` rather than `null`; the guard must treat both as "no error".
    w.emit('error', {
      error: undefined,
      message: 'Uncaught X',
      filename: 'https://app.test/p.js',
      lineno: 1,
      colno: 2,
    });
    expect(requests[0]?.report.summary).toBe('Uncaught X'); // not the string "undefined"
    expect(requests[0]?.report.description).toBe('    at <anonymous> (https://app.test/p.js:1:2)');
  });

  it('omits the description for a cross-origin "Script error." (no error, no filename)', () => {
    const w = fakeWindow();
    const requests = started(createWindowErrorProvider(w.win));
    w.emit('error', { error: null, message: 'Script error.', filename: '', lineno: 0, colno: 0 });
    expect(requests[0]?.report.summary).toBe('Script error.');
    expect(requests[0]?.report.description).toBeUndefined();
  });

  it('gives every cross-origin "Script error." the SAME single frame, so they group into one issue', () => {
    // With no thrown value and no filename the crash used to carry ZERO frames, and an issue is grouped on
    // its frames — so every occurrence was an issue of its own. The page genuinely cannot say more (that
    // is what "Script error." means), so the one honest, STABLE frame is "a cross-origin script".
    const w = fakeWindow();
    const requests = started(createWindowErrorProvider(w.win));
    for (const lineno of [0, 5, 99]) {
      w.emit('error', {
        error: null,
        message: 'Script error.',
        filename: '',
        lineno,
        colno: lineno,
      });
    }

    const frames = requests.map(
      (r) => (r.report.crash as { exception: { frames: unknown[] } }).exception.frames,
    );
    expect(frames[0]).toEqual([{ trace: 'at <cross-origin script>', user: true }]);
    expect(frames[1]).toEqual(frames[0]);
    expect(frames[2]).toEqual(frames[0]);
  });

  describe('errors that belong to a Bugsee worker (#265)', () => {
    const workerUrl = 'https://app.test/worker.js';
    const fakeSessions = () => {
      const calls: string[] = [];
      return {
        calls,
        sessions: {
          start: () => calls.push('start'),
          stop: () => calls.push('stop'),
          owns: (filename: string) => filename === workerUrl,
          size: () => 0,
        },
      };
    };
    // What the page sees when a dedicated worker throws: no thrown value, the worker script as the file.
    const fromWorker = (over: Record<string, unknown> = {}) => ({
      error: null,
      message: 'Uncaught Error: boom',
      filename: workerUrl,
      lineno: 3,
      colno: 9,
      ...over,
    });

    it('drops the page-side echo of an uncaught error from a worker that runs Bugsee', () => {
      const w = fakeWindow();
      const s = fakeSessions();
      const requests = started(createWindowErrorProvider(w.win, undefined, undefined, s.sessions));
      w.emit('error', fromWorker());
      expect(requests).toHaveLength(0);
    });

    it('still reports a page error, a worker NOT running Bugsee, and an event that carries a thrown value', () => {
      const w = fakeWindow();
      const s = fakeSessions();
      const requests = started(createWindowErrorProvider(w.win, undefined, undefined, s.sessions));
      w.emit('error', fromWorker({ filename: 'https://app.test/other-worker.js' }));
      w.emit(
        'error',
        fromWorker({ filename: 'https://app.test/app.js', message: 'Uncaught Error: page' }),
      );
      // The page's own code at the worker's URL cannot happen; a thrown value means it did not cross a realm.
      w.emit('error', fromWorker({ error: new Error('real') }));
      expect(requests).toHaveLength(3);
    });

    it('an early worker-shaped echo is not replayed (the observer cannot know yet), whereas a page error and an opaque error are (#253 + #265)', () => {
      const w = fakeWindow();
      const early = bufferEarlyWindowErrors(w.win);
      // Nobody has announced yet (that is the point): were the echo replayed, it would be REPORTED.
      const sessions = { ...fakeSessions().sessions, owns: () => false };
      w.emit('error', fromWorker()); // echo-shaped: no thrown value, a file
      w.emit('error', fromWorker({ error: new Error('Uncaught Error: page') })); // a thrown value: the page's own
      w.emit('error', fromWorker({ filename: '', message: 'Script error.' })); // opaque cross-origin: no file
      const requests: ReportingRequest[] = [];
      createWindowErrorProvider(w.win, undefined, undefined, sessions, early).start(
        dummyClient,
        (r) => requests.push(r),
      );
      expect(requests.map((r) => r.report.summary)).toEqual([
        'Uncaught Error: page',
        'Script error.',
      ]);
      // Handed over once: a later error is the live listener's, and nothing replays twice.
      w.emit('error', fromWorker({ filename: 'https://app.test/app.js', message: 'live' }));
      expect(requests).toHaveLength(3);
      early.release();
    });

    it('without a worker observer the same echo-shaped early event IS replayed', () => {
      const w = fakeWindow();
      const early = bufferEarlyWindowErrors(w.win);
      w.emit('error', fromWorker());
      const requests = started(
        createWindowErrorProvider(w.win, undefined, undefined, undefined, early),
      );
      expect(requests).toHaveLength(1);
      early.release();
    });

    it('an early ResizeObserver notice is filtered on replay while a real early error is still reported (#226 + #253)', () => {
      const w = fakeWindow();
      const early = bufferEarlyWindowErrors(w.win);
      w.emit('error', {
        error: null,
        message: 'ResizeObserver loop completed with undelivered notifications.',
        filename: '',
        lineno: 0,
        colno: 0,
      });
      w.emit('error', { error: new Error('real early failure') });
      const requests = started(
        createWindowErrorProvider(w.win, undefined, undefined, undefined, early),
      );
      expect(requests.map((r) => r.report.summary)).toEqual(['real early failure']);
      early.release();
    });

    it('starts the observer with the provider and stops it with the provider', () => {
      const w = fakeWindow();
      const s = fakeSessions();
      const provider = createWindowErrorProvider(w.win, undefined, undefined, s.sessions);
      expect(s.calls).toEqual([]);
      provider.start(dummyClient, () => undefined);
      expect(s.calls).toEqual(['start']);
      provider.stop();
      expect(s.calls).toEqual(['start', 'stop']);
    });
  });

  describe('opaque cross-origin attribution (BW-1)', () => {
    type Listener = (stage: string, event: unknown) => void;
    function fakeNetwork() {
      const listeners = new Set<Listener>();
      const source = {
        onAny: (l: Listener) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
      } as unknown as Parameters<typeof createWindowErrorProvider>[2];
      return {
        source,
        size: () => listeners.size,
        emit: (stage: string, event: unknown) => {
          for (const l of listeners) l(stage, event);
        },
      };
    }
    const opaque = { error: null, message: 'Script error.', filename: '', lineno: 0, colno: 0 };
    // The surfaces come from the PROVIDER'S window, never the executing realm's globals.
    const pageWindow = (entries: unknown[]) => {
      const w = fakeWindow();
      Object.assign(w.win, {
        location: { origin: 'https://www.bugsee.com', href: 'https://www.bugsee.com/page' },
        performance: { getEntriesByType: () => entries, now: () => 0 },
      });
      return w;
    };

    it('adds ranked candidates to the description and KEEPS the single fixed frame', () => {
      const w = pageWindow([
        {
          name: 'https://cdn.other.test/a.js?k=SECRET',
          initiatorType: 'script',
          transferSize: 5,
          responseEnd: 1,
        },
        {
          name: 'https://embed.tawk.to/w.js',
          initiatorType: 'script',
          transferSize: 0,
          responseEnd: 1,
        },
      ]);
      const net = fakeNetwork();
      const requests = started(createWindowErrorProvider(w.win, undefined, net.source));
      net.emit('error', { mechanism: 'ws', url: 'wss://vsb85.tawk.to/s?x=1' });
      w.emit('error', opaque);

      const report = requests[0]?.report;
      expect(report?.summary).toBe('Script error.');
      expect(report?.description).toMatch(/^No source information was available/);
      expect(report?.description).toMatch(
        /embed\.tawk\.to \(network failure to vsb85\.tawk\.to \d+ ms before\)/,
      );
      expect(report?.description).toContain('crossorigin="anonymous"');
      expect(report?.description).not.toMatch(/SECRET/);
      const crash = report?.crash as { exception: { name: string; frames: unknown[] } };
      expect(crash.exception.frames).toEqual([{ trace: 'at <cross-origin script>', user: true }]);
    });

    it('still reports with no description when the Performance API is hostile', () => {
      const w = fakeWindow();
      Object.assign(w.win, {
        location: { origin: 'https://app.test' },
        performance: {
          getEntriesByType: () => {
            throw new Error('old Safari');
          },
        },
      });
      const requests = started(createWindowErrorProvider(w.win, undefined, fakeNetwork().source));
      w.emit('error', opaque);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.report.description).toBeUndefined();
    });

    it('does not decorate an error that has a filename, and subscribes/unsubscribes with the provider', () => {
      const w = pageWindow([
        {
          name: 'https://cdn.x.test/a.js',
          initiatorType: 'script',
          transferSize: 5,
          responseEnd: 1,
        },
      ]);
      const net = fakeNetwork();
      const provider = createWindowErrorProvider(w.win, undefined, net.source);
      const requests = started(provider);
      expect(net.size()).toBe(1);
      w.emit('error', {
        error: null,
        message: 'x',
        filename: 'https://app.test/p.js',
        lineno: 1,
        colno: 2,
      });
      expect(requests[0]?.report.description).toBe(
        '    at <anonymous> (https://app.test/p.js:1:2)',
      );
      provider.stop();
      expect(net.size()).toBe(0);
    });

    it('resolves a schemeless failed request URL against the window page URL', () => {
      const net = fakeNetwork();
      const w = pageWindow([]);
      const requests = started(createWindowErrorProvider(w.win, undefined, net.source));
      net.emit('error', { mechanism: 'xhr', url: '//vsb85.tawk.to/poll' });
      w.emit('error', opaque);
      expect(requests[0]?.report.description).toMatch(
        /^Recent failed network request: vsb85\.tawk\.to /,
      );
    });

    it('leaves an error that carries a thrown value undecorated', () => {
      const w = pageWindow([
        {
          name: 'https://cdn.x.test/a.js',
          initiatorType: 'script',
          transferSize: 5,
          responseEnd: 1,
        },
      ]);
      const requests = started(createWindowErrorProvider(w.win));
      const error = new Error('boom');
      error.stack = 'Error: boom\n    at f (https://app.test/p.js:1:2)';
      w.emit('error', { error, message: 'boom', filename: '', lineno: 0, colno: 0 });
      expect(requests[0]?.report.description).toBe('    at f (https://app.test/p.js:1:2)');
    });

    it('resolves a relative request URL against the document base URL (<base href>), not the page URL', () => {
      const net = fakeNetwork();
      const w = pageWindow([]);
      Object.assign(w.win, { document: { baseURI: 'https://widget.test/' } });
      const requests = started(createWindowErrorProvider(w.win, undefined, net.source));
      net.emit('error', { mechanism: 'xhr', url: '/poll' });
      w.emit('error', opaque);
      expect(requests[0]?.report.description).toMatch(
        /^Recent failed network request: widget\.test /,
      );
    });

    it('forgets failures when stopped, so a restart starts clean', () => {
      const net = fakeNetwork();
      const w = pageWindow([]);
      const provider = createWindowErrorProvider(w.win, undefined, net.source);
      started(provider);
      net.emit('error', { mechanism: 'ws', url: 'wss://vsb85.tawk.to/s' });
      provider.stop();
      const requests = started(provider);
      w.emit('error', opaque);
      expect(requests[0]?.report.description).toBeUndefined();
    });

    it('ignores failures older than the 5 s window', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(1_000_000);
        const net = fakeNetwork();
        const w = pageWindow([]);
        const requests = started(createWindowErrorProvider(w.win, undefined, net.source));
        net.emit('error', { mechanism: 'ws', url: 'wss://old.test/s' });
        vi.setSystemTime(1_006_000);
        w.emit('error', opaque);
        expect(requests[0]?.report.description).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('works without a network source', () => {
      const w = pageWindow([
        {
          name: 'https://cdn.x.test/a.js',
          initiatorType: 'script',
          transferSize: 5,
          responseEnd: 1,
        },
      ]);
      const provider = createWindowErrorProvider(w.win);
      const requests = started(provider);
      w.emit('error', opaque);
      expect(requests[0]?.report.description).toContain('cdn.x.test');
      expect(() => provider.stop()).not.toThrow();
    });

    it('survives a window whose surfaces throw, and omits (never borrows) an absent one', () => {
      vi.stubGlobal('location', { origin: 'https://app.test' });
      vi.stubGlobal('performance', {
        getEntriesByType: () => [
          { name: 'https://global.test/a.js', initiatorType: 'script', transferSize: 5 },
        ],
      });
      const hostile = fakeWindow();
      Object.defineProperty(hostile.win, 'performance', {
        get() {
          throw new Error('no');
        },
      });
      const hostileRequests = started(createWindowErrorProvider(hostile.win));
      hostile.emit('error', opaque);
      expect(hostileRequests).toHaveLength(1);
      expect(hostileRequests[0]?.report.description).toBeUndefined();
      const bare = fakeWindow();
      const bareRequests = started(createWindowErrorProvider(bare.win));
      bare.emit('error', opaque);
      expect(bareRequests[0]?.report.description).toBeUndefined();
    });
  });

  describe('an `error` event that carries a thrown value AND a location', () => {
    const location = { filename: 'https://app.test/main.js', lineno: 12, colno: 5 };

    it('locates a non-Error throw by the event\u2019s filename:lineno:colno', () => {
      const w = fakeWindow();
      const requests = started(createWindowErrorProvider(w.win));
      w.emit('error', { error: 'thrown string', message: 'Uncaught thrown string', ...location });
      expect(requests[0]?.report.summary).toBe('thrown string');
      expect(requests[0]?.report.description).toContain('main.js:12:5');
      const crash = requests[0]?.report.crash as CrashJson;
      expect(crash.exception.name).toBe('String');
      expect(crash.exception.reason).toBe('thrown string');
      expect(crash.exception.frames).toHaveLength(1);
      expect(crash.exception.frames[0]?.data).toMatchObject({ line: 12, column: 5 });
    });

    it('locates an Error that has no frames of its own the same way', () => {
      const stackless = new Error('no stack');
      stackless.stack = undefined;
      const w = fakeWindow();
      const requests = started(createWindowErrorProvider(w.win));
      w.emit('error', { error: stackless, message: 'no stack', ...location });
      const crash = requests[0]?.report.crash as CrashJson;
      expect(crash.exception.frames[0]?.data).toMatchObject({ line: 12, column: 5 });
      expect(requests[0]?.report.description).toContain('main.js:12:5');
    });

    it('leaves an Error that has its own frames alone', () => {
      const own = new Error('own');
      own.stack = 'Error: own\n    at real (https://app.test/real.js:1:1)';
      const w = fakeWindow();
      const requests = started(createWindowErrorProvider(w.win));
      w.emit('error', { error: own, message: 'own', ...location });
      const crash = requests[0]?.report.crash as CrashJson;
      expect(crash.exception.frames.map((f) => f.data?.member)).toEqual(['real']);
      expect(requests[0]?.report.description).not.toContain('main.js');
    });

    it('applies the event location to the outermost error only, never to its cause', () => {
      const outer = new Error('outer');
      outer.stack = 'Error: outer\n    at real (https://app.test/real.js:1:1)';
      const cause = new Error('cause');
      cause.stack = undefined;
      (outer as { cause?: unknown }).cause = cause;
      const w = fakeWindow();
      const requests = started(createWindowErrorProvider(w.win));
      w.emit('error', { error: outer, message: 'outer', ...location });
      const crash = requests[0]?.report.crash as CrashJson;
      // no location borrowed from the event: the cause carries only its own marker (a signed link needs a location)
      expect(crash.exception.cause?.frames.map((f) => f.data?.member)).toEqual(['cause']);
      expect(crash.exception.cause?.frames.some((f) => f.trace.includes('app.test'))).toBe(false);
    });

    it('without a filename the thrown value alone describes it (no invented location)', () => {
      const w = fakeWindow();
      const requests = started(createWindowErrorProvider(w.win));
      w.emit('error', { error: 'bare', message: 'bare', filename: '', lineno: 0, colno: 0 });
      expect(requests[0]?.report.description).toBeUndefined();
      const crash = requests[0]?.report.crash as CrashJson;
      expect(crash.exception.frames.map((f) => f.data?.member)).toEqual(['bare']); // the marker, not a made-up position
    });
  });

  it('uses String(value) and no description for a non-Error thrown value', () => {
    const w = fakeWindow();
    const requests = started(createWindowErrorProvider(w.win));
    w.emit('error', { error: 'just a string' });
    expect(requests[0]?.report.summary).toBe('just a string');
    expect(requests[0]?.report.description).toBeUndefined();
  });

  it('falls back to the error name, and omits the description, when message/stack are absent', () => {
    const w = fakeWindow();
    const requests = started(createWindowErrorProvider(w.win));
    const err = new TypeError('');
    err.stack = undefined;
    w.emit('error', { error: err });
    expect(requests[0]?.report.summary).toBe('TypeError');
    expect(requests[0]?.report.description).toBeUndefined();
  });

  it('deregisters on stop (no report after stop)', () => {
    const w = fakeWindow();
    const provider = createWindowErrorProvider(w.win);
    const requests = started(provider);
    provider.stop();
    expect(w.count('error')).toBe(0);
    w.emit('error', { error: new Error('late') });
    expect(requests).toHaveLength(0);
  });

  it('defaults to the global window', () => {
    const w = fakeWindow();
    vi.stubGlobal('window', w.win);
    const provider = createWindowErrorProvider();
    provider.start(dummyClient, () => {});
    expect(w.count('error')).toBe(1);
    provider.stop();
    expect(w.count('error')).toBe(0);
  });
});

describe('createUnhandledRejectionProvider', () => {
  it('registers on the window unhandledrejection event', () => {
    const w = fakeWindow();
    started(createUnhandledRejectionProvider(w.win));
    expect(w.count('unhandledrejection')).toBe(1);
  });

  it('has the stable provider name', () => {
    expect(createUnhandledRejectionProvider(fakeWindow().win).name).toBe(
      'browser-unhandled-rejection',
    );
  });

  describe('a value with no message and no name gets an informative, stable summary (never empty, never its contents)', () => {
    const summaryOf = (reason: unknown): string | undefined => {
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', { reason });
      return requests[0]?.report.summary;
    };

    it('an Error with an empty message and name: its class', () => {
      const reason = new RangeError('');
      reason.name = '';
      expect(summaryOf(reason)).toBe('RangeError');
    });

    it('a Firefox XPCOM Exception: its NS_ERROR_* name, else class + nsresult; never its toString (which names the script)', () => {
      expect(summaryOf(nsNotInitialized({ message: '' }))).toBe('NS_ERROR_NOT_INITIALIZED');
      const nameless = nsNotInitialized({ name: '', message: '' });
      expect(summaryOf(nameless)).toBe('Exception 0xc1f30001');
      expect(summaryOf(nsNotInitialized({ name: '', message: '' }))).toBe(summaryOf(nameless));
      expect(String(nameless)).toContain('JS frame ::'); // what Firefox's own rendering would have leaked
      expect(summaryOf(nameless)).not.toContain('JS frame');
    });

    it('an empty object: its class, not "Object: {}"', () => {
      expect(summaryOf({})).toBe('Object');
    });
  });

  it('reports an error (mechanism unhandledrejection) with summary + stack from event.reason', () => {
    const w = fakeWindow();
    const requests = started(createUnhandledRejectionProvider(w.win));
    const reason = new Error('rejected');
    reason.stack = 'Error: rejected\n    at f (https://app.test/a.js:1:2)'; // V8 dialect
    w.emit('unhandledrejection', { reason });
    const req = requests[0] as ReportingRequest;
    expect(req.source).toEqual({ type: 'error', mechanism: 'unhandledrejection' });
    expect(req.report.type).toBe('error');
    expect(req.report.summary).toBe('rejected');
    expect(req.report.description).toBe('    at f (https://app.test/a.js:1:2)');
    expect((req.report.crash as CrashJson | undefined)?.exception.frames[0]?.trace).toBe(
      'at f (https://app.test/a.js:1:2)',
    ); // SC3
  });

  // A rejection whose reason is a primitive has no stack and no event to borrow a location from; it must still report, summarised by value.
  it.each([
    ['a string', 'Object Not Found Matching Id:2', 'String', 'Object Not Found Matching Id:2'],
    ['a number', 404, 'Number', '404'],
    ['a boolean', false, 'Boolean', 'false'],
    ['null', null, 'Null', 'null'],
    ['undefined', undefined, 'Undefined', 'undefined'],
  ])('reports %s as a rejection reason, located by a marker frame', (_label, reason, name, text) => {
    const w = fakeWindow();
    const requests = started(createUnhandledRejectionProvider(w.win));
    w.emit('unhandledrejection', { reason });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.report.summary).toBe(text);
    const crash = requests[0]?.report.crash as CrashJson;
    expect(crash.exception.name).toBe(name);
    expect(crash.exception.frames.map((f) => f.data?.member)).toEqual([text]);
  });

  describe('session context for a rejection that nothing located (batch 4)', () => {
    type Listener = (stage: string, event: unknown) => void;
    const fakeNetwork = () => {
      const listeners = new Set<Listener>();
      return {
        source: {
          onAny: (l: Listener) => {
            listeners.add(l);
            return () => listeners.delete(l);
          },
        } as unknown as Parameters<typeof createUnhandledRejectionProvider>[3],
        emit: (stage: string, event: unknown) => {
          for (const l of listeners) l(stage, event);
        },
        size: () => listeners.size,
      };
    };
    const pageWindow = () => {
      const w = fakeWindow();
      Object.assign(w.win, {
        location: {
          origin: 'https://app.test',
          href: 'https://app.test/checkout?token=secret',
          pathname: '/checkout',
          hash: '',
        },
        navigator: { onLine: false },
        performance: {
          now: () => 1,
          getEntriesByType: () => [
            {
              name: 'https://cdn.vendor.example/w.js?k=SECRET',
              initiatorType: 'script',
              transferSize: 5,
              responseEnd: 1,
            },
          ],
        },
      });
      return w;
    };

    it('a string rejection carries the page, connectivity, script hosts, recent failures and a structural label', () => {
      const w = pageWindow();
      const net = fakeNetwork();
      const requests = started(
        createUnhandledRejectionProvider(w.win, undefined, undefined, net.source),
      );
      net.emit('error', { url: 'https://api.app.test/pay', method: 'POST', type: 'error' });
      w.emit('unhandledrejection', { reason: 'Object Not Found Matching Id:2' });
      const request = requests[0] as ReportingRequest;
      const description = request.report.description ?? '';
      expect(description).toContain('Rejected with a value of type string');
      expect(description).toContain('Page: https://app.test/checkout');
      expect(description).toContain('Online: false');
      expect(description).toContain('api.app.test');
      expect(description).toContain('cdn.vendor.example');
      expect(description).not.toContain('SECRET');
      expect(description).not.toContain('token=secret');
      expect(request.report.labels).toEqual(['rejection.reason:string']);
    });

    it('works without network capture (still says what was rejected)', () => {
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', { reason: { code: 7 } });
      expect(requests[0]?.report.description).toContain('Rejected with a value of type object');
      expect(requests[0]?.report.labels).toEqual(['rejection.reason:object']);
    });

    it('a located reason gets neither the context nor a label', () => {
      const w = pageWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      const reason = new Error('located');
      reason.stack = 'Error: located\n    at f (https://app.test/a.js:1:2)';
      w.emit('unhandledrejection', { reason });
      expect(requests[0]?.report.description).toBe('    at f (https://app.test/a.js:1:2)');
      expect(requests[0]?.report.labels).toEqual([]);
    });

    it('subscribes to the network only while started', () => {
      const w = fakeWindow();
      const net = fakeNetwork();
      const provider = createUnhandledRejectionProvider(w.win, undefined, undefined, net.source);
      expect(net.size()).toBe(0);
      provider.start({} as never, () => undefined);
      expect(net.size()).toBe(1);
      provider.stop();
      expect(net.size()).toBe(0);
    });

    it('an Event rejection is labelled `event` and still gets the context', () => {
      const w = pageWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', {
        reason: { [Symbol.toStringTag]: 'ProgressEvent', type: 'error' },
      });
      expect(requests[0]?.report.labels).toEqual(['rejection.reason:event']);
      expect(requests[0]?.report.description).toContain('Page: https://app.test/checkout');
    });
  });

  describe('a rejection whose reason is an Event', () => {
    const eventLike = (tag: string, fields: Record<string, unknown>) => ({
      [Symbol.toStringTag]: tag,
      ...fields,
    });

    it('an ErrorEvent is unwrapped to its thrown error', () => {
      const thrown = new Error('inside the event');
      thrown.stack = 'Error: inside the event\n    at worker (https://app.test/w.js:2:3)';
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', {
        reason: eventLike('ErrorEvent', { error: thrown, message: 'm' }),
      });
      expect(requests[0]?.report.summary).toBe('inside the event');
      const crash = requests[0]?.report.crash as CrashJson;
      expect(crash.exception.frames.map((f) => f.data?.member)).toEqual(['worker']);
    });

    it('an ErrorEvent with no error is located by its filename:lineno:colno', () => {
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', {
        reason: eventLike('ErrorEvent', {
          error: null,
          message: 'Uncaught boom',
          filename: 'https://app.test/w.js',
          lineno: 7,
          colno: 9,
        }),
      });
      expect(requests[0]?.report.summary).toBe('Uncaught boom');
      expect(requests[0]?.report.description).toContain('w.js:7:9');
      const crash = requests[0]?.report.crash as CrashJson;
      expect(crash.exception.frames[0]?.data).toMatchObject({ line: 7, column: 9 });
    });

    it('a bare ErrorEvent (no error, no filename) is described by its message, not labelled cross-origin', () => {
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', {
        reason: eventLike('ErrorEvent', { error: null, message: 'bare ee', filename: '' }),
      });
      expect(requests[0]?.report.summary).toBe('ErrorEvent: bare ee');
      const crash = requests[0]?.report.crash as CrashJson;
      expect(crash.exception.frames.map((f) => f.trace)).not.toContain('at <cross-origin script>');
      expect(crash.exception.frames[0]?.data?.member).toBe('bare ee');
    });

    it('any other Event says what it was and what it fired on, never its URL', () => {
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', {
        reason: eventLike('ProgressEvent', {
          type: 'error',
          target: { tagName: 'IMG', src: 'https://cdn.test/a.png?token=SECRET' },
        }),
      });
      expect(requests[0]?.report.summary).toBe('ProgressEvent: error on <img>');
      const crash = requests[0]?.report.crash as CrashJson;
      expect(crash.exception.name).toBe('ProgressEvent');
      expect(JSON.stringify(requests[0])).not.toContain('SECRET');
    });

    it('an Event with no target is described by its type alone', () => {
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', { reason: eventLike('Event', { type: 'abort' }) });
      expect(requests[0]?.report.summary).toBe('Event: abort');
    });

    it('a CustomEvent carrying the real reason in detail.reason is unwrapped (extensions do this)', () => {
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', {
        reason: eventLike('CustomEvent', { type: 'x', detail: { reason: 'the real reason' } }),
      });
      expect(requests[0]?.report.summary).toBe('the real reason');
    });

    it('unwraps only ONCE, and only a CustomEvent: nesting and a plain Event with a detail are described as Events', () => {
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      const inner = eventLike('CustomEvent', { type: 'y', detail: { reason: 'deep' } });
      w.emit('unhandledrejection', {
        reason: eventLike('CustomEvent', { type: 'x', detail: { reason: inner } }),
      });
      w.emit('unhandledrejection', {
        reason: eventLike('Event', { type: 'plain', detail: { reason: 'not unwrapped' } }),
      });
      expect(requests.map((r) => r.report.summary)).toEqual(['CustomEvent: y', 'Event: plain']);
    });

    it('an unwrapped reason that is itself an ErrorEvent is treated as one', () => {
      const thrown = new Error('wrapped error');
      thrown.stack = 'Error: wrapped error\n    at inner (https://app.test/i.js:1:1)';
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', {
        reason: eventLike('CustomEvent', {
          type: 'x',
          detail: { reason: eventLike('ErrorEvent', { error: thrown, message: 'm' }) },
        }),
      });
      expect(requests[0]?.report.summary).toBe('wrapped error');
    });

    it('a forged ErrorEvent whose fields throw still files a report (the field reads cannot lose it)', () => {
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', {
        reason: {
          [Symbol.toStringTag]: 'ErrorEvent',
          filename: 'a.js',
          get message(): string {
            throw new Error('hostile');
          },
        },
      });
      expect(requests).toHaveLength(1);
    });

    it('labels what was REPORTED: a CustomEvent wrapping a string is a string reason, not an event', () => {
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', {
        reason: eventLike('CustomEvent', { type: 'x', detail: { reason: 'wrapped text' } }),
      });
      expect(requests[0]?.report.summary).toBe('wrapped text');
      expect(requests[0]?.report.labels).toEqual(['rejection.reason:string']);
    });

    it('names a missing type or an empty target tag by what is actually there', () => {
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', { reason: eventLike('Event', { target: { tagName: 'IMG' } }) });
      w.emit('unhandledrejection', {
        reason: eventLike('Event', { type: 'abort', target: { tagName: '' } }),
      });
      expect(requests.map((r) => r.report.summary)).toEqual(['Event: on <img>', 'Event: abort']);
    });

    it('a CustomEvent without detail.reason is described as an Event', () => {
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', { reason: eventLike('CustomEvent', { type: 'x', detail: 5 }) });
      expect(requests[0]?.report.summary).toBe('CustomEvent: x');
    });

    it('survives a reason whose very tag cannot be read (a revoked proxy)', () => {
      const revoked = Proxy.revocable({}, {});
      revoked.revoke();
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', { reason: revoked.proxy });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.report.summary).not.toMatch(/^Event/); // not mistaken for an Event
    });

    it('survives an Event whose fields throw', () => {
      const hostile = {
        [Symbol.toStringTag]: 'Event',
        get type(): string {
          throw new Error('hostile');
        },
      };
      const w = fakeWindow();
      const requests = started(createUnhandledRejectionProvider(w.win));
      w.emit('unhandledrejection', { reason: hostile });
      expect(requests).toHaveLength(1);
    });
  });

  it('handles a non-Error rejection reason', () => {
    const w = fakeWindow();
    const requests = started(createUnhandledRejectionProvider(w.win));
    w.emit('unhandledrejection', { reason: { code: 42 } });
    expect(requests[0]?.report.summary).toBe('Object: {"code":42}');
    expect(requests[0]?.report.description).toContain('Rejected with a value of type object');
    // A rejected non-Error still gets a usable crash document.
    expect(requests[0]?.report.crash).toMatchObject({
      handled: false,
      exception: { name: 'Object', reason: '{"code":42}' },
    });
  });

  it('defaults to the global window', () => {
    const w = fakeWindow();
    vi.stubGlobal('window', w.win);
    const provider = createUnhandledRejectionProvider();
    provider.start(dummyClient, () => {});
    expect(w.count('unhandledrejection')).toBe(1);
    provider.stop();
    expect(w.count('unhandledrejection')).toBe(0);
  });
});

describe('async origin (a stackless platform rejection reported WITH its call site)', () => {
  // A DOMException from an async media task: an Error, with no stack at all (BGSVIEWER-14).
  const stacklessError = (): Error => {
    const e = new Error('The element has no supported sources');
    e.name = 'NotSupportedError';
    Object.defineProperty(e, 'stack', { value: undefined });
    return e;
  };

  // A recorder over a fake realm whose `play()` rejects with `reason`; returns the reason after it passed through the wrapper.
  async function located(reason: Error) {
    class Media {
      tagName = 'VIDEO';
      id = 'hero';
      networkState = 3;
      readyState = 0;
      play(): Promise<void> {
        return Promise.reject(reason);
      }
    }
    const recorder = installAsyncOrigins({
      global: { HTMLMediaElement: Media, Promise, Error },
      rows: [{ iface: 'HTMLMediaElement', methods: ['play'], mode: 'always', why: 'test' }],
    });
    const origins = createAsyncOriginReporting(recorder, parseStack);
    function startPlayback(): Promise<void> {
      return new Media().play();
    }
    await startPlayback().catch(() => undefined);
    return { origins, recorder };
  }

  it('puts the call-site frames in crash.json and the description, marked origin: call, with the target', async () => {
    const reason = stacklessError();
    const { origins, recorder } = await located(reason);
    const w = fakeWindow();
    const requests = started(createUnhandledRejectionProvider(w.win, origins));
    w.emit('unhandledrejection', { reason });
    const req = requests[0] as ReportingRequest;
    const frames = (req.report.crash as CrashJson).exception.frames;
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((f) => f.origin === 'call')).toBe(true);
    expect(frames.some((f) => f.trace.includes('startPlayback'))).toBe(true);
    expect(req.report.summary).toBe('The element has no supported sources');
    expect(req.report.description).toContain('startPlayback');
    expect(req.report.description).toContain(
      'Target: <video id="hero"> networkState=3 readyState=0',
    );
    recorder.stop();
  });

  it('a STRING rejection the hook located: the description says "Rejected at:", never "cannot be named", even when the event promise is a derived one', () => {
    const fake = { Promise, Error };
    const recorder = installRejectionOrigins({ global: fake });
    const origins = createAsyncOriginReporting(
      recorder as NonNullable<typeof recorder>,
      parseStack,
    );
    function rejectsWithAString(): Promise<never> {
      return fake.Promise.reject('Object Not Found Matching Id:2');
    }
    const derived = rejectsWithAString().then((value) => value);
    derived.catch(() => undefined);
    const w = fakeWindow();
    const requests = started(createUnhandledRejectionProvider(w.win, origins));
    w.emit('unhandledrejection', {
      reason: 'Object Not Found Matching Id:2',
      promise: derived,
    });
    const report = (requests[0] as ReportingRequest).report;
    expect(report.description).toContain('Rejected at:');
    expect(report.description).toContain('rejectsWithAString');
    expect(report.description).not.toContain('cannot be named');
    expect(
      (report.crash as CrashJson).exception.frames.some(
        (f) => f.origin === 'call' && f.trace.includes('rejectsWithAString'),
      ),
    ).toBe(true);
    recorder?.stop();
  });

  it('treats a header-only stack (Chromium async DOMException) as stackless: the description still names the call site and the target', async () => {
    const reason = stacklessError();
    Object.defineProperty(reason, 'stack', {
      value: 'NotSupportedError: The element has no supported sources',
    });
    const { origins, recorder } = await located(reason);
    const w = fakeWindow();
    const requests = started(createUnhandledRejectionProvider(w.win, origins));
    w.emit('unhandledrejection', { reason });
    const req = requests[0] as ReportingRequest;
    expect(req.report.description).toContain('startPlayback');
    expect(req.report.description).toContain('Target: <video id="hero">');
    recorder.stop();
  });

  it('does the same for an error that reached the window error event (a React root with no boundary)', async () => {
    const reason = stacklessError();
    const { origins, recorder } = await located(reason);
    const w = fakeWindow();
    const requests = started(createWindowErrorProvider(w.win, origins));
    w.emit('error', { error: reason, message: 'x', filename: '', lineno: 0, colno: 0 });
    const req = requests[0] as ReportingRequest;
    const frames = (req.report.crash as CrashJson).exception.frames;
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((f) => f.origin === 'call')).toBe(true);
    expect(req.report.description).toContain('Target: <video');
    recorder.stop();
  });

  it('also describes a NON-Error reason (a DOMException from another realm is not instanceof Error) by its recorded call site', async () => {
    const reason = { name: 'NotSupportedError', message: 'cross-realm' }; // no stack, not an Error
    class Media {
      tagName = 'VIDEO';
      id = 'hero';
      play(): Promise<unknown> {
        return Promise.reject(reason);
      }
    }
    const recorder = installAsyncOrigins({
      global: { HTMLMediaElement: Media, Promise, Error },
      rows: [{ iface: 'HTMLMediaElement', methods: ['play'], mode: 'always', why: 'test' }],
    });
    const origins = createAsyncOriginReporting(recorder, parseStack);
    function startPlayback(): Promise<unknown> {
      return new Media().play();
    }
    await startPlayback().catch(() => undefined);
    const w = fakeWindow();
    const requests = started(createUnhandledRejectionProvider(w.win, origins));
    w.emit('unhandledrejection', { reason });
    const req = requests[0] as ReportingRequest;
    expect(req.report.description).toContain('startPlayback');
    expect(req.report.description).toContain('Target: <video id="hero">');
    // The grouping signature comes from crash.json: no frames there means every occurrence is its own issue.
    const frames = (req.report.crash as CrashJson).exception.frames;
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((f) => f.origin === 'call')).toBe(true);
    expect(frames[0]?.trace).toContain('startPlayback');
    recorder.stop();
  });

  it('also describes a FUNCTION reason (the recorder keys by any object-like reason)', async () => {
    const reason = () => undefined; // a function is an object for the recorder (it keys by any object-like reason)
    class Media {
      tagName = 'VIDEO';
      id = 'hero';
      play(): Promise<unknown> {
        return Promise.reject(reason);
      }
    }
    const recorder = installAsyncOrigins({
      global: { HTMLMediaElement: Media, Promise, Error },
      rows: [{ iface: 'HTMLMediaElement', methods: ['play'], mode: 'always', why: 'test' }],
    });
    const origins = createAsyncOriginReporting(recorder, parseStack);
    function startPlayback(): Promise<unknown> {
      return new Media().play();
    }
    await startPlayback().catch(() => undefined);
    const w = fakeWindow();
    const requests = started(createUnhandledRejectionProvider(w.win, origins));
    w.emit('unhandledrejection', { reason });
    expect((requests[0] as ReportingRequest).report.description).toContain('startPlayback');
    recorder.stop();
  });

  it('uses event.promise when the recorder could attach no reaction (fallback mode keys the origin by promise)', async () => {
    const reason = stacklessError();
    class Media {
      tagName = 'VIDEO';
      id = 'hero';
      play(): Promise<void> {
        return Promise.reject(reason);
      }
    }
    const recorder = installAsyncOrigins({
      global: { HTMLMediaElement: Media, Promise, Error },
      rows: [{ iface: 'HTMLMediaElement', methods: ['play'], mode: 'always', why: 'test' }],
      cleanThen: null, // no pristine then anywhere: no reaction, the origin is keyed by the promise
    });
    const origins = createAsyncOriginReporting(recorder, parseStack);
    function startPlayback(): Promise<void> {
      return new Media().play();
    }
    const promise = startPlayback();
    promise.catch(() => undefined);
    const w = fakeWindow();
    const requests = started(createUnhandledRejectionProvider(w.win, origins));
    w.emit('unhandledrejection', { reason, promise });
    const req = requests[0] as ReportingRequest;
    const frames = (req.report.crash as CrashJson).exception.frames;
    expect(frames.some((f) => f.trace.includes('startPlayback'))).toBe(true);
    expect(req.report.description).toContain('startPlayback');
    recorder.stop();
  });

  it('arms the recorder when a stackless rejection arrives that nobody could locate', () => {
    const arm = vi.fn();
    const origins = createAsyncOriginReporting(
      {
        originOf: () => undefined,
        originOfPromise: () => undefined,
        adoptPromise: () => undefined,
        arm,
        installed: [],
        stop: () => undefined,
      },
      parseStack,
    );
    const w = fakeWindow();
    started(createUnhandledRejectionProvider(w.win, origins));
    w.emit('unhandledrejection', { reason: stacklessError() });
    expect(arm).toHaveBeenCalled(); // idempotent in the recorder; the description and the crash JSON both enrich
  });

  it('still arms for a rejected NON-Error object (describeError asks the recorder about it, and the enricher arms)', () => {
    const arm = vi.fn();
    const origins = createAsyncOriginReporting(
      {
        originOf: () => undefined,
        originOfPromise: () => undefined,
        adoptPromise: () => undefined,
        arm,
        installed: [],
        stop: () => undefined,
      },
      parseStack,
    );
    const w = fakeWindow();
    started(createUnhandledRejectionProvider(w.win, origins));
    w.emit('unhandledrejection', { reason: { name: 'NotSupportedError' } });
    expect(arm).toHaveBeenCalled();
  });

  it('arms for the window error event too (a React root with no boundary never raises unhandledrejection)', () => {
    const arm = vi.fn();
    const origins = createAsyncOriginReporting(
      {
        originOf: () => undefined,
        originOfPromise: () => undefined,
        adoptPromise: () => undefined,
        arm,
        installed: [],
        stop: () => undefined,
      },
      parseStack,
    );
    const w = fakeWindow();
    started(createWindowErrorProvider(w.win, origins));
    w.emit('error', { error: stacklessError(), message: 'x', filename: '', lineno: 0, colno: 0 });
    expect(arm).toHaveBeenCalled();
  });

  it.each([
    ['an object', {}],
    ['a number', 42],
  ])('reports a rejection whose stack is %s', (_l, stack) => {
    const w = fakeWindow();
    const requests = started(createUnhandledRejectionProvider(w.win));
    const err = new Error('boom');
    Object.defineProperty(err, 'stack', { value: stack });
    w.emit('unhandledrejection', { reason: err });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.report.summary).toBe('boom');
  });

  it('treats a rejection Error from another realm (an iframe) as an Error: its stack ships', () => {
    const w = fakeWindow();
    const requests = started(createUnhandledRejectionProvider(w.win));
    w.emit('unhandledrejection', {
      reason: foreignError(
        'from an iframe',
        'TypeError: from an iframe\n    at widget (https://app.test/w.js:3:9)',
      ),
    });
    expect(requests[0]?.report.summary).toBe('from an iframe');
    expect(requests[0]?.report.description).toContain('widget');
    const crash = requests[0]?.report.crash as CrashJson;
    expect(crash.exception.name).toBe('TypeError');
    expect(crash.exception.frames.map((f) => f.data?.member)).toEqual(['widget']);
  });

  it('still reports a rejection Error whose name and message getters throw', () => {
    const w = fakeWindow();
    const requests = started(createUnhandledRejectionProvider(w.win));
    w.emit('unhandledrejection', { reason: hostileError() });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.report.summary).toBe('Error'); // its class: a summary is never empty;
  });

  it('lists the members of an unhandled AggregateError as `Suppressed:` lines (Promise.any)', () => {
    const member = new Error('member one');
    member.stack = 'Error: member one\n    at job (/app/job.js:2:2)';
    const agg = new AggregateError([member, 'plain'], 'All promises were rejected');
    agg.stack = 'AggregateError: All promises were rejected\n    at any (/app/any.js:1:1)';
    const w = fakeWindow();
    const requests = started(createUnhandledRejectionProvider(w.win));
    w.emit('unhandledrejection', { reason: agg });
    const description = requests[0]?.report.description ?? '';
    expect(description).toContain('at any (/app/any.js:1:1)');
    expect(description).toContain('Suppressed: Error: member one\n    at job (/app/job.js:2:2)');
    expect(description).toContain('Suppressed: plain');
  });

  it('reports exactly as before when no origin support is given, or the reason is unknown to it', () => {
    const w = fakeWindow();
    const plain = started(createUnhandledRejectionProvider(w.win));
    w.emit('unhandledrejection', { reason: stacklessError() });
    expect(plain[0]?.report.description).toContain('Rejected with an error that carries no stack');
    expect(plain[0]?.report.labels).toEqual([]); // an Error needs no structural label
    // No call site is known, so only the message-named marker locates it (and it is not an `origin: 'call'` frame).
    expect(
      (plain[0]?.report.crash as CrashJson).exception.frames.map((f) => [f.data?.member, f.origin]),
    ).toEqual([['The element has no supported sources', undefined]]);
    const w2 = fakeWindow();
    const unknown = started(
      createUnhandledRejectionProvider(
        w2.win,
        createAsyncOriginReporting(
          {
            originOf: () => undefined,
            originOfPromise: () => undefined,
            adoptPromise: () => undefined,
            arm: () => undefined,
            installed: [],
            stop: () => undefined,
          },
          parseStack,
        ),
      ),
    );
    w2.emit('unhandledrejection', { reason: stacklessError() });
    expect(unknown[0]?.report.description).toContain(
      'Rejected with an error that carries no stack',
    );
  });

  it('leaves a rejection that has its own stack alone', async () => {
    const own = new Error('thrown');
    own.stack = 'Error: thrown\n    at f (https://app.test/a.js:1:2)';
    const { origins, recorder } = await located(own);
    const w = fakeWindow();
    const requests = started(createUnhandledRejectionProvider(w.win, origins));
    w.emit('unhandledrejection', { reason: own });
    expect((requests[0]?.report.crash as CrashJson).exception.frames[0]?.origin).toBeUndefined();
    expect(requests[0]?.report.description).toBe('    at f (https://app.test/a.js:1:2)');
    recorder.stop();
  });
});

describe('a failed dynamic import', () => {
  // Safari (and Chrome, for this error) ships no stack for it; Node would give the test's own.
  const stackless = (message: string): TypeError => {
    const error = new TypeError(message);
    error.stack = undefined;
    return error;
  };

  function reportOf(reason: unknown) {
    const w = fakeWindow();
    const requests = started(createUnhandledRejectionProvider(w.win));
    w.emit('unhandledrejection', { reason });
    return requests[0]?.report as unknown as { description?: string; crash?: CrashJson };
  }

  it('names the module, and carries a frame, when the message names it (Chrome)', () => {
    const report = reportOf(
      stackless(
        'Failed to fetch dynamically imported module: https://app.example.com/chunk-LAZY.js',
      ),
    );
    expect(report.crash?.exception.frames).toHaveLength(1);
    expect(report.crash?.exception.frames[0]?.trace).toContain('chunk-LAZY.js');
    expect(report.description).toContain('Failed module: https://app.example.com/chunk-LAZY.js');
  });

  it('still gets one fixed frame when Safari names nothing, so occurrences group', () => {
    const report = reportOf(stackless('Importing a module script failed.'));
    expect(report.crash?.exception.frames).toHaveLength(1);
    expect(report.crash?.exception.frames[0]?.trace).toContain('<unknown module>');
    expect(report.description).toContain('Failed module: unknown');
  });
});

describe('early replay containment (#253)', () => {
  it('an early event whose fields throw does not lose the valid events after it', () => {
    const w = fakeWindow();
    const early = bufferEarlyWindowErrors(w.win);
    const hostile = {
      get error(): unknown {
        throw new Error('getter bomb');
      },
    };
    w.emit('error', hostile);
    w.emit('error', { error: new Error('after the bomb') });
    const requests = started(
      createWindowErrorProvider(
        w.win,
        undefined,
        undefined,
        { start: () => undefined, stop: () => undefined, owns: () => false, size: () => 0 },
        early,
      ),
    );
    expect(requests.map((r) => r.report.summary)).toEqual(['after the bomb']);
    early.release();
  });
});

describe('early replay for the rejection provider (#253)', () => {
  it('replays a rejection raised before the provider started, once, in order', () => {
    const w = fakeWindow();
    const early = bufferEarlyWindowErrors(w.win);
    w.emit('unhandledrejection', { reason: new Error('first') });
    w.emit('error', { error: new Error('not mine') });
    w.emit('unhandledrejection', { reason: new Error('second') });
    const requests: ReportingRequest[] = [];
    createUnhandledRejectionProvider(w.win, undefined, early).start(dummyClient, (r) =>
      requests.push(r),
    );
    expect(requests.map((r) => r.report.summary)).toEqual(['first', 'second']);
    early.release();
  });
});

describe('createUnhandledRejectionProvider: rejectionhandled', () => {
  const rejection = (promise: unknown, reason: unknown = new Error('boom')) =>
    ({ promise, reason, type: 'unhandledrejection' }) as unknown as PromiseRejectionEvent;
  const handledEvent = (promise: unknown) => ({ promise, type: 'rejectionhandled' });

  it('listens for rejectionhandled only when a sink is given, and removes it on stop', () => {
    const none = fakeWindow();
    createUnhandledRejectionProvider(none.win).start(dummyClient, () => true);
    expect(none.count('rejectionhandled')).toBe(0);

    const w = fakeWindow();
    const provider = createUnhandledRejectionProvider(
      w.win,
      undefined,
      undefined,
      undefined,
      createLate(() => {}),
    );
    provider.start(dummyClient, () => true);
    expect(w.count('rejectionhandled')).toBe(1);
    provider.stop();
    expect(w.count('rejectionhandled')).toBe(0);
  });

  it('records a breadcrumb when a reported rejection is handled later, and the report is untouched', () => {
    const w = fakeWindow();
    let t = 100;
    const crumbs: unknown[] = [];
    const requests: ReportingRequest[] = [];
    createUnhandledRejectionProvider(
      w.win,
      undefined,
      undefined,
      undefined,
      createLate(
        (c) => crumbs.push(c),
        () => t,
      ),
    ).start(dummyClient, (r) => requests.push(r));
    const promise = Promise.resolve();
    w.emit('unhandledrejection', rejection(promise));
    expect(requests).toHaveLength(1);
    t = 400;
    w.emit('rejectionhandled', handledEvent(promise));
    expect(requests).toHaveLength(1);
    expect(crumbs).toEqual([
      {
        type: 'error',
        category: 'unhandledrejection.handled',
        message: 'A rejection that had been flagged unhandled was handled late',
        level: 'info',
        data: { delayMs: 300 },
      },
    ]);
  });

  it('says nothing for a promise it never reported, or twice for one', () => {
    const w = fakeWindow();
    const crumbs: unknown[] = [];
    createUnhandledRejectionProvider(
      w.win,
      undefined,
      undefined,
      undefined,
      createLate((c) => crumbs.push(c)),
    ).start(dummyClient, () => true);
    const promise = Promise.resolve();
    w.emit('rejectionhandled', handledEvent(promise));
    w.emit('unhandledrejection', rejection(promise));
    w.emit('rejectionhandled', handledEvent(promise));
    w.emit('rejectionhandled', handledEvent(promise));
    expect(crumbs).toHaveLength(1);
  });

  it('does not remember a report the client dropped', () => {
    const w = fakeWindow();
    const crumbs: unknown[] = [];
    createUnhandledRejectionProvider(
      w.win,
      undefined,
      undefined,
      undefined,
      createLate((c) => crumbs.push(c)),
    ).start(dummyClient, () => false);
    const promise = Promise.resolve();
    w.emit('unhandledrejection', rejection(promise));
    w.emit('rejectionhandled', handledEvent(promise));
    expect(crumbs).toEqual([]);
  });

  it('forgets on stop', () => {
    const w = fakeWindow();
    const crumbs: unknown[] = [];
    const provider = createUnhandledRejectionProvider(
      w.win,
      undefined,
      undefined,
      undefined,
      createLate((c) => crumbs.push(c)),
    );
    provider.start(dummyClient, () => true);
    const promise = Promise.resolve();
    w.emit('unhandledrejection', rejection(promise));
    provider.stop();
    provider.start(dummyClient, () => true);
    w.emit('rejectionhandled', handledEvent(promise));
    expect(crumbs).toEqual([]);
  });

  it('never throws into the page when the sink or the event is hostile', () => {
    const w = fakeWindow();
    createUnhandledRejectionProvider(
      w.win,
      undefined,
      undefined,
      undefined,
      createLate(() => {
        throw new Error('sink');
      }),
    ).start(dummyClient, () => true);
    const promise = Promise.resolve();
    w.emit('unhandledrejection', rejection(promise));
    expect(() => w.emit('rejectionhandled', handledEvent(promise))).not.toThrow();
    const hostile = {
      get promise() {
        throw new Error('hostile');
      },
    };
    expect(() => w.emit('rejectionhandled', hostile)).not.toThrow();
  });

  it('remembers a rejection replayed from the early buffer', () => {
    const w = fakeWindow();
    const early = bufferEarlyWindowErrors(w.win);
    const promise = Promise.resolve();
    w.emit('unhandledrejection', rejection(promise));
    const crumbs: unknown[] = [];
    createUnhandledRejectionProvider(
      w.win,
      undefined,
      early,
      undefined,
      createLate((c) => crumbs.push(c)),
    ).start(dummyClient, () => true);
    w.emit('rejectionhandled', handledEvent(promise));
    expect(crumbs).toHaveLength(1);
  });

  it('does not report a rejection the page already caught before the providers started', () => {
    const w = fakeWindow();
    const early = bufferEarlyWindowErrors(w.win);
    const caught = Promise.resolve();
    const still = Promise.resolve();
    w.emit('unhandledrejection', rejection(caught, new Error('caught early')));
    w.emit('unhandledrejection', rejection(still, new Error('still unhandled')));
    w.emit('rejectionhandled', handledEvent(caught));
    const requests: ReportingRequest[] = [];
    const crumbs: unknown[] = [];
    createUnhandledRejectionProvider(
      w.win,
      undefined,
      early,
      undefined,
      createLate((c) => crumbs.push(c)),
    ).start(dummyClient, (r) => requests.push(r));
    expect(requests.map((r) => r.report.summary)).toEqual(['still unhandled']);
    // and the early catch is not told again later as a breadcrumb
    w.emit('rejectionhandled', handledEvent(caught));
    expect(crumbs).toEqual([]);
  });

  it('drops an early-caught rejection (no breadcrumb is owed for it)', () => {
    const w = fakeWindow();
    const early = bufferEarlyWindowErrors(w.win);
    const caught = Promise.resolve();
    w.emit('unhandledrejection', rejection(caught));
    w.emit('rejectionhandled', handledEvent(caught));
    const requests = started(
      createUnhandledRejectionProvider(
        w.win,
        undefined,
        early,
        undefined,
        createLate(() => {}),
      ),
    );
    expect(requests).toEqual([]);
  });

  it('ignores a buffered rejectionhandled that carries no promise, and one that throws', () => {
    const w = fakeWindow();
    const early = bufferEarlyWindowErrors(w.win);
    w.emit('unhandledrejection', rejection(Promise.resolve()));
    w.emit('rejectionhandled', { promise: undefined });
    w.emit('rejectionhandled', { promise: null });
    w.emit('rejectionhandled', {
      get promise() {
        throw new Error('hostile');
      },
    });
    const requests = started(
      createUnhandledRejectionProvider(
        w.win,
        undefined,
        early,
        undefined,
        createLate(() => {}),
      ),
    );
    expect(requests).toHaveLength(1);
  });

  it('one hostile buffered rejectionhandled does not cost the valid ones after it', () => {
    const w = fakeWindow();
    const early = bufferEarlyWindowErrors(w.win);
    const caught = Promise.resolve();
    w.emit('unhandledrejection', rejection(caught, new Error('caught early')));
    w.emit('rejectionhandled', {
      get promise(): never {
        throw new Error('hostile');
      },
    });
    w.emit('rejectionhandled', handledEvent(caught));
    const requests = started(
      createUnhandledRejectionProvider(
        w.win,
        undefined,
        early,
        undefined,
        createLate(() => {}),
      ),
    );
    expect(requests).toEqual([]);
  });

  it('still reports a replayed rejection whose promise getter throws', () => {
    const w = fakeWindow();
    const early = bufferEarlyWindowErrors(w.win);
    w.emit('unhandledrejection', {
      reason: new Error('hostile promise'),
      get promise(): never {
        throw new Error('hostile');
      },
    });
    const requests = started(
      createUnhandledRejectionProvider(
        w.win,
        undefined,
        early,
        undefined,
        createLate(() => {}),
      ),
    );
    expect(requests.map((r) => r.report.summary)).toEqual(['hostile promise']);
  });

  describe('a hostile promise getter with async-origin reporting on', () => {
    const originsSpy = () => {
      const adopted: unknown[] = [];
      const origins = createAsyncOriginReporting(
        {
          originOf: () => undefined,
          originOfPromise: () => undefined,
          adoptPromise: (_reason: unknown, promise: unknown) => {
            adopted.push(promise);
          },
          arm: () => undefined,
          installed: [],
          stop: () => undefined,
        },
        parseStack,
      );
      return { origins, adopted };
    };
    const hostile = (reads: { n: number }) => ({
      reason: new Error('hostile promise'),
      get promise(): never {
        reads.n += 1;
        throw new Error('hostile');
      },
    });

    it('still reports the live rejection, reading the getter once', () => {
      const w = fakeWindow();
      const { origins, adopted } = originsSpy();
      const reads = { n: 0 };
      const requests = started(
        createUnhandledRejectionProvider(
          w.win,
          origins,
          undefined,
          undefined,
          createLate(() => {}),
        ),
      );
      w.emit('unhandledrejection', hostile(reads));
      expect(requests.map((r) => r.report.summary)).toEqual(['hostile promise']);
      expect(adopted).toEqual([undefined]);
      expect(reads.n).toBe(1);
    });

    it('still reports the replayed rejection', () => {
      const w = fakeWindow();
      const early = bufferEarlyWindowErrors(w.win);
      const { origins } = originsSpy();
      w.emit('unhandledrejection', hostile({ n: 0 }));
      const requests = started(
        createUnhandledRejectionProvider(
          w.win,
          origins,
          early,
          undefined,
          createLate(() => {}),
        ),
      );
      expect(requests.map((r) => r.report.summary)).toEqual(['hostile promise']);
    });

    it('hands the promise it read to the origins and to the late registry', () => {
      const w = fakeWindow();
      const { origins, adopted } = originsSpy();
      const crumbs: unknown[] = [];
      createUnhandledRejectionProvider(
        w.win,
        origins,
        undefined,
        undefined,
        createLate((c) => crumbs.push(c)),
      ).start(dummyClient, () => true);
      const promise = Promise.resolve();
      w.emit('unhandledrejection', rejection(promise));
      expect(adopted).toEqual([promise]);
      w.emit('rejectionhandled', handledEvent(promise));
      expect(crumbs).toHaveLength(1);
    });
  });

  it('forgets what it caught early once the replay is done', () => {
    const w = fakeWindow();
    const early = bufferEarlyWindowErrors(w.win);
    const promise = Promise.resolve();
    w.emit('rejectionhandled', handledEvent(promise));
    const late = createLate(() => {})(w.win, early) as NonNullable<
      ReturnType<ReturnType<typeof createLate>>
    >;
    const event = rejection(promise) as unknown as Event;
    late.start();
    expect(late.shouldReplay(event)).toBe(false);
    late.replayDone();
    expect(late.shouldReplay(event)).toBe(true);
    late.stop();
  });

  it('forgets the early catches on stop even without a replayDone', () => {
    const w = fakeWindow();
    const early = bufferEarlyWindowErrors(w.win);
    const promise = Promise.resolve();
    w.emit('rejectionhandled', handledEvent(promise));
    const late = createLate(() => {})(w.win, early) as NonNullable<
      ReturnType<ReturnType<typeof createLate>>
    >;
    late.start();
    late.stop();
    expect(late.shouldReplay(rejection(promise) as unknown as Event)).toBe(true);
  });

  it('steps aside on a zone.js page: no rejectionhandled listener, no breadcrumb', () => {
    const w = fakeWindow();
    (w.win as unknown as { Zone: object }).Zone = function Zone() {};
    const crumbs: unknown[] = [];
    const provider = createUnhandledRejectionProvider(
      w.win,
      undefined,
      undefined,
      undefined,
      createLate((c) => crumbs.push(c)),
    );
    provider.start(dummyClient, () => true);
    expect(w.count('rejectionhandled')).toBe(0);
    const promise = Promise.resolve();
    w.emit('unhandledrejection', rejection(promise));
    w.emit('rejectionhandled', handledEvent(promise));
    expect(crumbs).toEqual([]);
    provider.stop();
  });
});
