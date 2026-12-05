import type { Bugsee } from '@bugsee/browser';
import { describe, expect, it, vi } from 'vitest';
import { handleErrorWithBugsee, reportSvelteError } from './error';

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

describe('the call site of a value with no stack, through the Svelte entries', () => {
  it('reportSvelteError and the handleError hook', () => {
    const a = fakeClient();
    function applicationCode(): void {
      reportSvelteError('boom', { getClient: () => a.client });
    }
    applicationCode();
    expectApplicationFrame(a.logException.mock.calls[0]?.[1]?.callSiteStack);
    const b = fakeClient();
    const hook = handleErrorWithBugsee(undefined, { getClient: () => b.client });
    function applicationCode2(): void {
      hook({ error: 'boom' });
    }
    applicationCode2();
    expect(b.logException.mock.calls[0]?.[1]?.callSiteStack).toContain('applicationCode2');
    expect(b.logException.mock.calls[0]?.[1]?.callSiteStack).not.toMatch(SDK_FRAME);
  });
});
