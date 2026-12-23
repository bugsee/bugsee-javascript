import { createWindowErrorProvider } from '@bugsee/browser';
import {
  type CrashJson,
  createClient,
  type ReportingRequest,
  type TriggerPipeline,
} from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { createAngularErrorHandler } from './error';

// The same fault must classify the same whether zone.js routes it to Angular's `ErrorHandler` or it escapes to `window.onerror`
// (BWD-51 vs BWD-54): the worker signs `crash.json` `handled` plus the exception, and neither may depend on the route taken.

const fault = (): Error => new Error('Socket server did not execute the callback'); // one line: both throws share their frames

function harness() {
  const report = vi.fn<TriggerPipeline['report']>(async () => ({ ok: true }));
  const listeners = new Set<(event: Event) => void>();
  const client = createClient({
    triggerPipeline: { report } as TriggerPipeline,
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
  });
  client.addDetectionProvider(
    createWindowErrorProvider({
      addEventListener: (_type, listener) => void listeners.add(listener),
      removeEventListener: (_type, listener) => void listeners.delete(listener),
    }),
  );
  client.launch();
  expect(listeners.size).toBe(1); // the window `error` listener is wired
  const handler = createAngularErrorHandler({
    getClient: () => client as never,
    observeZoneRejections: false,
  });
  const sent = (): ReportingRequest[] =>
    report.mock.calls.map((call) => call[0] as ReportingRequest);
  return {
    viaErrorHandler: (error: unknown) => handler.handleError(error),
    viaWindowError: (error: Error) => {
      for (const listener of listeners) {
        listener({
          error,
          message: error.message,
          filename: '',
          lineno: 0,
          colno: 0,
        } as unknown as Event);
      }
    },
    sent,
  };
}

describe('Angular ErrorHandler vs window.onerror: one fault, one classification', () => {
  it('both are unhandled and carry the same exception (the worker`s signature inputs)', () => {
    const h = harness();
    h.viaErrorHandler(fault());
    h.viaWindowError(fault());
    const [viaHandler, viaWindow] = h.sent();
    expect(h.sent()).toHaveLength(2);
    const crashes = [viaHandler, viaWindow].map((request) => request?.report.crash as CrashJson);
    expect(crashes[0]?.handled).toBe(false);
    expect(crashes[1]?.handled).toBe(false);
    expect(crashes[0]?.exception.name).toBe(crashes[1]?.exception.name);
    expect(crashes[0]?.exception.reason).toBe(crashes[1]?.exception.reason);
    expect(crashes[0]?.exception.frames[0]).toEqual(crashes[1]?.exception.frames[0]); // the top frame: where the fault was thrown
    expect(crashes[0]?.exception.frames.length).toBeGreaterThan(0);
    // the only difference is the label saying which seam saw it
    expect(viaHandler?.source.mechanism).toBe('angular.error_handler');
    expect(viaWindow?.source.mechanism).toBe('uncaught');
  });

  it('the label never says handled: the report is an error carrying handled: false, not a handled one', () => {
    const h = harness();
    h.viaErrorHandler(fault());
    const request = h.sent()[0];
    expect(request?.source).toEqual({ type: 'error', mechanism: 'angular.error_handler' });
    expect((request?.report.crash as CrashJson).handled).toBe(false);
  });
});
