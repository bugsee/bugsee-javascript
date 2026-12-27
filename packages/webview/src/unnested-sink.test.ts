import { getCarrier, setCarrierClient } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { launchFrame, launchFrameWithSeams } from './frame';
import { type BugseeWebViewLaunchOptions, launchWithSeams } from './launch';
import { createToldHandlers, droppedNow, MAX_TOLD_HANDLERS, unnestedSink } from './unnested-sink';

// #878: the reports the SDK makes about a call it IGNORED go to the host's onError, and a host that launches again on every error calls
// launch() from inside them. Nothing may be told from inside such a report, or the two recurse until the stack ends.

type Client = ReturnType<typeof launchWithSeams>;

const clients: Array<{ stop(): Promise<unknown> }> = [];
const frames: Array<{ stop(): void }> = [];
afterEach(async () => {
  for (const frame of frames.splice(0)) frame.stop();
  await Promise.all(clients.splice(0).map((c) => c.stop()));
});

const inertScheduler = { setInterval: () => 0 as never, clearInterval: () => {} };
const options = (extra: Record<string, unknown> = {}): BugseeWebViewLaunchOptions =>
  ({
    scheduler: inertScheduler,
    captureNetwork: false,
    carrier: {},
    ...extra,
  }) as unknown as BugseeWebViewLaunchOptions;

const rect = () => ({ top: 10, left: 11, bottom: 12, right: 13 });
const page = () => {
  const field = { getBoundingClientRect: rect };
  const posted: string[] = [];
  const global = { BugseeBridge: { post: (raw: string) => void posted.push(raw) } };
  const window = { addEventListener: () => {}, removeEventListener: () => {} };
  const document = {
    querySelectorAll: (selector: string) => (selector === '.bugsee-hide' ? [field] : []),
    addEventListener: () => {},
    removeEventListener: () => {},
    body: {},
  };
  return {
    posted,
    seams: { global, window, document },
    pull: (): unknown =>
      JSON.parse(
        (
          global as unknown as { __bugsee_bridge: { snapshot(): string } }
        ).__bugsee_bridge.snapshot(),
      ) as unknown,
  };
};
const FIELD = { type: 'hidden', top: 10, left: 11, bottom: 12, right: 13 };

/** A host handler that does `relaunch` on EVERY error it hears, uncapped in intent: the bound only lets a broken build fail, not hang. */
const RUNAWAY = 30;
const relaunching = (relaunch: (handler: (error: unknown) => void) => void) => {
  const heard: string[] = [];
  const handler = (error: unknown): void => {
    heard.push((error as Error).message);
    if (heard.length < RUNAWAY) {
      relaunch(handler);
    }
  };
  return { heard, handler };
};
const REPEAT = expect.stringContaining('called more than once');
const DEPRECATED = expect.stringContaining('captureObscuring');

describe('a host that launches again on every error (#878)', () => {
  it('during a launch: the error is heard once, what the handler caused is dropped, and the masking is right', async () => {
    const native = page();
    const carrier = {};
    const host = relaunching((onError) => {
      launchWithSeams('again', options({ ...native.seams, carrier, onError }));
    });
    const client = launchWithSeams(
      'tok',
      options({ ...native.seams, carrier, captureObscuring: false, onError: host.handler }),
    );
    expect(host.heard).toEqual([DEPRECATED]);
    expect(native.pull()).toEqual([FIELD]);
    await expect(client.stop()).resolves.toBe(true);
    expect(native.posted.filter((raw) => raw.includes('"k":"hello"'))).toHaveLength(1);
  });

  it('a repeat dropped inside the handler does not use up the one report of the session', async () => {
    const native = page();
    const carrier = {};
    const host = relaunching((onError) => {
      launchWithSeams('again', options({ ...native.seams, carrier, onError }));
    });
    const bad = { carrier, captureObscuring: false, captureLogs: 'x', onError: host.handler };
    clients.push(launchWithSeams('tok', options({ ...native.seams, ...bad })));
    expect(host.heard).toHaveLength(2); // both errors of the launch, each relaunched from
    expect(host.heard).not.toContainEqual(REPEAT);
    host.heard.length = 0;
    launchWithSeams('again', options({ ...native.seams, carrier, onError: host.handler }));
    expect(host.heard).toEqual([REPEAT]);
  });

  it('after a launch: the ignored call is told once for the session, and again for the next one', async () => {
    const native = page();
    const carrier = {};
    const first = launchWithSeams('tok', options({ ...native.seams, carrier }));
    const host = relaunching((onError) => {
      launchWithSeams('again', options({ ...native.seams, carrier, onError }));
    });
    host.handler(new Error('first'));
    host.handler(new Error('second'));
    expect(host.heard).toEqual(['first', REPEAT, 'second']);
    expect(native.pull()).toEqual([FIELD]);
    await first.stop();
    host.heard.length = 0;
    clients.push(launchWithSeams('tok', options({ ...native.seams, carrier })));
    host.handler(new Error('third'));
    expect(host.heard).toEqual(['third', REPEAT]);
  });

  it('a handler that launches again only after an await is told of one ignored call, and the loop ends', async () => {
    const native = page();
    const carrier = {};
    clients.push(launchWithSeams('tok', options({ ...native.seams, carrier })));
    const heard: string[] = [];
    const handler = async (error: unknown): Promise<void> => {
      heard.push((error as Error).message);
      await null;
      if (heard.length < RUNAWAY) {
        launchWithSeams('again', options({ ...native.seams, carrier, onError: handler }));
      }
    };
    await handler(new Error('first'));
    for (let i = 0; i < RUNAWAY; i += 1) await null;
    expect(heard).toEqual(['first', REPEAT]);
  });

  it('a launch that threw ends the session: the next ignored launch is told', () => {
    const native = page();
    const carrier = {};
    const heard: string[] = [];
    const onError = (error: unknown): void => void heard.push((error as Error).message);
    let ran = false;
    const slot = getCarrier(carrier);
    let value: unknown;
    Object.defineProperty(slot, 'client', {
      configurable: true,
      get() {
        if (ran) return value;
        ran = true;
        launchWithSeams('nested', options({ ...native.seams, carrier, onError }));
        throw new Error('broken launch');
      },
      set(next: unknown) {
        value = next;
      },
    });
    const launchOnce = () => launchWithSeams('tok', options({ ...native.seams, carrier, onError }));
    expect(launchOnce).toThrow('broken launch');
    expect(heard).toEqual([REPEAT]); // from the getter, inside the launch that then throws
    heard.length = 0;
    clients.push(launchOnce());
    launchOnce();
    expect(heard).toEqual([REPEAT]);
  });

  it('on another module copy too, only the first ignored launch of the session is told', () => {
    const native = page();
    const carrier = {};
    setCarrierClient({}, carrier);
    const heard: string[] = [];
    const onError = (error: unknown): void => void heard.push((error as Error).message);
    launchWithSeams('again', options({ ...native.seams, carrier, onError }));
    expect(heard).toEqual([REPEAT, expect.stringContaining('another module copy')]);
    launchWithSeams('again', options({ ...native.seams, carrier, onError }));
    expect(heard).toHaveLength(2);
  });

  it('that also stops what each launch returned: the refused calls do not feed the recursion', () => {
    const native = page();
    const carrier = {};
    clients.push(launchWithSeams('tok', options({ ...native.seams, carrier })));
    let returned: Client | undefined;
    const host = relaunching((onError) => {
      void returned?.stop();
      returned = launchWithSeams('again', options({ ...native.seams, carrier, onError }));
      void returned.stop();
    });
    host.handler(new Error('first'));
    expect(host.heard.length).toBeLessThan(5);
    expect(native.pull()).toEqual([FIELD]);
  });

  it('on the inert client of another module copy', () => {
    const native = page();
    const carrier = {};
    setCarrierClient({}, carrier);
    let returned: Client | undefined;
    const host = relaunching((onError) => {
      returned?.notify('x');
      returned = launchWithSeams('again', options({ ...native.seams, carrier, onError }));
      returned.notify('x'); // reports that it is a no-op, once per method
    });
    host.handler(new Error('first'));
    expect(host.heard.length).toBeLessThan(5);
    expect(host.heard).toContainEqual(expect.stringContaining('another module copy'));
  });

  it('when re-arming the running copy fails every time', () => {
    const native = page();
    const carrier = {};
    let broken = false;
    const host = relaunching((onError) => {
      launchWithSeams('again', options({ ...native.seams, carrier, onError }));
    });
    const window = {
      addEventListener: () => {
        if (broken) throw new Error('listener refused');
      },
      removeEventListener: () => {},
    };
    clients.push(
      launchWithSeams('tok', options({ ...native.seams, window, carrier, onError: host.handler })),
    );
    broken = true;
    host.handler(new Error('first'));
    expect(host.heard.length).toBeLessThan(8);
  });
});

describe('the frame script under the same host (#878)', () => {
  const frameWindow = () => ({
    top: {},
    parent: { postMessage: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  const frameDocument = () => ({
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    body: {},
  });

  it('hears each error, and the ignored call once until the frame is stopped', () => {
    const seams = { window: frameWindow(), document: frameDocument() };
    const first = launchFrameWithSeams(seams);
    frames.push(first);
    const host = relaunching((onError) => {
      launchFrameWithSeams({ ...seams, onError });
    });
    host.handler(new Error('first'));
    host.handler(new Error('second'));
    expect(host.heard).toEqual(['first', REPEAT, 'second']);
    expect(first.active).toBe(true);
    first.stop();
    host.heard.length = 0;
    frames.push(launchFrameWithSeams(seams));
    host.handler(new Error('third'));
    expect(host.heard).toEqual(['third', REPEAT]);
  });

  it('a repeat dropped inside the handler does not use up the one report of the frame', () => {
    const window = {
      ...frameWindow(),
      addEventListener: () => {
        throw new Error('no listeners');
      },
    };
    const host = relaunching((onError) => {
      launchFrameWithSeams({ window, document: frameDocument(), onError });
    });
    const first = launchFrameWithSeams({
      window,
      document: frameDocument(),
      capture: 'nonsense' as never,
      onError: host.handler,
    });
    frames.push(first);
    expect(host.heard.length).toBeGreaterThan(1);
    expect(host.heard).not.toContainEqual(REPEAT);
    host.heard.length = 0;
    launchFrameWithSeams({ window, document: frameDocument(), onError: host.handler });
    expect(host.heard).toEqual([REPEAT]);
  });

  it('when reading the document of its window fails', () => {
    const window = {
      ...frameWindow(),
      get document(): never {
        throw new Error('unreadable document');
      },
    };
    const host = relaunching((onError) => {
      launchFrameWithSeams({ window, onError });
    });
    launchFrameWithSeams({ window, onError: host.handler });
    expect(host.heard).toEqual(['unreadable document']);
  });

  it('when reading the host window fails', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      get(): never {
        throw new Error('unreadable window');
      },
    });
    const host = relaunching((onError) => {
      launchFrameWithSeams({ onError });
    });
    try {
      launchFrameWithSeams({ onError: host.handler });
    } finally {
      if (original === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, 'window', original);
      }
    }
    expect(host.heard).toEqual(['unreadable window']);
  });

  it('when reading its own frame relationship fails, before anything is reserved', () => {
    const window = {
      ...frameWindow(),
      get top(): unknown {
        throw new Error('unreadable top');
      },
    };
    const host = relaunching((onError) => {
      launchFrameWithSeams({ window, document: frameDocument(), onError });
    });
    launchFrameWithSeams({ window, document: frameDocument(), onError: host.handler });
    expect(host.heard).toEqual(['unreadable top']);
  });

  it('when reading the capture option fails, before anything is reserved', () => {
    const host = relaunching((onError) => {
      launchFrame(withCapture(onError));
    });
    const withCapture = (onError: (error: unknown) => void) => ({
      onError,
      get capture(): never {
        throw new Error('unreadable capture');
      },
    });
    launchFrame(withCapture(host.handler));
    expect(host.heard).toEqual(['unreadable capture']);
  });
});

describe('unnestedSink (#878)', () => {
  it('drops what is reported from inside the handler, and hears the next one even after the handler threw', () => {
    const heard: unknown[] = [];
    const sink: (error: unknown) => void = unnestedSink((error: unknown): void => {
      heard.push(error);
      sink('nested');
      throw new Error('the handler throws');
    });
    expect(() => sink('outer')).not.toThrow();
    sink('later');
    expect(heard).toEqual(['outer', 'later']);
  });

  it('every sink of one handler counts as that handler: the sink of a launch made inside its report is silent there', () => {
    const heard: unknown[] = [];
    let other: (error: unknown) => void = () => {};
    const handler = (error: unknown): void => {
      heard.push(error);
      other('nested');
    };
    const first = unnestedSink(handler);
    other = unnestedSink(handler);
    first('outer');
    expect(heard).toEqual(['outer']);
    other = () => {};
    unnestedSink(handler)('later');
    expect(heard).toEqual(['outer', 'later']);
  });

  it('another handler is heard while one is running: a page cannot silence the application this way', () => {
    const heard: unknown[] = [];
    const host = unnestedSink((error: unknown) => void heard.push(error));
    unnestedSink(() => host('from inside the page handler'))('page');
    expect(heard).toEqual(['from inside the page handler']);
  });

  it('a WeakSet or WeakMap the page patched after load is not handed the handlers or their marks', () => {
    const seen: unknown[] = [];
    const restore: Array<() => void> = [];
    for (const [target, name] of [
      [WeakSet.prototype, 'add'],
      [WeakSet.prototype, 'has'],
      [WeakSet.prototype, 'delete'],
      [WeakMap.prototype, 'set'],
      [WeakMap.prototype, 'get'],
    ] as const) {
      const holder = target as unknown as Record<string, (...args: unknown[]) => unknown>;
      const original = holder[name] as (...args: unknown[]) => unknown;
      holder[name] = function (this: unknown, ...args: unknown[]) {
        seen.push(...args);
        return original.apply(this, args);
      };
      restore.push(() => {
        holder[name] = original;
      });
    }
    const heard: unknown[] = [];
    const handler = (error: unknown): void => void heard.push(error); // not a vi.fn: the mock keeps itself in a WeakMap
    try {
      const sink = unnestedSink(handler);
      sink('a');
      droppedNow(sink);
    } finally {
      for (const undo of restore) undo();
    }
    expect(heard).toEqual(['a']);
    expect(seen).not.toContain(handler);
    // Nor a mark: whoever holds one could set it, and the handler would never be told again.
    expect(seen.filter((v) => typeof v === 'object' && v !== null && 'running' in v)).toEqual([]);
  });

  // JavaScriptCore (iOS) and Bun can overflow in a call made from `finally` with the stack nearly full; Node rarely does, so it is staged:
  // every pinned call made after the handler ran throws what such a call would.
  it('releases the handler without making a call: one could overflow the stack and leave it marked for good', async () => {
    let full = false;
    vi.resetModules();
    vi.doMock('@bugsee/util', async (importOriginal) => ({
      ...(await importOriginal<object>()),
      ReflectApply: (fn: (...args: unknown[]) => unknown, self: unknown, args: unknown[]) => {
        if (full) throw new RangeError('Maximum call stack size exceeded');
        return Reflect.apply(fn, self, args);
      },
    }));
    try {
      const fresh = await import('./unnested-sink');
      const heard: unknown[] = [];
      const sink = fresh.unnestedSink((error: unknown) => {
        heard.push(error);
        full = error === 'deep';
      });
      sink('deep');
      full = false;
      sink('after');
      expect(heard).toEqual(['deep', 'after']);
    } finally {
      vi.doUnmock('@bugsee/util');
      vi.resetModules();
    }
  });

  it('droppedNow is true only for a sink whose handler is running', () => {
    const answers: boolean[] = [];
    let sink: (error: unknown) => void = () => {};
    const other = unnestedSink(() => {});
    sink = unnestedSink(() => void answers.push(droppedNow(sink), droppedNow(other)));
    sink('x');
    answers.push(
      droppedNow(sink),
      droppedNow(undefined),
      droppedNow(() => {}),
    );
    expect(answers).toEqual([true, false, false, false, false]);
  });

  it('absorbs the rejection of an async handler, and is not held by one that has not settled', async () => {
    const heard: unknown[] = [];
    const sink = unnestedSink((error: unknown) => {
      heard.push(error);
      return Promise.reject(new Error('rejected'));
    });
    sink('one');
    sink('two');
    await new Promise((resolve) => setTimeout(resolve, 0)); // an unhandled rejection would fail the run
    expect(heard).toEqual(['one', 'two']);
  });

  it('stays undefined when there is no handler', () => {
    expect(unnestedSink(undefined)).toBeUndefined();
  });
});

describe('a report that is dropped does not skip the work after it (#878)', () => {
  it('a repeat launch() made inside a report still re-arms the running copy', async () => {
    const native = page();
    const carrier = {};
    let listeners = 0;
    const window = {
      addEventListener: () => {
        listeners += 1;
      },
      removeEventListener: () => {},
    };
    const launched = () => options({ ...native.seams, window, carrier });
    clients.push(launchWithSeams('tok', launched()));
    const before = listeners;
    launchWithSeams('again', launched());
    const rearm = listeners - before;
    expect(rearm).toBeGreaterThan(0);
    const heard: unknown[] = [];
    const handler = (error: unknown): void => {
      heard.push(error);
      launchWithSeams('again', { ...launched(), onError: handler });
    };
    unnestedSink(handler)(new Error('first')); // as the SDK calls it: inside the guard
    expect(heard).toHaveLength(1); // the repeat made from inside it is not told
    expect(listeners - before).toBe(2 * rearm);
  });
});

describe("a page's own onError does not silence the application's (#878)", () => {
  type Api = { drain(token: unknown): unknown; control(raw: string): void };
  const api = (global: object): Api => (global as { __bugsee_bridge: Api }).__bugsee_bridge;
  const poke = (global: object): void => {
    api(global).drain('guess');
    api(global).control('{"b":2,"k":"control","tok":"guess","cmd":"stop"}');
  };
  const DIAGNOSTICS = [
    { kind: 'drain_rejected' },
    expect.objectContaining({ message: expect.stringContaining('unauthenticated control') }),
  ];

  it('the reports caused while its handler runs still reach the application', () => {
    const native = page();
    const carrier = {};
    const heard: unknown[] = [];
    const onError = (error: unknown): void => void heard.push(error);
    clients.push(
      launchWithSeams('tok', options({ ...native.seams, carrier, controlNonce: 'n', onError })),
    );
    launchWithSeams(
      'page',
      options({ ...native.seams, carrier, onError: () => poke(native.seams.global) }),
    );
    expect(heard).toEqual(DIAGNOSTICS);
  });

  it('a once-only report the application handler caused itself is not used up: it is told the next time', () => {
    const native = page();
    const heard: unknown[] = [];
    let inside = false;
    const onError = (error: unknown): void => {
      if (inside) {
        inside = false;
        poke(native.seams.global);
        return;
      }
      heard.push(error);
    };
    clients.push(launchWithSeams('tok', options({ ...native.seams, controlNonce: 'n', onError })));
    inside = true;
    launchWithSeams('again', options({ ...native.seams, onError })); // the report that enters the handler
    expect(inside).toBe(false);
    expect(heard).toEqual([]); // what the handler caused from inside itself was dropped
    poke(native.seams.global);
    poke(native.seams.global);
    expect(heard).toEqual(DIAGNOSTICS);
  });

  it('the same for the blackout warning', () => {
    const native = page();
    const heard: string[] = [];
    let client: Client | undefined;
    let act = false;
    const onError = (error: unknown): void => {
      if (act) {
        act = false;
        client?.startBlackout();
        client?.endBlackout();
        return;
      }
      heard.push((error as Error).message);
    };
    client = launchWithSeams('tok', options({ ...native.seams, onError }));
    clients.push(client);
    const warnings = (): string[] => heard.filter((m) => m.includes('blackout'));
    act = true;
    launchWithSeams('again', options({ ...native.seams, onError }));
    expect(act).toBe(false);
    expect(warnings()).toEqual([]);
    client.startBlackout();
    client.endBlackout();
    expect(warnings()).toHaveLength(1);
  });

  it('the same for a rejected late port', () => {
    const listeners: Array<(event: unknown) => void> = [];
    const global = {
      addEventListener: (_type: string, fn: (event: unknown) => void) => void listeners.push(fn),
      removeEventListener: () => {},
    };
    const bad = (): void => {
      for (const l of listeners) l({ data: 'late-token', origin: 'https://evil.test', ports: [] });
    };
    const heard: unknown[] = [];
    let inside = false;
    const onError = (error: unknown): void => {
      if (inside) {
        inside = false;
        bad();
        return;
      }
      heard.push(error);
    };
    const launch = (): Client =>
      launchWithSeams(
        'tok',
        options({ global, controlNonce: 'n', latePortToken: 'late-token', onError }),
      );
    clients.push(launch());
    inside = true;
    launch(); // ignored as a repeat: the report that enters the handler
    expect(listeners).toHaveLength(1);
    expect(inside).toBe(false);
    bad();
    bad();
    expect(heard).toContainEqual({ kind: 'late_port_rejected', reason: 'origin' });
    expect(
      heard.filter((e) => (e as { kind?: string }).kind === 'late_port_rejected'),
    ).toHaveLength(1);
  });
});

describe('two handlers that relaunch each other (#878)', () => {
  it('stop: each is entered once, and the other is not entered again from inside itself', () => {
    const native = page();
    const carrier = {};
    const heard: string[] = [];
    let current: Client;
    const launch = (onError: (error: unknown) => void): void => {
      current = launchWithSeams(
        'tok',
        options({ ...native.seams, carrier, captureObscuring: false, onError }),
      );
    };
    const relaunch = (name: string, next: (error: unknown) => void): void => {
      heard.push(name);
      if (heard.length < RUNAWAY) {
        void current?.stop(); // not there yet while the launch that reports is still running
        launch(next);
      }
    };
    const a = (): void => relaunch('a', b);
    const b = (): void => relaunch('b', a);
    launch(a);
    clients.push({ stop: () => current.stop() });
    expect(heard).toEqual(['a', 'b']);
  });
});

describe("a page's launch() does not hide the application's own double-launch report (#878)", () => {
  const frameSeams = () => ({
    window: {
      top: {},
      parent: { postMessage: () => {} },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    document: {
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
      body: {},
    },
  });
  /** Repeats with no handler, with a broken one, and with one of the page's own, before and after the application's. */
  const exercise = (repeat: (onError: unknown) => void): void => {
    const host: unknown[] = [];
    const page: unknown[] = [];
    const hostHandler = (error: unknown): void => void host.push(error);
    const pageHandler = (error: unknown): void => void page.push(error);
    repeat(undefined);
    repeat('not a function');
    repeat(pageHandler);
    repeat(pageHandler);
    repeat(hostHandler);
    repeat(hostHandler);
    repeat(undefined);
    expect(page).toHaveLength(1);
    expect(host).toHaveLength(1);
  };

  it('in the full bundle', () => {
    const native = page();
    const carrier = {};
    clients.push(launchWithSeams('tok', options({ ...native.seams, carrier })));
    exercise((onError) => {
      launchWithSeams('again', options({ ...native.seams, carrier, onError }));
    });
  });

  it('in the frame script', () => {
    const seams = frameSeams();
    frames.push(launchFrameWithSeams(seams));
    exercise((onError) => {
      launchFrameWithSeams({ ...seams, onError: onError as never });
    });
  });

  it('a full bundle in a sub-frame tells the handler again after its stop()', async () => {
    const native = page();
    const carrier = {};
    const window = { ...frameSeams().window };
    const heard: string[] = [];
    const onError = (error: unknown): void => void heard.push((error as Error).message);
    const launchOnce = () =>
      launchWithSeams('tok', options({ ...native.seams, window, carrier, onError }));
    const first = launchOnce();
    launchOnce();
    launchOnce();
    expect(heard.filter((m) => m.includes('more than once'))).toHaveLength(1);
    await first.stop();
    heard.length = 0;
    launchOnce();
    expect(heard.filter((m) => m.includes('more than once'))).toHaveLength(1);
  });
});

describe('createToldHandlers (#878)', () => {
  it('answers yes once for each handler, up to its limit, and again after a reset', () => {
    const told = createToldHandlers();
    const first = () => {};
    expect(told.tell(undefined)).toBe(false);
    expect(told.tell({})).toBe(false);
    expect(told.tell(first)).toBe(true);
    expect(told.tell(first)).toBe(false);
    for (let i = 1; i < MAX_TOLD_HANDLERS; i += 1) {
      expect(told.tell(() => {})).toBe(true);
    }
    expect(told.tell(() => {})).toBe(false);
    told.reset();
    expect(told.tell(first)).toBe(true);
  });

  it('a handler that launches again with a new handler each time is told no more than the limit', async () => {
    const native = page();
    const carrier = {};
    clients.push(launchWithSeams('tok', options({ ...native.seams, carrier })));
    let reports = 0;
    const relaunch = async (): Promise<void> => {
      await null;
      launchWithSeams(
        'again',
        options({
          ...native.seams,
          carrier,
          onError: () => {
            reports += 1;
            if (reports < MAX_TOLD_HANDLERS * 2) void relaunch();
          },
        }),
      );
    };
    await relaunch();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reports).toBe(MAX_TOLD_HANDLERS);
  });

  it('a WeakSet the page patched after load is not handed the handlers', () => {
    const told = createToldHandlers();
    const { has, add } = WeakSet.prototype;
    const seen: unknown[] = [];
    WeakSet.prototype.has = (value) => {
      seen.push(value);
      return true;
    };
    WeakSet.prototype.add = function (value) {
      seen.push(value);
      return this;
    };
    const handler = () => {};
    let answers: boolean[];
    try {
      answers = [told.tell(handler), told.tell(handler)];
    } finally {
      WeakSet.prototype.has = has;
      WeakSet.prototype.add = add;
    }
    expect(answers).toEqual([true, false]);
    expect(seen).toEqual([]);
  });
});
