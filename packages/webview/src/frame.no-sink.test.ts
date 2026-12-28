import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchFrameWithSeams } from './frame';

// Native may take its `BugseeFrame` listener away (a WebView whose frames send too much) and keep baking `capture` into the frame
// script: the next document has the option and no object. Masking must not notice, and nothing may be reported or thrown.

const secureEl = { getBoundingClientRect: () => ({ top: 1, left: 2, bottom: 3, right: 4 }) };
const fakeDoc = () => ({
  querySelectorAll: (sel: string) => (sel.includes('password') ? [secureEl] : []) as never,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  body: {},
});

beforeEach(() => vi.useFakeTimers({ now: 1_000 }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function run(capture: { transport: 'android' } | undefined) {
  const fetched = vi.fn(async () => new Response('ok'));
  vi.stubGlobal('fetch', fetched);
  const postMessage = vi.fn();
  const errors: unknown[] = [];
  const w: Record<string, unknown> = {
    top: { other: true },
    parent: { postMessage },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  w.self = w;
  const frame = launchFrameWithSeams({
    window: w,
    document: fakeDoc(),
    onError: (e) => errors.push(e),
    ...(capture ? { capture } : {}),
  });
  const patched = globalThis.fetch !== fetched;
  await (await globalThis.fetch('https://example.test/a')).text();
  await vi.advanceTimersByTimeAsync(20_000);
  // `n` is a random id of each composer.
  const posted = JSON.stringify(postMessage.mock.calls).replace(/"n":"[^"]*"/g, '"n":"*"');
  const result = { active: frame.active, capturing: frame.capturing, patched, errors, posted };
  frame.stop();
  return result;
}

describe('the frame script given `capture` in a document with no `BugseeFrame` object', () => {
  it('masks exactly as without `capture`, launches and fetches without an error', async () => {
    expect((globalThis as { BugseeFrame?: unknown }).BugseeFrame).toBeUndefined();
    const plain = await run(undefined);
    const withCapture = await run({ transport: 'android' });
    expect(plain.posted).toContain('__bugsee');
    expect(withCapture.posted).toBe(plain.posted);
    expect(withCapture.active).toBe(true);
    expect(withCapture.errors).toEqual([]);
    // As built: capture still starts and patches `fetch`, with nowhere to send.
    expect(withCapture.capturing).toBe(true);
    expect(withCapture.patched).toBe(true);
    expect(plain.patched).toBe(false);
  });
});
