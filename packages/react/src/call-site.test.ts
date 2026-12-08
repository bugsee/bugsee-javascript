import type { Bugsee } from '@bugsee/browser';
import {
  buildCrashJson,
  createClient,
  parseV8Stack,
  type ReportingRequest,
  setCarrierClient,
  setCarrierPendingLaunch,
} from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BugseeErrorBoundary } from './error-boundary';
import { createBugseeErrorHandlers } from './handlers';
import { reportReactError, reportRouteError } from './report';

function fakeClient() {
  const logException = vi.fn(
    (_error: unknown, _options?: { callSiteStack?: string; extraDescription?: string }) =>
      Promise.resolve({ ok: true }),
  );
  return { client: { logException } as unknown as Bugsee, logException };
}
const SDK_FRAME =
  /at (?:\S+\.)?(report\w*|handle|bugsee\w*|componentDidCatch|handleError|neverThrow|runWithClient) /;
function expectApplicationFrame(stack: string | undefined): void {
  expect(stack).toContain('applicationCode');
  expect(stack).not.toMatch(SDK_FRAME);
}

describe('the call site of a value with no stack, through every React entry', () => {
  it('reportReactError / reportRouteError', () => {
    const a = fakeClient();
    function applicationCode(): void {
      reportReactError('boom', { getClient: () => a.client });
    }
    applicationCode();
    expectApplicationFrame(a.logException.mock.calls[0]?.[1]?.callSiteStack);
    const b = fakeClient();
    function applicationCode2(): void {
      reportRouteError('route boom', { getClient: () => b.client });
    }
    applicationCode2();
    expect(b.logException.mock.calls[0]?.[1]?.callSiteStack).toContain('applicationCode2');
    expect(b.logException.mock.calls[0]?.[1]?.callSiteStack).not.toMatch(SDK_FRAME);
  });

  it('the React 19 root handlers and the error boundary', () => {
    const a = fakeClient();
    const handlers = createBugseeErrorHandlers({ getClient: () => a.client });
    function applicationCode(): void {
      handlers.onUncaughtError('thrown string', { componentStack: '\n    in Page' } as never);
    }
    applicationCode();
    expectApplicationFrame(a.logException.mock.calls[0]?.[1]?.callSiteStack);
    const b = fakeClient();
    const boundary = new BugseeErrorBoundary({ children: null, getClient: () => b.client });
    function applicationCode3(): void {
      boundary.componentDidCatch(
        'thrown string' as never,
        { componentStack: '\n    in Page' } as never,
      );
    }
    applicationCode3();
    expect(b.logException.mock.calls[0]?.[1]?.callSiteStack).toContain('applicationCode3');
    expect(b.logException.mock.calls[0]?.[1]?.callSiteStack).not.toMatch(SDK_FRAME);
  });

  it('names the component stack in the description of a value that cannot carry a cause', () => {
    const a = fakeClient();
    reportReactError('plain string', {
      getClient: () => a.client,
      componentStack: '\n    at Checkout',
    });
    expect(a.logException.mock.calls[0]?.[1]?.extraDescription).toBe(
      'React component stack:\n    at Checkout',
    );
    const b = fakeClient();
    reportReactError(new Error('real'), {
      getClient: () => b.client,
      componentStack: '\n    at X',
    });
    expect(b.logException.mock.calls[0]?.[1]?.extraDescription).toBeUndefined(); // an Error takes the display-only link
    const c = fakeClient();
    reportReactError('plain', { getClient: () => c.client, componentStack: '' });
    expect(c.logException.mock.calls[0]?.[1]?.extraDescription).toBeUndefined();
  });

  it('links the component stack to an error-like from another realm', () => {
    const a = fakeClient();
    const foreign = { message: 'm', stack: 'Error: m\n    at f (a.js:1:1)', name: 'Error' };
    reportReactError(foreign, { getClient: () => a.client, componentStack: '\n    at Page' });
    expect(Object.hasOwn(foreign, 'cause')).toBe(false); // nothing written into it
    const link = buildCrashJson(foreign, { parseStack: parseV8Stack }).exception.cause;
    expect(link?.reason).toContain('at Page');
    expect(link?.display_only).toBe(true);
  });
});

// Round 18 (a surviving mutant: `error instanceof Error ? undefined : ...` passed every test above, which report only non-Errors). An
// Error whose stack was STRIPPED is located by the application's call site too, through a REAL client: its message-keyed marker leads,
// and the application's frame follows (never the SDK's). HELD across a launch in flight: by the time it is delivered (from a timer) the
// application's frames are gone, so only the call site reportReactError took at once can locate it.
describe('a stack-stripped Error, through a real client', () => {
  afterEach(() => {
    setCarrierPendingLaunch(undefined);
    setCarrierClient(undefined);
  });

  it('reportReactError, held for a launch in flight: the application call site follows the marker', async () => {
    const report = vi.fn(async (_request: ReportingRequest) => ({ ok: true as const }));
    const client = createClient({
      triggerPipeline: { report } as never,
      scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    });
    let finish!: () => void;
    setCarrierPendingLaunch(
      new Promise<void>((resolve) => {
        finish = () => {
          setCarrierClient(client);
          resolve();
        };
      }),
    );
    const error = new Error('stripped');
    error.stack = 'Error: stripped'; // no frames of its own
    function applicationCodeStripped(): void {
      reportReactError(error);
    }
    applicationCodeStripped();
    finish();
    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
    const crash = report.mock.calls[0]?.[0].report.crash as {
      exception: { frames: Array<{ trace: string; data?: { member?: string } }> };
    };
    const [marker, caller] = crash.exception.frames;
    expect(marker?.trace).toBe('at stripped (<unknown>)');
    expect(caller?.data?.member).toBe('applicationCodeStripped');
  });
});
