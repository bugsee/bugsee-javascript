import type { Bugsee } from '@bugsee/browser';
import { describe, expect, it, vi } from 'vitest';
import { BugseeErrorHandler, createAngularErrorHandler, reportAngularError } from './error';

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

describe('the call site of a value with no stack, through the Angular entries', () => {
  it('reportAngularError, createAngularErrorHandler and BugseeErrorHandler', () => {
    const a = fakeClient();
    function applicationCode(): void {
      reportAngularError('boom', { getClient: () => a.client });
    }
    applicationCode();
    expectApplicationFrame(a.logException.mock.calls[0]?.[1]?.callSiteStack);
    const b = fakeClient();
    const handler = createAngularErrorHandler({ getClient: () => b.client });
    function applicationCode2(): void {
      handler.handleError('boom');
    }
    applicationCode2();
    expect(b.logException.mock.calls[0]?.[1]?.callSiteStack).toContain('applicationCode2');
    expect(b.logException.mock.calls[0]?.[1]?.callSiteStack).not.toMatch(SDK_FRAME);
  });

  it('the parameterless BugseeErrorHandler class reaches the carrier client with the application frame', async () => {
    const a = fakeClient();
    const { setCarrierClient } = await import('@bugsee/core');
    setCarrierClient(a.client as never, globalThis as unknown as object);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const handler = new BugseeErrorHandler();
      function applicationCode3(): void {
        handler.handleError('boom');
      }
      applicationCode3();
    } finally {
      quiet.mockRestore();
      setCarrierClient(undefined, globalThis as unknown as object);
    }
    expect(a.logException.mock.calls[0]?.[1]?.callSiteStack).toContain('applicationCode3');
    expect(a.logException.mock.calls[0]?.[1]?.callSiteStack).not.toMatch(SDK_FRAME);
  });
});
