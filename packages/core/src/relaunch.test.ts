import { describe, expect, it, vi } from 'vitest';
import {
  clearCarrierClient,
  getCarrier,
  getForeignCarrierRelaunchClaim,
  openCarrierRelaunchClaim,
  runOwnRelaunchLaunch,
  setCarrierClient,
  setCarrierLastLaunch,
  setCarrierPendingLaunch,
} from './carrier';
import {
  clientBeingRelaunched,
  LAUNCH_DURING_RELAUNCH_MESSAGE,
  RELAUNCH_KEPT_OPTIONS,
  relaunchHost,
  relaunchWith,
} from './relaunch';

describe('relaunchWith', () => {
  it('rejects when nothing was ever launched', async () => {
    const launch = vi.fn();
    await expect(relaunchWith(launch, undefined, {})).rejects.toThrow(/before launch/);
    expect(launch).not.toHaveBeenCalled();
  });

  it('stops the running client FIRST, then launches with the same token and the retained seams', async () => {
    const g = {};
    const order: string[] = [];
    const previous = { stop: vi.fn(async () => void order.push('stop')) };
    setCarrierClient(previous, g);
    setCarrierLastLaunch('tok', { captureLogs: false, clock: 'c' }, g);
    const next = { stop: vi.fn() };
    const launch = vi.fn(async () => {
      order.push('launch');
      return next;
    });
    const result = await relaunchWith(launch, undefined, g);
    expect(result).toBe(next);
    expect(order).toEqual(['stop', 'launch']);
    expect(launch).toHaveBeenCalledWith('tok', { clock: 'c' }); // only the seams are retained
  });

  it('uses NEW options when given, and works with no client running', async () => {
    const g = {};
    setCarrierLastLaunch('tok', { clock: 'old' }, g);
    const next = { stop: vi.fn() };
    const launch = vi.fn(() => next);
    expect(await relaunchWith(launch, { captureLogs: false }, g)).toBe(next);
    // explicit options replace the Bugsee options; the kept seam (clock) is still carried
    expect(launch).toHaveBeenCalledWith('tok', { clock: 'old', captureLogs: false });
    expect(getCarrier(g).lastLaunch?.options).toEqual({ clock: 'old' }); // recording is the launcher's job
  });

  it('defaults to the real globalThis carrier', async () => {
    setCarrierLastLaunch('g-tok', { clock: 1 });
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    await relaunchWith(launch, undefined);
    expect(launch).toHaveBeenCalledWith('g-tok', { clock: 1 });
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
  });
});

describe('relaunchWith — options reset to defaults, integration seams kept', () => {
  const seams = {
    transport: () => 'transport',
    carrier: {},
    clock: { wallNow: () => 1 },
    scheduler: { setInterval: () => 1 },
    captureStore: { name: 'store' },
    bundleStore: { name: 'bundles' },
    onError: () => {},
    process: { pid: 1 },
    window: { w: 1 },
    document: { d: 1 },
  };

  it('without options: Bugsee options are dropped, seams carried over', async () => {
    const g = {};
    setCarrierLastLaunch(
      'tok',
      {
        ...seams,
        captureLogs: false,
        captureLogsLevel: 'error',
        maxRecordingTime: 5,
        detectCrashes: false,
        replay: true,
      },
      g,
    );
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    await relaunchWith(launch, undefined, g);
    expect(launch).toHaveBeenCalledWith('tok', seams);
  });

  it('with options: they replace the Bugsee options; seams still come from the previous launch', async () => {
    const g = {};
    setCarrierLastLaunch('tok', { ...seams, captureLogs: false }, g);
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    await relaunchWith(launch, { captureNetwork: false, onError: seams.onError }, g);
    expect(launch).toHaveBeenCalledWith('tok', { ...seams, captureNetwork: false });
  });

  it('an explicit seam wins over the remembered one', async () => {
    const g = {};
    setCarrierLastLaunch('tok', { ...seams }, g);
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    const clock = { wallNow: () => 2 };
    await relaunchWith(launch, { clock }, g);
    expect(launch).toHaveBeenCalledWith('tok', { ...seams, clock });
  });

  it('tolerates a non-object remembered options value', async () => {
    const g = {};
    setCarrierLastLaunch('tok', undefined, g);
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    await relaunchWith(launch, undefined, g);
    expect(launch).toHaveBeenCalledWith('tok', {});
  });

  it('keeps the injected stores and test seams, never a host Bugsee option', () => {
    expect(RELAUNCH_KEPT_OPTIONS).toEqual(
      expect.arrayContaining([
        'transport',
        'carrier',
        'clock',
        'scheduler',
        'captureStore',
        'bundleStore',
        'onError',
        // a relaunch calls the platform launch, not launchMain: an encoder the host built must survive it, or the replay
        // goes back to one merged member
        'fileEncoders',
        'streamEncoders',
      ]),
    );
    for (const option of ['captureLogs', 'captureNetwork', 'replay', 'maxRecordingTime']) {
      expect(RELAUNCH_KEPT_OPTIONS).not.toContain(option);
    }
  });
});

describe('relaunchWith — bounded stop', () => {
  it('passes a timeout to stop() and does not hang when the old client never settles', async () => {
    const g = {};
    const stop = vi.fn(() => new Promise<boolean>(() => {}));
    setCarrierClient({ stop }, g);
    setCarrierLastLaunch('tok', {}, g);
    const next = { stop: vi.fn() };
    const launch = vi.fn(() => next);
    const result = await relaunchWith(launch, undefined, g, { stopTimeoutMs: 20 });
    expect(stop).toHaveBeenCalledWith(20);
    expect(result).toBe(next);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['NaN', Number.NaN, 0],
    ['a negative value', -5, 0],
    ['Infinity', Number.POSITIVE_INFINITY, undefined],
    ['2^31', 2 ** 31, undefined],
  ])('stopTimeoutMs %s is normalised before it reaches stop() and its timer (#603)', async (_n, value, expected) => {
    const g = {};
    let finish: (v: boolean) => void = () => {};
    const stop = vi.fn(() => new Promise<boolean>((r) => (finish = r)));
    setCarrierClient({ stop }, g);
    setCarrierLastLaunch('tok', {}, g);
    const next = { stop: vi.fn() };
    const launch = vi.fn(() => next);
    let done = false;
    const relaunching = relaunchWith(launch, undefined, g, { stopTimeoutMs: value }).then((c) => {
      done = true;
      return c;
    });
    await new Promise<void>((r) =>
      (globalThis as unknown as { setTimeout(cb: () => void, ms: number): void }).setTimeout(r, 60),
    );
    expect(stop).toHaveBeenCalledWith(expected);
    // 0 gives up on the hung stop at once; an unbounded wait is still waiting.
    expect(done).toBe(expected === 0);
    finish(true);
    expect(await relaunching).toBe(next);
  });

  it.each([
    ['null', null],
    ['a string', '100'],
  ])('a stopTimeoutMs that is %s keeps the default bound, not an unbounded wait (#603)', async (_n, value) => {
    const g = {};
    const stop = vi.fn(async () => true);
    setCarrierClient({ stop }, g);
    setCarrierLastLaunch('tok', {}, g);
    const next = { stop: vi.fn() };
    await relaunchWith(() => next, undefined, g, { stopTimeoutMs: value as never });
    expect(stop).toHaveBeenCalledWith(5000);
  });

  it('an unbounded stopTimeoutMs still relaunches when the old stop() rejects (#603)', async () => {
    const g = {};
    const stop = vi.fn(() => Promise.reject(new Error('stop failed')));
    setCarrierClient({ stop }, g);
    setCarrierLastLaunch('tok', {}, g);
    const next = { stop: vi.fn() };
    const launch = vi.fn(() => next);
    expect(
      await relaunchWith(launch, undefined, g, { stopTimeoutMs: Number.POSITIVE_INFINITY }),
    ).toBe(next);
    expect(stop).toHaveBeenCalledWith(undefined);
  });

  it('has a finite default timeout', async () => {
    const g = {};
    const stop = vi.fn(async () => true);
    setCarrierClient({ stop }, g);
    setCarrierLastLaunch('tok', {}, g);
    await relaunchWith(() => ({ stop: vi.fn() }), undefined, g);
    const [timeout] = stop.mock.calls[0] as unknown as [number];
    expect(timeout).toBeGreaterThan(0);
    expect(Number.isFinite(timeout)).toBe(true);
  });
});

describe('relaunchWith — a launch that is still in flight', () => {
  it('waits for it, then stops THAT client and launches with the NEW options (never returns the stale one)', async () => {
    const g = {};
    const order: string[] = [];
    const inFlight = { stop: vi.fn(async () => void order.push('stop-in-flight')) };
    let finish: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      finish = () => {
        setCarrierClient(inFlight, g);
        setCarrierLastLaunch('tok', { captureLogs: false }, g);
        resolve();
      };
    });
    setCarrierPendingLaunch(pending, g);
    const fresh = { stop: vi.fn() };
    const launch = vi.fn(() => {
      order.push('launch');
      return fresh;
    });
    const relaunching = relaunchWith(launch, { captureNetwork: false }, g);
    await Promise.resolve();
    expect(launch).not.toHaveBeenCalled();
    finish();
    await expect(relaunching).resolves.toBe(fresh);
    expect(order).toEqual(['stop-in-flight', 'launch']);
    expect(launch).toHaveBeenCalledWith('tok', { captureNetwork: false });
  });

  it('a failed in-flight launch does not block the relaunch', async () => {
    const g = {};
    setCarrierLastLaunch('tok', {}, g);
    setCarrierPendingLaunch(Promise.reject(new Error('launch failed')), g);
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    await relaunchWith(launch, undefined, g);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('waits for a slow in-flight launch WITHOUT the stop bound: no "before launch", no second build', async () => {
    const g = {};
    const order: string[] = [];
    const slow = { stop: vi.fn(async () => void order.push('stop-slow')) };
    setCarrierPendingLaunch(
      new Promise<void>((resolve) => {
        (globalThis as unknown as { setTimeout(cb: () => void, ms: number): void }).setTimeout(
          () => {
            setCarrierClient(slow, g);
            setCarrierLastLaunch('tok', {}, g);
            resolve();
          },
          60,
        );
      }),
      g,
    );
    const fresh = { stop: vi.fn() };
    const launch = vi.fn(() => {
      order.push('launch');
      return fresh;
    });
    // the bound (10 ms) is far shorter than the launch (60 ms)
    await expect(relaunchWith(launch, undefined, g, { stopTimeoutMs: 10 })).resolves.toBe(fresh);
    expect(order).toEqual(['stop-slow', 'launch']);
  });

  it('rejects "before launch" only if no launch exists even after waiting', async () => {
    const g = {};
    setCarrierPendingLaunch(Promise.resolve(), g);
    await expect(relaunchWith(vi.fn(), undefined, g)).rejects.toThrow(/before launch/);
  });
});

describe('relaunchWith — kept deployment identity and the remembered carrier host', () => {
  it('keeps the endpoint, app identity, persistence and runtime scope handles across a relaunch', async () => {
    const g = {};
    const kept = {
      endpoint: 'https://eu.example/',
      appId: 'app',
      appVersion: '1.2.3',
      appBuild: '45',
      platformType: 'electron',
      persist: false,
      recover: false,
      asyncLocalStorage: { name: 'als' },
      partitionCaptureByTenant: true,
      globalScope: { name: 'scope' },
      globalTarget: { name: 'target' },
      logger: { name: 'logger' },
    };
    setCarrierLastLaunch('tok', { ...kept, captureLogs: false }, g);
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    await relaunchWith(launch, undefined, g);
    expect(launch).toHaveBeenCalledWith('tok', kept);
  });

  it('a plain relaunch() after launch(t, { carrier: X }) finds X without being told', async () => {
    const x = {};
    setCarrierLastLaunch('tok', { carrier: x, clock: 'c' }, x);
    const previous = { stop: vi.fn(async () => {}) };
    setCarrierClient(previous, x);
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    await relaunchWith(launch, undefined);
    expect(previous.stop).toHaveBeenCalled();
    expect(launch).toHaveBeenCalledWith('tok', { carrier: x, clock: 'c' });
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
  });

  it('a later launch on the DEFAULT carrier stops pointing at the old custom one', async () => {
    const x = {};
    setCarrierLastLaunch('x-tok', { carrier: x }, x);
    setCarrierLastLaunch('g-tok', {});
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    await relaunchWith(launch, undefined);
    expect(launch).toHaveBeenCalledWith('g-tok', {});
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
  });

  it('an explicit carrier argument wins over the remembered host', async () => {
    const x = {};
    const y = {};
    setCarrierLastLaunch('x-tok', { carrier: x }, x);
    setCarrierLastLaunch('y-tok', { carrier: y }, y);
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    await relaunchWith(launch, undefined, x);
    expect(launch).toHaveBeenCalledWith('x-tok', { carrier: x });
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
  });
});

// Round 23 (item 3): a carrier host that cannot hold the SDK's state — a revoked Proxy (also handed back by an options class's getter),
// or a FROZEN object without the registry — made `relaunch()` reject with the engine's TypeError ("Proxy has already been revoked",
// "Attempting to define property on object that is not extensible") instead of its own answer, and tried to WRITE the registry into a
// frozen object. Such a host is now ignored (the remembered host, else the real global, is used), never written, and the options'
// onError is told once.
describe('relaunchWith — a carrier host that cannot hold the SDK state (round 23)', () => {
  const revoked = (): object => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  };
  const UNUSABLE: ReadonlyArray<readonly [string, () => object]> = [
    ['a revoked Proxy', revoked],
    ['a frozen object', () => Object.freeze({})],
    ['a sealed object', () => Object.seal({})],
    [
      'a Proxy whose every trap throws',
      () =>
        new Proxy(
          {},
          {
            get() {
              throw new Error('get boom');
            },
            set() {
              throw new Error('set boom');
            },
            defineProperty() {
              throw new Error('define boom');
            },
          },
        ),
    ],
  ];

  it.each(
    UNUSABLE,
  )('with %s and nothing launched: rejects with its own "before launch", never the engine error', async (_n, make) => {
    const launch = vi.fn();
    await expect(relaunchWith(launch, undefined, make())).rejects.toThrow(/before launch/);
    expect(launch).not.toHaveBeenCalled();
  });

  it('a frozen host is never written to', async () => {
    const host = Object.freeze({});
    await expect(relaunchWith(vi.fn(), undefined, host)).rejects.toThrow(/before launch/);
    expect(Reflect.ownKeys(host)).toEqual([]);
    expect(Object.isFrozen(host)).toBe(true);
  });

  it.each(
    UNUSABLE,
  )('with %s after a launch on the remembered host: relaunches THAT client, on that host, and tells onError once', async (_n, make) => {
    const x = {};
    setCarrierLastLaunch('x-tok', { carrier: x, clock: 'c' }, x);
    const previous = { stop: vi.fn(async () => {}) };
    setCarrierClient(previous, x);
    const next = { stop: vi.fn() };
    const launch = vi.fn(() => next);
    const onError = vi.fn();
    try {
      expect(await relaunchWith(launch, { onError }, make())).toBe(next);
      expect(previous.stop).toHaveBeenCalledTimes(1);
      expect(launch).toHaveBeenCalledWith('x-tok', { carrier: x, clock: 'c', onError });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(String((onError.mock.calls[0]?.[0] as Error).message)).toMatch(
        /^relaunch: ignoring a carrier that cannot hold the SDK state/,
      );
    } finally {
      delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
    }
  });

  it('the ignored host is not handed on in the options either (the entries pass `options.carrier` as the host too)', async () => {
    const x = {};
    setCarrierLastLaunch('x-tok', { carrier: x }, x);
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    const bad = revoked();
    try {
      await relaunchWith(launch, { carrier: bad }, bad);
      expect((launch.mock.calls[0] as unknown[])[1]).toEqual({ carrier: x });
      expect(((launch.mock.calls[0] as unknown[])[1] as { carrier: unknown }).carrier).toBe(x);
    } finally {
      delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
    }
  });

  it('a frozen host that ALREADY carries the registry is usable (frozen after a launch)', async () => {
    const host = {};
    setCarrierLastLaunch('h-tok', { carrier: host }, host);
    Object.freeze(host);
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    const onError = vi.fn();
    await relaunchWith(launch, { onError }, host);
    expect(launch).toHaveBeenCalledWith('h-tok', { carrier: host, onError });
    expect(onError).not.toHaveBeenCalled();
  });

  it('frozen OPTIONS are never written to (the relaunch builds its own object)', async () => {
    const g = {};
    setCarrierLastLaunch('tok', { clock: 'c' }, g);
    const options = Object.freeze({ captureLogs: false });
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    await relaunchWith(launch, options, g);
    expect(launch).toHaveBeenCalledWith('tok', { clock: 'c', captureLogs: false });
    expect((launch.mock.calls[0] as unknown[])[1]).not.toBe(options);
  });

  it('an unreadable onError is no reason to reject: the ignored host is then simply not told', async () => {
    const options = Object.defineProperty({}, 'onError', {
      get() {
        throw new Error('hostile onError');
      },
    });
    await expect(relaunchWith(vi.fn(), options, revoked())).rejects.toThrow(/before launch/);
  });
});

// Round 24 (item 3): round 23 checked the TOLD host but fell back to `getCarrier().lastHost` unchecked. Launched on a carrier Proxy that
// was revoked afterwards, `relaunch({ carrier: proxy })` told onError "using the remembered host", then rejected with the engine's
// revoked-Proxy TypeError from that same host; a plain `relaunch()` rejected with it too. The remembered host now gets the same check,
// and onError is told what is REALLY used. A dead remembered host held the token and the client: nothing can be relaunched, so the
// relaunch rejects with its own answer, and never falls back to the real global (an older, different launch may live there).
describe('relaunchWith — the remembered host is checked too (round 24)', () => {
  const TOLD =
    'relaunch: ignoring a carrier that cannot hold the SDK state (a revoked Proxy, a throwing trap, or a frozen object never launched on)';
  const LOST =
    /^Bugsee\.relaunch\(\): the carrier host the last launch used cannot hold the SDK state any more \(a revoked Proxy or a throwing trap\); its app token and client cannot be reached$/;
  const reset = (): void => {
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
  };
  const revoked = (): object => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  };
  /** Launched on a host that dies afterwards: a revoked Proxy, or one whose traps start to throw. */
  const DYING: ReadonlyArray<readonly [string, () => { host: object; kill(): void }]> = [
    [
      'a revoked Proxy',
      () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        return { host: proxy, kill: revoke };
      },
    ],
    [
      'a Proxy whose traps start to throw',
      () => {
        let dead = false;
        const guard = (): void => {
          if (dead) throw new Error('trap boom');
        };
        const host = new Proxy({} as Record<PropertyKey, unknown>, {
          get(target, key) {
            guard();
            return target[key];
          },
          set(target, key, value) {
            guard();
            target[key] = value;
            return true;
          },
        });
        return {
          host,
          kill: () => {
            dead = true;
          },
        };
      },
    ],
  ];
  const launchedOn = (host: object, stop = vi.fn(async () => {})) => {
    setCarrierLastLaunch('x-tok', { carrier: host }, host);
    setCarrierClient({ stop }, host);
    return stop;
  };

  it.each(
    DYING,
  )('a plain relaunch() after %s died: its own rejection, onError told the remembered host is unusable', async (_n, make) => {
    const { host, kill } = make();
    launchedOn(host);
    expect(getCarrier().lastHost).toBe(host);
    kill();
    const launch = vi.fn();
    const onError = vi.fn();
    try {
      await expect(relaunchWith(launch, { onError })).rejects.toThrow(LOST);
      expect(launch).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
      expect((onError.mock.calls[0]?.[0] as Error).message).toBe(
        'relaunch: the remembered carrier host (the last launch’s) cannot hold the SDK state any more (a revoked Proxy or a throwing trap)',
      );
    } finally {
      reset();
    }
  });

  it.each(
    DYING,
  )('told the dead host itself (%s): never "using the remembered host"; told it cannot hold it either', async (_n, make) => {
    const { host, kill } = make();
    launchedOn(host);
    kill();
    const launch = vi.fn();
    const onError = vi.fn();
    try {
      await expect(relaunchWith(launch, { onError }, host)).rejects.toThrow(LOST);
      expect(launch).not.toHaveBeenCalled();
      expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
        `${TOLD}; the remembered host cannot hold it either`,
      ]);
    } finally {
      reset();
    }
  });

  it('a dead remembered host never falls back to an OLDER launch on the real global', async () => {
    const older = { stop: vi.fn(async () => {}) };
    setCarrierLastLaunch('g-tok', {});
    setCarrierClient(older);
    const { proxy, revoke } = Proxy.revocable({}, {});
    launchedOn(proxy);
    revoke();
    const launch = vi.fn();
    try {
      await expect(relaunchWith(launch, undefined)).rejects.toThrow(LOST);
      await expect(relaunchWith(launch, undefined, revoked())).rejects.toThrow(LOST);
      expect(launch).not.toHaveBeenCalled();
      expect(older.stop).not.toHaveBeenCalled();
    } finally {
      reset();
    }
  });

  it('a told host that cannot hold it, and NO remembered host: the global host is used, and onError told so', async () => {
    setCarrierLastLaunch('g-tok', {});
    expect(getCarrier().lastHost).toBeUndefined();
    const next = { stop: vi.fn() };
    const launch = vi.fn(() => next);
    const onError = vi.fn();
    try {
      expect(await relaunchWith(launch, { onError }, revoked())).toBe(next);
      expect(launch).toHaveBeenCalledWith('g-tok', { onError, carrier: globalThis });
      expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
        `${TOLD}; using the global host`,
      ]);
    } finally {
      reset();
    }
  });

  it('a told host that cannot hold it, and a LIVE remembered host: that host is used, and onError told so', async () => {
    const x = {};
    const stop = launchedOn(x);
    const next = { stop: vi.fn() };
    const launch = vi.fn(() => next);
    const onError = vi.fn();
    try {
      expect(await relaunchWith(launch, { onError }, revoked())).toBe(next);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(launch).toHaveBeenCalledWith('x-tok', { carrier: x, onError });
      expect(onError.mock.calls.map(([e]) => (e as Error).message)).toEqual([
        `${TOLD}; using the remembered host`,
      ]);
    } finally {
      reset();
    }
  });

  it('a usable told host is used as it is: the remembered host is not even looked at, onError not told', async () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    launchedOn(proxy);
    revoke();
    const y = {};
    setCarrierLastLaunch('y-tok', {}, y);
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    const onError = vi.fn();
    try {
      await relaunchWith(launch, { onError }, y);
      expect(launch).toHaveBeenCalledWith('y-tok', { onError });
      expect(onError).not.toHaveBeenCalled();
    } finally {
      reset();
    }
  });

  it('a dead remembered host with an unreadable onError still rejects with its own answer', async () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    launchedOn(proxy);
    revoke();
    const options = Object.defineProperty({}, 'onError', {
      get() {
        throw new Error('hostile onError');
      },
    });
    try {
      await expect(relaunchWith(vi.fn(), options)).rejects.toThrow(LOST);
    } finally {
      reset();
    }
  });
});

describe('relaunchHost — the host relaunchWith runs on (round 24)', () => {
  const reset = (): void => {
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
  };
  it('told and usable: that host; told and unusable: the remembered host, else the global; dead remembered: undefined', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    const told = {};
    try {
      expect(relaunchHost(told)).toBe(told);
      expect(relaunchHost(Object.freeze({}))).toBe(globalThis);
      expect(relaunchHost()).toBe(globalThis);
      setCarrierLastLaunch('p', { carrier: proxy }, proxy);
      expect(relaunchHost()).toBe(proxy);
      expect(relaunchHost(Object.freeze({}))).toBe(proxy);
      revoke();
      expect(relaunchHost()).toBeUndefined();
      expect(relaunchHost(Object.freeze({}))).toBeUndefined();
      expect(relaunchHost(told)).toBe(told);
    } finally {
      reset();
    }
  });

  it('never writes a frozen told host, nor tells anyone', () => {
    const host = Object.freeze({});
    try {
      expect(relaunchHost(host)).toBe(globalThis);
      expect(Reflect.ownKeys(host)).toEqual([]);
    } finally {
      reset();
    }
  });
});

describe('relaunchWith — a stop() that rejects', () => {
  it('does not stop the relaunch', async () => {
    const g = {};
    setCarrierClient({ stop: vi.fn(async () => Promise.reject(new Error('stop failed'))) }, g);
    setCarrierLastLaunch('tok', {}, g);
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    await relaunchWith(launch, undefined, g);
    expect(launch).toHaveBeenCalledTimes(1);
  });
});

describe('relaunchWith — the claim a plain launch defers to (#326)', () => {
  it('is published before the old client is stopped, carries it, and is released after the launch settled', async () => {
    const g = {};
    const seen: unknown[] = [];
    const previous = {
      stop: vi.fn(async () => {
        seen.push(getForeignCarrierRelaunchClaim(g));
      }),
    };
    setCarrierClient(previous, g);
    setCarrierLastLaunch('tok', {}, g);
    const next = { stop: vi.fn() };
    const launch = vi.fn(async () => {
      await Promise.resolve();
      seen.push(getForeignCarrierRelaunchClaim(g)); // after its first await: the claim is foreign again
      return next;
    });
    const result = await relaunchWith(launch, undefined, g);
    expect(result).toBe(next);
    const claim = seen[0] as { previous: unknown };
    expect(claim.previous).toBe(previous);
    expect(seen[1]).toBe(claim);
    expect(getForeignCarrierRelaunchClaim(g)).toBeUndefined();
    expect(getCarrier(g).relaunchClaim).toBeUndefined();
  });

  it("the relaunch's own launch call does not see it as a rival", async () => {
    const g = {};
    setCarrierLastLaunch('tok', {}, g);
    let during: unknown = 'unset';
    const launch = vi.fn(() => {
      during = getForeignCarrierRelaunchClaim(g);
      return { stop: vi.fn() };
    });
    await relaunchWith(launch, undefined, g);
    expect(during).toBeUndefined();
  });

  it('is already published while a launch in flight is awaited, and its `done` settles only after the relaunch', async () => {
    const g = {};
    let finish!: () => void;
    setCarrierPendingLaunch(new Promise<void>((r) => (finish = r)), g);
    setCarrierLastLaunch('tok', {}, g);
    const launch = vi.fn(() => ({ stop: vi.fn() }));
    const relaunching = relaunchWith(launch, undefined, g);
    const claim = getForeignCarrierRelaunchClaim(g);
    expect(claim).toBeDefined();
    let done = false;
    void claim?.done.then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    setCarrierPendingLaunch(undefined, g);
    finish();
    await relaunching;
    await claim?.done;
    expect(done).toBe(true);
  });

  it('is released when the relaunch fails: before launch(), and when the new launch throws', async () => {
    const g = {};
    await expect(relaunchWith(vi.fn(), undefined, g)).rejects.toThrow(/before launch/);
    expect(getForeignCarrierRelaunchClaim(g)).toBeUndefined();
    setCarrierLastLaunch('tok', {}, g);
    await expect(
      relaunchWith(
        () => {
          throw new Error('launch failed');
        },
        undefined,
        g,
      ),
    ).rejects.toThrow('launch failed');
    expect(getForeignCarrierRelaunchClaim(g)).toBeUndefined();
  });
});

describe('launch during a relaunch: what a synchronous plain launch is told and handed (#326)', () => {
  it('the message says a relaunch is in progress, that this call is ignored, that the handle is the stopping client and what to use', () => {
    expect(LAUNCH_DURING_RELAUNCH_MESSAGE).toContain('relaunch() is replacing the client');
    expect(LAUNCH_DURING_RELAUNCH_MESSAGE).toContain('IGNORED');
    expect(LAUNCH_DURING_RELAUNCH_MESSAGE).toContain('being stopped');
    expect(LAUNCH_DURING_RELAUNCH_MESSAGE).toContain('will not record');
    expect(LAUNCH_DURING_RELAUNCH_MESSAGE).toContain('relaunch() resolves to');
    expect(LAUNCH_DURING_RELAUNCH_MESSAGE).not.toContain('umbrella');
    expect(LAUNCH_DURING_RELAUNCH_MESSAGE).not.toContain('more than once');
  });

  it('clientBeingRelaunched: the stopping client while a relaunch owns an empty slot, otherwise undefined', () => {
    const g = {};
    expect(clientBeingRelaunched(g)).toBeUndefined(); // no relaunch
    const old = { stop: vi.fn() };
    const { claim, release } = openCarrierRelaunchClaim(g);
    expect(clientBeingRelaunched(g)).toBeUndefined(); // nothing was running
    claim.previous = old;
    expect(clientBeingRelaunched(g)).toBe(old);
    expect(runOwnRelaunchLaunch(g, () => clientBeingRelaunched(g), claim)).toBeUndefined(); // the relaunch's own launch
    const fresh = { stop: vi.fn() };
    setCarrierClient(fresh, g);
    expect(clientBeingRelaunched(g)).toBeUndefined(); // a client holds the slot: an ordinary repeat
    release();
  });

  it('defaults to the real carrier', () => {
    expect(clientBeingRelaunched()).toBeUndefined();
  });
});

describe('relaunchWith — overlapping relaunches (#326)', () => {
  it("a second relaunch that fails does not drop the first one's protection: a plain launch still defers to the first", async () => {
    const g = {};
    let finishStop!: () => void;
    const previous = {
      stop: vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            clearCarrierClient(previous, g); // like the client's stop(): the slot is freed at once, the drain takes its time
            finishStop = () => resolve(true);
          }),
      ),
    };
    setCarrierClient(previous, g);
    setCarrierLastLaunch('tok', {}, g);
    const next = { stop: vi.fn() };
    const first = relaunchWith(() => next, undefined, g);
    const second = relaunchWith(
      () => {
        throw new Error('second failed');
      },
      undefined,
      g,
    );
    await expect(second).rejects.toThrow('second failed');
    const claim = getForeignCarrierRelaunchClaim(g);
    expect(claim?.previous).toBe(previous); // the first relaunch's claim, still published
    finishStop();
    expect(await first).toBe(next);
    expect(getForeignCarrierRelaunchClaim(g)).toBeUndefined();
  });
});
