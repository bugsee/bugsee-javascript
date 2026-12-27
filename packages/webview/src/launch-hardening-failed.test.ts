import { getCarrier } from '@bugsee/core';
import { afterEach, describe, expect, it } from 'vitest';
import { type BugseeWebViewLaunchOptions, launchWithSeams } from './launch';

// #878: what the page is left with after a launch that threw, and which `launch()` from `onError` is a repeat.

type Client = ReturnType<typeof launchWithSeams>;

const clients: Array<{ stop(): Promise<unknown>; endBlackout(): void }> = [];
afterEach(async () => {
  await Promise.all(
    clients.splice(0).map((c) => {
      c.endBlackout();
      return c.stop();
    }),
  );
});

const inertScheduler = { setInterval: () => 0 as never, clearInterval: () => {} };
const options = (extra: Record<string, unknown> = {}): BugseeWebViewLaunchOptions =>
  ({
    scheduler: inertScheduler,
    captureNetwork: false,
    carrier: {},
    ...extra,
  }) as unknown as BugseeWebViewLaunchOptions;

/** A page with one field native must mask and one frame no script reports for, plus the native sink. */
const page = () => {
  const rect = (top: number) => () => ({ top, left: top + 1, bottom: top + 2, right: top + 3 });
  const field = { getBoundingClientRect: rect(10) };
  const frame = { contentWindow: { stand: 'in' }, getBoundingClientRect: rect(50) };
  const posted: string[] = [];
  const global = { BugseeBridge: { post: (raw: string) => void posted.push(raw) } };
  return {
    posted,
    seams: {
      global,
      document: {
        querySelectorAll: (selector: string) =>
          selector === '.bugsee-hide' ? [field] : selector === 'iframe' ? [frame] : [],
        addEventListener: () => {},
        removeEventListener: () => {},
        body: {},
      },
      window: { addEventListener: () => {}, removeEventListener: () => {} },
    },
    pull: (): unknown => {
      const answer = (
        global as unknown as { __bugsee_bridge: { snapshot(): string | null } }
      ).__bugsee_bridge.snapshot();
      return answer === null ? null : (JSON.parse(answer) as unknown);
    },
  };
};
const FIELD = { type: 'hidden', top: 10, left: 11, bottom: 12, right: 13 };
const FRAME = { type: 'hidden', top: 50, left: 51, bottom: 52, right: 53 };

/** Make the launch over `carrier` throw once, from a read of the page-writable carrier. */
const throwingOnce = (carrier: object): void => {
  let thrown = false;
  Object.defineProperty(getCarrier(carrier), 'client', {
    configurable: true,
    get() {
      if (thrown) return undefined;
      thrown = true;
      throw new Error('broken');
    },
    set() {},
  });
};

describe('after a launch of the document threw, stop() leaves the whole view masked (#878)', () => {
  it('failed host launch, page launch, page stop', async () => {
    const native = page();
    const carrier = {};
    throwingOnce(carrier);
    expect(() => launchWithSeams('host', options({ ...native.seams, carrier }))).toThrow('broken');
    expect(native.pull()).toBeNull();
    const second = launchWithSeams('page', options({ ...native.seams }));
    await expect(second.stop()).resolves.toBe(true);
    expect(native.pull()).toBeNull(); // not [] ("nothing to mask")
  });

  it("the host's successful retry masks by field while it runs", async () => {
    const native = page();
    const carrier = {};
    throwingOnce(carrier);
    expect(() => launchWithSeams('host', options({ ...native.seams, carrier }))).toThrow();
    const retry = launchWithSeams('host', options({ ...native.seams }));
    expect(native.pull()).toEqual([FIELD]);
    await retry.stop();
    expect(native.pull()).toBeNull();
  });

  it('a document where nothing threw answers [] after stop(), as before', async () => {
    const native = page();
    await launchWithSeams('host', options({ ...native.seams })).stop();
    expect(native.pull()).toEqual([]);
  });
});

describe('maskSilentFrames holds for the document (#878)', () => {
  it('a later explicit false does not switch it off, after a stop() either', async () => {
    const native = page();
    await launchWithSeams('host', options({ ...native.seams, maskSilentFrames: true })).stop();
    clients.push(launchWithSeams('page', options({ ...native.seams, maskSilentFrames: false })));
    expect(native.pull()).toEqual([FIELD, FRAME]);
  });

  it('is recorded from a launch that was itself a repeat', async () => {
    const native = page();
    const carrier = {};
    const first = launchWithSeams('host', options({ ...native.seams, carrier }));
    expect(native.pull()).toEqual([FIELD]);
    launchWithSeams('again', options({ ...native.seams, carrier, maskSilentFrames: true }));
    await first.stop();
    clients.push(launchWithSeams('next', options({ ...native.seams })));
    expect(native.pull()).toEqual([FIELD, FRAME]);
  });
});

describe('launch() from onError, once launch() has returned (#878)', () => {
  it('a host that stops and launches again there gets a new live session', async () => {
    const native = page();
    let next: Client | undefined;
    const first: Client = launchWithSeams(
      'host',
      options({
        ...native.seams,
        onError: () => {
          if (next === undefined) {
            void first.stop();
            next = launchWithSeams('again', options({ ...native.seams }));
          }
        },
      }),
    );
    expect(next).toBeUndefined();
    first.setReportHandler(5 as never); // reported through onError, after the launch
    const second = next as unknown as Client;
    clients.push(second);
    expect(second.isLaunched()).toBe(true);
    expect(native.posted.filter((raw) => raw.includes('"k":"hello"'))).toHaveLength(2);
    expect(native.pull()).toEqual([FIELD]);
    await expect(second.stop()).resolves.toBe(true); // the live client, not a repeat's
  });
});
