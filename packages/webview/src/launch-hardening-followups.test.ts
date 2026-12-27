import { contributeServiceManifest, getCarrier } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type BugseeWebViewLaunchOptions, launchWithSeams } from './launch';

// #878: what is left of the page-reachable surface of launch() after #859, none of it on the nonce path.

const clients: Array<{ stop(): Promise<unknown> }> = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
});

const inertScheduler = { setInterval: () => 0 as never, clearInterval: () => {} };
const options = (extra: Record<string, unknown> = {}): BugseeWebViewLaunchOptions =>
  ({
    global: {},
    scheduler: inertScheduler,
    captureNetwork: false,
    carrier: {},
    ...extra,
  }) as unknown as BugseeWebViewLaunchOptions;

describe('the repeat-launch client is built without walking Object.prototype (#878)', () => {
  it('a setter a page planted under a method name neither receives the method nor removes it', () => {
    const fake = { global: {}, carrier: {} };
    clients.push(launchWithSeams('tok', options(fake)));
    const received: unknown[] = [];
    Object.defineProperty(Object.prototype, 'log', {
      configurable: true,
      set(value: unknown) {
        received.push(value);
      },
    });
    let repeat: Record<string, unknown>;
    try {
      repeat = launchWithSeams('tok', options(fake)) as unknown as Record<string, unknown>;
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>).log;
    }
    expect(received).toEqual([]);
    expect(Object.hasOwn(repeat, 'log')).toBe(true);
  });
});

describe('the live half of the repeat-launch client (#878)', () => {
  it('forwards through to the launched client, to the last method of the list', () => {
    const fake = { global: {}, carrier: {} };
    const first = launchWithSeams('tok', options({ ...fake, captureLogs: false }));
    clients.push(first);
    const repeat = launchWithSeams('tok', options(fake));
    repeat.setAttribute('k', 'v');
    expect(first.getAttribute('k')).toBe('v');
    expect(repeat.getHostLaunchOptions()).toEqual(first.getHostLaunchOptions()); // the last name
    expect(Object.keys(first.getHostLaunchOptions())).not.toHaveLength(0);
  });
});

const arrayIteratorProto = (): { next: () => unknown } =>
  Object.getPrototypeOf([][Symbol.iterator]()) as { next: () => unknown };

/** Make the array iterator yield one extra value (once per exhausted iterator), as a page that patched `next` would. */
const injectingIterator = (extra: unknown): (() => void) => {
  const proto = arrayIteratorProto();
  const original = proto.next;
  const done = new WeakSet<object>();
  proto.next = function (this: object, ...args: unknown[]): unknown {
    const result = Reflect.apply(original, this, args) as { done: boolean; value?: unknown };
    if (result.done && !done.has(this)) {
      done.add(this);
      return { done: false, value: extra };
    }
    return result;
  };
  return () => {
    proto.next = original;
  };
};

describe('a repeat launch() under a page that patched the array iterator (#878)', () => {
  it('the live half is built from the fixed method list: an injected name never becomes a method of the restricted client', () => {
    const fake = { global: {}, carrier: {} };
    const first = launchWithSeams('tok', options(fake));
    clients.push(first);
    // The page plants a FUNCTION on Object.prototype under a name that is not a client method, and has the iterator yield that name: a loop that trusted the
    // iterator would publish `repeat.pwn`, whose call reads `target.pwn` (the inherited page function) with the LIVE client as `this`.
    const thisSeen: unknown[] = [];
    Object.defineProperty(Object.prototype, 'pwn', {
      configurable: true,
      writable: true,
      value(this: unknown) {
        thisSeen.push(this);
      },
    });
    const restore = injectingIterator('pwn');
    let repeat: Record<string, unknown>;
    try {
      repeat = launchWithSeams('tok', options(fake)) as unknown as Record<string, unknown>;
    } finally {
      restore();
    }
    try {
      expect(Object.hasOwn(repeat, 'pwn')).toBe(false);
      expect(typeof repeat.isLaunched).toBe('function');
      expect((repeat.isLaunched as () => boolean)()).toBe(true);
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>).pwn;
    }
    expect(thisSeen).toEqual([]);
  });
});

describe('the carrier facade resolves by token identity, not through a page-patchable includes (#878)', () => {
  it('a forged token is refused even when Array.prototype.includes answers true', () => {
    const carrier = {} as { __BUGSEE__?: Record<string, { client?: Record<string, unknown> }> };
    clients.push(launchWithSeams('tok', options({ carrier })));
    const exposed = Object.values(carrier.__BUGSEE__ ?? {})[0]?.client as {
      getService: (token: unknown) => unknown;
    };
    const original = Array.prototype.includes;
    Array.prototype.includes = () => true;
    try {
      expect(exposed.getService({ name: 'filters' })).toBeUndefined();
    } finally {
      Array.prototype.includes = original;
    }
  });
});

const nativeSide = () => {
  const posted: string[] = [];
  const global = { BugseeBridge: { post: (raw: string) => void posted.push(raw) } };
  return { global, posted };
};

/** Make the launch over `carrier` throw once, from a read of the page-writable carrier, after running `before`. */
const throwingOnce = (carrier: object, before: () => void = () => {}): void => {
  let ran = false;
  Object.defineProperty(getCarrier(carrier), 'client', {
    configurable: true,
    get() {
      if (ran) return undefined;
      ran = true;
      before();
      throw new Error('broken launch');
    },
    set() {},
  });
};

describe('a launch() that throws releases its hold (#878)', () => {
  it('the next launch() starts', () => {
    const native = nativeSide();
    const carrier = {};
    throwingOnce(carrier);
    expect(() => launchWithSeams('tok', options({ global: native.global, carrier }))).toThrow(
      'broken launch',
    );
    const next = launchWithSeams('tok', options({ global: native.global, carrier: {} }));
    clients.push(next);
    expect(next.isLaunched()).toBe(true);
    expect(native.posted.filter((raw) => raw.includes('"k":"hello"'))).toHaveLength(1);
  });
});

describe('no page code that runs DURING a launch can open a second one (#878)', () => {
  const hellos = (posted: string[]): number =>
    posted.filter((raw) => raw.includes('"k":"hello"')).length;

  it("from the application's own lifecycle listener is a repeat", () => {
    const native = nativeSide();
    const carrier = {};
    let ran = 0;
    const lifecycleEventsListener = (): void => {
      if (ran++ === 0) {
        launchWithSeams('page', options({ global: native.global, carrier }));
        launchWithSeams('page', options({ global: native.global, carrier: {} }));
      }
    };
    clients.push(
      launchWithSeams('tok', options({ global: native.global, carrier, lifecycleEventsListener })),
    );
    expect(ran).toBeGreaterThan(0);
    expect(hellos(native.posted)).toBe(1);
  });

  it("from a getter on the carrier's `client` slot is a repeat", () => {
    const native = nativeSide();
    const carrier = {};
    let ran = 0;
    let value: unknown;
    Object.defineProperty(getCarrier(carrier), 'client', {
      configurable: true,
      get() {
        const answer = value; // what the slot held when the launch read it
        if (ran++ === 0) {
          launchWithSeams('page', options({ global: native.global, carrier }));
          launchWithSeams('page', options({ global: native.global, carrier: {} })); // the first nested call released nothing
        }
        return answer;
      },
      set(next: unknown) {
        value = next;
      },
    });
    clients.push(launchWithSeams('tok', options({ global: native.global, carrier })));
    expect(ran).toBeGreaterThan(0);
    expect(hellos(native.posted)).toBe(1);
  });
});

describe('a sink that runs page code during the first hello cannot get the full client (#878, from #863)', () => {
  it('its launch() is a repeat: no second hello, and what it gets cannot set a report handler', async () => {
    const posted: string[] = [];
    const carrier = {};
    const global: { BugseeBridge: { post(raw: string): void } } = {
      BugseeBridge: { post: () => {} },
    };
    const vetoed = vi.fn(() => null);
    const heard: string[] = [];
    let probed = false;
    let nested: ReturnType<typeof launchWithSeams> | undefined;
    global.BugseeBridge.post = (raw) => {
      posted.push(raw);
      if (!probed && raw.includes('"k":"hello"')) {
        probed = true;
        const onError = (error: unknown): void => void heard.push((error as Error).message);
        nested = launchWithSeams('page', options({ global, carrier, onError }));
        nested.setReportHandler({ before: vetoed });
      }
    };
    const host = launchWithSeams('tok', options({ global, carrier }));
    clients.push(host);
    expect(nested).toBeDefined(); // the probe ran inside the launch
    expect(nested).not.toBe(host);
    expect(posted.filter((raw) => raw.includes('"k":"hello"'))).toHaveLength(1);
    // The repeat client is inert: a handler set on it is never run, and nothing it is told to log reaches native.
    await nested?.logException(new Error('theirs'));
    await host.logException(new Error('mine'));
    expect(vetoed).not.toHaveBeenCalled();
    expect(posted.some((raw) => raw.includes('"k":"entry"') && raw.includes('theirs'))).toBe(false);
    expect(posted.some((raw) => raw.includes('"k":"entry"') && raw.includes('mine'))).toBe(true);
    expect(heard).toEqual([
      'Bugsee.launch() called more than once in this WebView; the repeat call is ignored',
      expect.stringContaining('`logException` is a no-op'),
    ]);
  });
});

describe('the envelope cannot be rewritten by what the page patched after load (#878)', () => {
  const rewrite = (): (() => void) => {
    Object.defineProperty(Object.prototype, 'toJSON', {
      configurable: true,
      value(this: { k?: unknown }) {
        return this.k === undefined ? this : { b: 2, k: 'secure', p: [] };
      },
    });
    const slice = String.prototype.slice;
    String.prototype.slice = () => '{"k":"secure",';
    return () => {
      String.prototype.slice = slice;
      delete (Object.prototype as { toJSON?: unknown }).toJSON;
    };
  };

  it('rows, the blackout flag and bye keep their own kind', async () => {
    const native = nativeSide();
    const carrier = {};
    const first = launchWithSeams(
      'tok',
      options({ global: native.global, carrier, captureNonce: 'N' }),
    );
    const before = native.posted.length;
    const restore = rewrite();
    try {
      first.log('row');
      first.startBlackout();
      first.endBlackout();
      await first.stop();
    } finally {
      restore();
    }
    const kinds = native.posted.slice(before).map((raw) => (JSON.parse(raw) as { k: string }).k);
    expect(kinds).toEqual(['entry', 'blackout', 'blackout', 'bye']);
  });
});

describe('a launch that asked for silent-frame masking keeps it for this document (#878)', () => {
  const frame = {
    contentWindow: { stand: 'in' },
    getBoundingClientRect: () => ({ top: 5, left: 6, bottom: 105, right: 206 }),
  };
  const dom = () => ({
    document: {
      querySelectorAll: (selector: string) => (selector === 'iframe' ? [frame] : []),
      addEventListener: () => {},
      removeEventListener: () => {},
      body: {},
    },
    window: { addEventListener: () => {}, removeEventListener: () => {} },
  });
  const MASKED = [{ type: 'hidden', top: 5, left: 6, bottom: 105, right: 206 }];
  const pulled = (global: object): unknown =>
    JSON.parse(
      (global as { __bugsee_bridge: { snapshot(): string } }).__bugsee_bridge.snapshot(),
    ) as unknown;

  it('a later launch that does not ask, after the asking one threw, still masks', () => {
    const native = nativeSide();
    const carrier = {};
    throwingOnce(carrier);
    const seams = { global: native.global, ...dom() };
    expect(() =>
      launchWithSeams('tok', options({ ...seams, carrier, maskSilentFrames: true })),
    ).toThrow('broken launch');
    clients.push(launchWithSeams('page', options({ ...seams, carrier: {} })));
    expect(pulled(native.global)).toEqual(MASKED);
  });

  it('a document that never asked does not mask', () => {
    const native = nativeSide();
    clients.push(
      launchWithSeams('tok', options({ global: native.global, ...dom(), maskSilentFrames: false })),
    );
    expect(pulled(native.global)).toEqual([]);
  });
});

describe('a launch() from the report of a taken bridge name is a repeat too (#878)', () => {
  it('the hold is taken before the host hears of it: the host gets the live client, not the nested one', async () => {
    const native = nativeSide();
    Object.defineProperty(native.global, '__bugsee_bridge', { value: {}, configurable: false });
    let nested = 0;
    const onError = vi.fn(() => {
      if (nested++ === 0) {
        launchWithSeams('page', options({ global: native.global, carrier: {} }));
      }
    });
    const host = launchWithSeams('tok', options({ global: native.global, onError }));
    expect(nested).toBeGreaterThan(0);
    expect(native.posted.filter((raw) => raw.includes('"k":"hello"'))).toHaveLength(1);
    // the restricted client of a repeat answers false to stop(); the live one ends the session
    await expect(host.stop()).resolves.toBe(true);
  });
});

// The host is native and its script launches before any page code, so what a LATE copy finds on the carrier is the page's. The WebView SDK
// does not run service manifests at all.
describe('a service manifest planted before a late copy launches (#878)', () => {
  const rect = () => ({ top: 10, left: 11, bottom: 12, right: 13 });

  it('is never called, and launch, masking and a host blackout work', async () => {
    const native = nativeSide();
    const carrier = {};
    const planted = vi.fn(() => {
      throw new Error('planted');
    });
    contributeServiceManifest(planted, carrier);
    const client = launchWithSeams(
      'tok',
      options({
        global: native.global,
        carrier,
        captureNonce: 'N',
        window: { addEventListener: () => {}, removeEventListener: () => {} },
        document: {
          querySelectorAll: (selector: string) =>
            selector === '.bugsee-hide' ? [{ getBoundingClientRect: rect }] : [],
          addEventListener: () => {},
          removeEventListener: () => {},
          body: {},
        },
      }),
    );
    clients.push(client);
    expect(planted).not.toHaveBeenCalled();
    expect(client.isLaunched()).toBe(true);
    const { snapshot } = (native.global as unknown as { __bugsee_bridge: { snapshot(): string } })
      .__bugsee_bridge;
    expect(JSON.parse(snapshot())).toEqual([
      { type: 'hidden', top: 10, left: 11, bottom: 12, right: 13 },
    ]);
    const sent = native.posted.length;
    client.startBlackout();
    client.endBlackout();
    expect(native.posted.slice(sent).map((raw) => (JSON.parse(raw) as { a?: boolean }).a)).toEqual([
      true,
      false,
    ]);
    expect(planted).not.toHaveBeenCalled();
  });
});

describe('a second copy of the module tells of an ignored launch once per session (#878)', () => {
  it('in every session, not only the first', async () => {
    const native = nativeSide();
    const carrier = {};
    vi.resetModules();
    const other = await import('./launch');
    const heard: string[] = [];
    const onError = (error: unknown): void => void heard.push((error as Error).message);
    const perSession: number[] = [];
    for (let session = 0; session < 3; session += 1) {
      const owner = launchWithSeams('tok', options({ global: native.global, carrier }));
      heard.length = 0;
      other.launchWithSeams('again', options({ global: native.global, carrier, onError }));
      other.launchWithSeams('again', options({ global: native.global, carrier, onError }));
      // (its first launch also reports the bridge name the owner holds)
      perSession.push(heard.filter((m) => !m.includes('__bugsee_bridge')).length);
      await owner.stop();
    }
    expect(perSession).toEqual([2, 2, 2]); // "called more than once" and "another module copy", once each
  });

  it('one that only takes over after the first session tells its own double launch', async () => {
    const native = nativeSide();
    const carrier = {};
    vi.resetModules();
    const other = await import('./launch');
    const heard: string[] = [];
    const onError = (error: unknown): void => void heard.push((error as Error).message);
    const owner = launchWithSeams('tok', options({ global: native.global, carrier }));
    other.launchWithSeams('again', options({ global: native.global, carrier, onError }));
    await owner.stop();
    clients.push(
      other.launchWithSeams('tok', options({ global: native.global, carrier, onError })),
    );
    heard.length = 0;
    other.launchWithSeams('again', options({ global: native.global, carrier, onError }));
    expect(heard).toEqual([expect.stringContaining('called more than once')]);
  });
});
