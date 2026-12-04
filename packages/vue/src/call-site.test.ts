import type { Bugsee } from '@bugsee/browser';
import { describe, expect, it, vi } from 'vitest';
import { installBugseeErrorHandler, reportVueError, type VueAppLike } from './error';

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

describe('the call site of a value with no stack, through the Vue entries', () => {
  it('reportVueError and the installed app.config.errorHandler', () => {
    const a = fakeClient();
    function applicationCode(): void {
      reportVueError('boom', { getClient: () => a.client });
    }
    applicationCode();
    expectApplicationFrame(a.logException.mock.calls[0]?.[1]?.callSiteStack);
    const b = fakeClient();
    const app: VueAppLike = { config: {} };
    installBugseeErrorHandler(app, { getClient: () => b.client });
    function applicationCode2(): void {
      (app.config.errorHandler as (e: unknown, i: unknown, n: string) => void)(
        'boom',
        null,
        'setup',
      );
    }
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    applicationCode2();
    quiet.mockRestore();
    expect(b.logException.mock.calls[0]?.[1]?.callSiteStack).toContain('applicationCode2');
    expect(b.logException.mock.calls[0]?.[1]?.callSiteStack).not.toMatch(SDK_FRAME);
  });
});
