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

describe('the frame script with a `BugseeFrame` that throws, wired as `launch` wires it', () => {
  it('a report dropped because the handler is running does not use up the one of the sink', async () => {
    const postMessage = vi.fn(() => {
      throw new Error('listener gone');
    });
    vi.stubGlobal('BugseeFrame', { postMessage });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok')),
    );
    const w: Record<string, unknown> = {
      top: { other: true },
      parent: { postMessage: vi.fn() },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    w.self = w;
    const told: string[] = [];
    let inside: Promise<unknown> | undefined;
    let postedInside = 0;
    const onError = (error: unknown): void => {
      told.push((error as Error).message);
      if (inside === undefined) {
        inside = globalThis.fetch('https://example.test/inside');
        postedInside = postMessage.mock.calls.length;
      }
    };
    const launch = () =>
      launchFrameWithSeams({
        window: w,
        document: fakeDoc(),
        capture: { transport: 'android' },
        onError,
      });
    const frame = launch();
    launch(); // an unrelated report: the repeat launch is told to the same handler
    // The row of the request made from inside the handler was posted while the handler ran.
    expect(postedInside).toBe(1);
    expect(told).toEqual([expect.stringContaining('called more than once')]);
    await inside;
    await vi.advanceTimersByTimeAsync(1000);
    await (await globalThis.fetch('https://example.test/later')).text();
    await vi.advanceTimersByTimeAsync(1000);
    expect(postMessage.mock.calls.length).toBeGreaterThan(2);
    expect(told.slice(1)).toEqual(['listener gone']);
    frame.stop();
  });
});
