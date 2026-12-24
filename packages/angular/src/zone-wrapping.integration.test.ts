// Imported FIRST (and only for its side effect): puts REAL zone.js 0.16 into its wrapping mode for this file. zone.js patches globals
// (`Promise`, `setTimeout`); vitest runs each test file in its own worker (`isolate` is on by default, set nowhere here), so the patch
// does not leak into any other suite.
import './zone-wrapping-flag';
import 'zone.js/node';
import { NgZone } from '@angular/core';
import {
  COMMON_OPTION_DEFINITIONS,
  type CrashJson,
  createClient,
  type ReportingRequest,
  resolveLaunchOptions,
  type TriggerPipeline,
} from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { createAngularErrorHandler } from './error';

// A rejection driven through a REAL Angular `NgZone` on REAL zone.js, in the wrapping mode (the flag is set above, before zone.js loads).
// This is how Angular wires it: NgZone's `onHandleError` emits `onError`, which the app's `ErrorHandler` subscribes to.

interface ZoneGlobal {
  current: {
    fork(spec: {
      name: string;
      onHandleError: (
        delegate: unknown,
        current: unknown,
        target: unknown,
        error: unknown,
      ) => boolean;
    }): { run(fn: () => void): void };
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 100)); // zone.js drains microtasks; reports are synchronous after that

function harness(options: Record<string, unknown> = {}) {
  const report = vi.fn<TriggerPipeline['report']>(async () => ({ ok: true }));
  const client = createClient({
    triggerPipeline: { report } as TriggerPipeline,
    launchOptions: resolveLaunchOptions(options, COMMON_OPTION_DEFINITIONS, () => {}).options,
    scheduler: { setInterval: () => 'h', clearInterval: () => {} },
  });
  client.launch();
  const handler = createAngularErrorHandler({
    getClient: () => client as never,
    observeZoneRejections: false,
  });
  const ngZone = new NgZone({});
  const subscription = ngZone.onError.subscribe((error: unknown) => handler.handleError(error));
  return {
    ngZone,
    done: () => subscription.unsubscribe(),
    sent: (): ReportingRequest[] => report.mock.calls.map((call) => call[0] as ReportingRequest),
  };
}
const crashOf = (request: ReportingRequest | undefined) => request?.report.crash as CrashJson;

describe('real zone.js (wrapping mode) + real NgZone', () => {
  it('the environment is what the test claims: zone.js is patched and wraps', async () => {
    const Zone = (globalThis as unknown as { Zone?: ZoneGlobal }).Zone;
    expect(Zone).toBeDefined();
    const seen: unknown[] = [];
    const zone = (Zone as ZoneGlobal).current.fork({
      name: 'probe',
      onHandleError: (_d, _c, _t, error) => {
        seen.push(error);
        return false;
      },
    });
    zone.run(() => void Promise.reject(new Error('probe')));
    await settle();
    const wrapper = seen[0] as { rejection?: unknown; promise?: unknown; zone?: unknown };
    expect(wrapper.rejection).toBeInstanceOf(Error);
    expect(wrapper.promise).toBeDefined();
    expect(wrapper.zone).toBeDefined();
  });

  it('an in-zone rejection is filed ONCE as unhandledrejection, unhandled by default', async () => {
    const h = harness();
    h.ngZone.run(() => void Promise.reject(new Error('in-zone rejection')));
    await settle();
    h.done();
    expect(h.sent()).toHaveLength(1);
    const request = h.sent()[0];
    expect(request?.source).toEqual({ type: 'error', mechanism: 'unhandledrejection' });
    expect(crashOf(request).handled).toBe(false);
    // the INNER reason, not zone.js's wrapper ('Uncaught (in promise): Error: ...')
    expect(crashOf(request).exception.reason).toBe('in-zone rejection');
    expect(JSON.stringify(request)).not.toContain('Uncaught (in promise)');
  });

  it('reportUnhandledRejectionsAsHandled makes it handled', async () => {
    const h = harness({ reportUnhandledRejectionsAsHandled: true });
    h.ngZone.run(() => void Promise.reject(new Error('in-zone handled')));
    await settle();
    h.done();
    expect(h.sent()).toHaveLength(1);
    expect(h.sent()[0]?.source.mechanism).toBe('unhandledrejection');
    expect(crashOf(h.sent()[0]).handled).toBe(true);
  });

  it('a primitive in-zone reason is reported once too', async () => {
    const h = harness();
    h.ngZone.run(() => void Promise.reject('plain string reason'));
    await settle();
    h.done();
    expect(h.sent()).toHaveLength(1);
    expect(h.sent()[0]?.source.mechanism).toBe('unhandledrejection');
    expect(JSON.stringify(h.sent()[0])).toContain('plain string reason');
    expect(JSON.stringify(h.sent()[0])).not.toContain('Uncaught (in promise)');
  });

  it('an in-zone SYNC throw stays angular.error_handler, unaffected by the option', async () => {
    const h = harness({ reportUnhandledRejectionsAsHandled: true });
    h.ngZone.run(() => {
      setTimeout(() => {
        throw new Error('in-zone sync');
      });
    });
    await settle();
    h.done();
    expect(h.sent()).toHaveLength(1);
    expect(h.sent()[0]?.source.mechanism).toBe('angular.error_handler');
    expect(crashOf(h.sent()[0]).handled).toBe(false);
  });
});
