import { afterEach, describe, expect, it } from 'vitest';
import { bridgeSettled } from './support/browser-harness';

// The browser waiters hand `bridgeSettled` to `page.waitForFunction`, which runs it in the page. Round 17: the old waiter
// (`__E2E__?.state !== 'running'`) was already true before the scenario set the bridge, so the wait returned at once.
const page = globalThis as { __E2E__?: unknown };

describe('bridgeSettled (the browser waiters’ condition)', () => {
  afterEach(() => {
    delete page.__E2E__;
  });

  it('is NOT settled before the scenario has set the bridge', () => {
    expect(bridgeSettled()).toBe(false);
  });

  it('is NOT settled while the scenario is running', () => {
    page.__E2E__ = { state: 'running', sdkErrors: [] };
    expect(bridgeSettled()).toBe(false);
  });

  it.each(['done', 'failed'])('is settled once the bridge is %s', (state) => {
    page.__E2E__ = { state, sdkErrors: [] };
    expect(bridgeSettled()).toBe(true);
  });

  it('is self-contained, so Playwright can run its source in the page', () => {
    // waitForFunction serialises the function; a reference to a module binding would not exist in the page.
    const inPage = new Function(`return (${bridgeSettled.toString()})();`) as () => boolean;
    expect(inPage()).toBe(false);
    page.__E2E__ = { state: 'done', sdkErrors: [] };
    expect(inPage()).toBe(true);
  });
});
