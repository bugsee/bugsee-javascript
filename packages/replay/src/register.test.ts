// @vitest-environment jsdom -- selector validation needs a DOM to parse against
import {
  type CaptureDataEntry,
  CaptureDataEntryBase,
  type CaptureProvider,
  type CaptureProviderInit,
  createBlackoutState,
} from '@bugsee/core';
import type { eventWithTime, recordOptions } from '@bugsee/rrweb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeReplay } from './encoder';
import type { ReplayRecorder, ReplayRecordFn } from './recorder';
import {
  canBuildCanvasWorker,
  type ReplayFileEncoders,
  type ReplayStreamEncoders,
  registerReplay,
} from './register';

function fakeClient() {
  const providers: CaptureProvider[] = [];
  return { addCaptureProvider: (p: CaptureProvider) => providers.push(p), providers };
}

function fakeRecord() {
  let options: recordOptions<eventWithTime> | undefined;
  const record = vi.fn((o: recordOptions<eventWithTime>) => {
    options = o;
    return vi.fn();
  });
  return { record, getOptions: () => options };
}

// `registerReplay` returns `undefined` in a DOM-less host. Every test below this line runs under jsdom,
// where it must return a real recorder — so failing that is a test failure, not a `?.` to be swallowed.
const mustRegister = (...args: Parameters<typeof registerReplay>): ReplayRecorder => {
  const recorder = registerReplay(...args);
  if (recorder === undefined) {
    throw new Error('registerReplay returned undefined despite a DOM being present');
  }
  return recorder;
};

const fakeInit = () =>
  ({
    captureAggregator: { addEntry: (_e: CaptureDataEntry) => {} },
  }) as unknown as CaptureProviderInit;

const gzipLazy = vi.hoisted(() => ({
  created: [] as Array<{
    options: unknown;
    start: () => void;
    stop: () => void;
    begin: () => unknown;
  }>,
}));
vi.mock('./gzip-worker-lazy', () => ({
  createLazyGzipWorker: (options: unknown) => {
    const handle = {
      options,
      start: vi.fn(),
      stop: vi.fn(),
      begin: vi.fn(() => undefined),
    };
    gzipLazy.created.push(handle);
    return handle;
  },
}));

describe('registerReplay compressionWorker (#482)', () => {
  const setup = (extra: Record<string, unknown>) => {
    gzipLazy.created.length = 0;
    const streamEncoders: ReplayStreamEncoders = {};
    const client = fakeClient();
    mustRegister(client, {}, { record: fakeRecord().record, streamEncoders, ...extra });
    return {
      client,
      streamEncoders,
      handle: gzipLazy.created[0] as never as Record<string, ReturnType<typeof vi.fn>> & {
        options: Record<string, unknown>;
      },
    };
  };

  it('builds no worker unless asked, or without a stream encoder to feed', () => {
    expect(setup({}).handle).toBeUndefined();
    gzipLazy.created.length = 0;
    mustRegister(fakeClient(), {}, { record: fakeRecord().record, compressionWorker: {} });
    expect(gzipLazy.created).toHaveLength(0);
  });

  it('starts the worker with the provider and stops it with the provider, on every cycle', () => {
    const { client, handle } = setup({ compressionWorker: {} });
    const provider = client.providers[0] as CaptureProvider;
    expect(handle.start).not.toHaveBeenCalled();
    provider.init(fakeInit());
    provider.start({ get: <T>(_k: string, f: T): T => f, has: () => false });
    expect(handle.start).toHaveBeenCalledTimes(1);
    provider.stop();
    expect(handle.stop).toHaveBeenCalledTimes(1);
    provider.start({ get: <T>(_k: string, f: T): T => f, has: () => false });
    expect(handle.start).toHaveBeenCalledTimes(2);
    provider.stop();
    expect(handle.stop).toHaveBeenCalledTimes(2);
  });

  it('does not start the worker when the provider was stopped from inside its own start()', () => {
    gzipLazy.created.length = 0;
    const client = fakeClient();
    let provider: CaptureProvider | undefined;
    const record = vi.fn(() => {
      provider?.stop(); // e.g. from onOpening, before record() returns
      return vi.fn();
    });
    mustRegister(client, {}, { record, streamEncoders: {}, compressionWorker: {} });
    provider = client.providers[0] as CaptureProvider;
    const handle = gzipLazy.created[0] as never as Record<string, ReturnType<typeof vi.fn>>;
    provider.init(fakeInit());
    provider.start({ get: <T>(_k: string, f: T): T => f, has: () => false });
    expect(handle.start).not.toHaveBeenCalled();
    expect(handle.stop).toHaveBeenCalledTimes(1);
  });

  it('releases the worker on stop even for a provider that was never started', () => {
    const { client, handle } = setup({ compressionWorker: {} });
    const provider = client.providers[0] as CaptureProvider;
    provider.stop();
    expect(handle.stop).toHaveBeenCalledTimes(1);
  });

  it('hands the worker its options and the error sink, and the stream encoder asks it for a job', () => {
    const onError = vi.fn();
    const policy = { createScriptURL: (u: string) => u };
    const { streamEncoders, handle } = setup({
      compressionWorker: { workerUrl: '/w.js', timeoutMs: 5, trustedTypesPolicy: policy },
      onError,
    });
    expect(handle.options).toEqual({
      workerUrl: '/w.js',
      timeoutMs: 5,
      trustedTypesPolicy: policy,
      onError,
    });
    const session = streamEncoders.replay?.begin({ start: undefined, end: 10 });
    void session?.write(new CaptureDataEntryBase('replay', 1, { type: 4, timestamp: 1, data: {} }));
    void session?.write(new CaptureDataEntryBase('replay', 1, { type: 2, timestamp: 1, data: {} }));
    expect(handle.begin).toHaveBeenCalledTimes(1);
  });
});

describe('registerReplay', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('registers the streaming replay encoder into the stream map when one is given, and not otherwise', async () => {
    const streamEncoders: ReplayStreamEncoders = {};
    mustRegister(fakeClient(), {}, { record: fakeRecord().record, streamEncoders });
    expect(typeof streamEncoders.replay?.begin).toBe('function');
    // It is the real encoder: a base in, a gzip out; and nothing is written when the map is not given.
    const session = streamEncoders.replay?.begin({ start: undefined, end: 1 });
    const chunks = [
      ...((await session?.write(
        new CaptureDataEntryBase('replay', 1, { type: 4, timestamp: 1 }),
      )) ?? []),
      ...((await session?.write(
        new CaptureDataEntryBase('replay', 1, { type: 2, timestamp: 1 }),
      )) ?? []),
      ...((await session?.end()) ?? []),
    ];
    expect(chunks[0]?.[0]).toBe(0x1f);
    const fileEncoders: ReplayFileEncoders = {};
    mustRegister(fakeClient(), fileEncoders, { record: fakeRecord().record });
    expect(fileEncoders.replay).toBe(encodeReplay);
  });

  it('installs the recorder capture-provider on the client + registers the replay.bin encoder', () => {
    const client = fakeClient();
    const fileEncoders: ReplayFileEncoders = {};
    const recorder = mustRegister(client, fileEncoders, { record: fakeRecord().record });

    expect(client.providers).toHaveLength(1);
    expect(client.providers[0]?.name).toBe('replay');
    expect(fileEncoders.replay).toBe(encodeReplay); // the shared map now encodes replay → replay.bin
    // The returned recorder exposes the blackout controls (for the caller to wire client.startBlackout).
    expect(typeof recorder.startBlackout).toBe('function');
    expect(typeof recorder.stopBlackout).toBe('function');
  });

  it("probes rrweb's patches once the recorder runs (here: jsdom's attachShadow, provoked on a detached <input>)", () => {
    const attachShadow = vi.spyOn(Element.prototype, 'attachShadow');
    try {
      const client = fakeClient();
      const fake = fakeRecord();
      mustRegister(client, {}, { record: fake.record });
      client.providers[0]?.init(fakeInit());
      expect(attachShadow).not.toHaveBeenCalled();
      client.providers[0]?.start({} as never);
      expect(fake.record).toHaveBeenCalledTimes(1);
      expect(attachShadow).toHaveBeenCalledTimes(1);
      expect(attachShadow.mock.contexts[0]).toBeInstanceOf(HTMLInputElement);
      expect((attachShadow.mock.contexts[0] as Element).isConnected).toBe(false);
      expect(attachShadow).toHaveBeenCalledWith({ mode: 'open' });
    } finally {
      attachShadow.mockRestore();
    }
  });

  // The recorder learns the probe RAN only through `done`: without it, every new recording would provoke the patches again.
  it('probes once per page: a recording restarted after the probe ran does not provoke the patches again', () => {
    const attachShadow = vi.spyOn(Element.prototype, 'attachShadow');
    try {
      const client = fakeClient();
      const fake = fakeRecord();
      mustRegister(client, {}, { record: fake.record });
      const provider = client.providers[0] as CaptureProvider;
      provider.init(fakeInit());
      provider.start({} as never);
      provider.stop?.();
      provider.start({} as never);
      expect(fake.record).toHaveBeenCalledTimes(2); // really a second recording
      expect(attachShadow).toHaveBeenCalledTimes(1);
    } finally {
      attachShadow.mockRestore();
    }
  });

  it('a page still loading: a recording that ends before `load` provokes nothing; the next recording probes', async () => {
    const attachShadow = vi.spyOn(Element.prototype, 'attachShadow');
    let readyState: DocumentReadyState = 'loading';
    Object.defineProperty(document, 'readyState', { configurable: true, get: () => readyState });
    try {
      const client = fakeClient();
      mustRegister(client, {}, { record: fakeRecord().record });
      const provider = client.providers[0] as CaptureProvider;
      provider.init(fakeInit());
      provider.start({} as never);
      provider.stop?.(); // before `load`: its probe is cancelled
      readyState = 'complete';
      window.dispatchEvent(new Event('load'));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(attachShadow).not.toHaveBeenCalled(); // nothing recording, nothing patched: nothing provoked
      provider.start({} as never);
      expect(attachShadow).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(document, 'readyState');
      attachShadow.mockRestore();
    }
  });

  it('threads the blackout gate into the recorder: a blackout active at registration never records', () => {
    const blackout = createBlackoutState();
    blackout.start();
    const client = fakeClient();
    const fake = fakeRecord();
    mustRegister(client, {}, { record: fake.record, blackout });
    client.providers[0]?.init(fakeInit());
    client.providers[0]?.start({} as never);
    expect(fake.record).not.toHaveBeenCalled();
    blackout.end();
    expect(fake.record).toHaveBeenCalledTimes(1);
  });

  it('reports a dropped invalid masking selector through the caller onError', () => {
    // Without this wiring the resolver's report has nowhere to go, and a developer's typo'd
    // selector is silently downgraded — which is how the original defect stayed invisible in the first place.
    const errors: unknown[] = [];
    registerReplay(
      fakeClient(),
      {},
      {
        record: fakeRecord().record,
        blockSelector: 'div[',
        onError: (e) => errors.push(e),
      },
    );
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain('blockSelector');
  });

  it('threads onError into the recorder: canvas given up after repeated blackout restarts is reported', () => {
    const blackout = createBlackoutState();
    const errors: unknown[] = [];
    const client = fakeClient();
    const fake = fakeRecord();
    registerReplay(
      client,
      {},
      {
        record: fake.record,
        blackout,
        onError: (e) => errors.push(e),
        canvas: {
          recordCanvas: true,
          sampling: { canvas: 2 },
          dataURLOptions: { type: 'image/webp', quality: 0.6 },
        },
      },
    );
    client.providers[0]?.init(fakeInit());
    client.providers[0]?.start({} as never);
    for (let i = 0; i < 6; i++) {
      blackout.start();
      blackout.end();
    }
    expect(errors.filter((e) => /canvas/i.test(String(e)))).toHaveLength(1);
  });

  it('builds the recorder with the fail-closed masking + checkoutEveryNms (started → rrweb record opts)', () => {
    const client = fakeClient();
    const rec = fakeRecord();
    const recorder = mustRegister(client, {}, { record: rec.record, checkoutEveryNms: 15_000 });
    // Start the installed provider (the fake client didn't) to observe the record() options.
    recorder.init(fakeInit());
    recorder.start({} as never);

    const o = rec.getOptions();
    expect(o?.maskAllInputs).toBe(true);
    expect(o?.maskAllText).toBe(true);
    expect(o?.checkoutEveryNms).toBe(15_000);
  });

  it('forwards adaptiveCheckout: the recorder then drives the cadence itself (rrweb gets no static interval)', () => {
    const rec = fakeRecord();
    Object.assign(rec.record, { takeFullSnapshot: vi.fn() });
    const recorder = mustRegister(
      fakeClient(),
      {},
      { record: rec.record, checkoutEveryNms: 15_000, adaptiveCheckout: { maxEveryNms: 60_000 } },
    );
    recorder.init(fakeInit());
    recorder.start({} as never);
    expect(rec.getOptions()?.checkoutEveryNms).toBeUndefined();
  });

  it('forwards masking option overrides (maskAllText:false → only Bugsee-marked text)', () => {
    const rec = fakeRecord();
    const recorder = mustRegister(fakeClient(), {}, { record: rec.record, maskAllText: false });
    recorder.init(fakeInit());
    recorder.start({} as never);
    expect(rec.getOptions()?.maskTextSelector).not.toBe('*');
    expect(rec.getOptions()?.maskTextSelector).toContain('.bugsee-mask');
  });

  // Round 22: a consumer's options were read raw.
  it('a revoked Proxy is no options: registers (fail-closed masking), never throws', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const client = fakeClient();
    expect(() => registerReplay(client, {}, proxy as never)).not.toThrow();
    expect(client.providers).toHaveLength(1);
  });

  it('an options CLASS: its #private-backed getters (record seam, masking) are read with the instance', () => {
    const rec = fakeRecord();
    class Options {
      readonly #record = rec.record;
      get record() {
        return this.#record;
      }
      get maskAllText(): boolean {
        return false;
      }
    }
    const recorder = mustRegister(fakeClient(), {}, new Options() as never);
    recorder.init(fakeInit());
    recorder.start({} as never);
    expect(rec.record).toHaveBeenCalled(); // the getter's record seam ran, not real rrweb
    expect(rec.getOptions()?.maskTextSelector).not.toBe('*'); // and `maskAllText: false` was honoured
  });

  it('defaults to the real @bugsee/rrweb record when no record seam is given', () => {
    // No `record` option → the default `rrwebRecord` branch. The provider is created (not started here, so
    // real rrweb never runs) — this exercises the `options.record ?? rrwebRecord` default.
    const client = fakeClient();
    expect(() => registerReplay(client, {})).not.toThrow();
    expect(client.providers).toHaveLength(1);
  });

  it('threads a canvas config through to the rrweb record options (opt-in canvas)', () => {
    const rec = fakeRecord();
    const recorder = mustRegister(
      fakeClient(),
      {},
      {
        record: rec.record,
        canvas: {
          recordCanvas: true,
          sampling: { canvas: 3 },
          dataURLOptions: { type: 'image/webp', quality: 0.5 },
        },
      },
    );
    recorder.init(fakeInit());
    recorder.start({} as never);

    const o = rec.getOptions();
    expect(o?.recordCanvas).toBe(true);
    expect(o?.sampling?.canvas).toBe(3);
    expect(o?.dataURLOptions).toEqual({ type: 'image/webp', quality: 0.5 });
  });

  // --- DOM-less hosts (SSR / pre-render) ---------------------------------------------------------
  //
  // Defence in depth. `@bugsee/browser` already refuses to even `import()` this module without a DOM (that
  // gate is what saves the ~56KB), but this module can still be reached DOM-less — a consumer importing
  // `@bugsee/replay` directly, or a bundler that resolves it eagerly instead of code-splitting. rrweb
  // records the DOM, so `record()` throws there; without this skip the throw escapes `registerReplay`.
  describe('without a DOM', () => {
    const noDom = () => vi.stubGlobal('document', undefined);

    it('no-ops: no provider installed, no encoder registered, record never called', () => {
      noDom();
      const client = fakeClient();
      const fileEncoders: ReplayFileEncoders = {};
      const rec = fakeRecord();

      const recorder = registerReplay(client, fileEncoders, { record: rec.record });

      expect(recorder).toBeUndefined(); // nothing to blackout — there is nothing recording
      expect(client.providers).toHaveLength(0); // the aggregator never sees a replay provider
      expect(fileEncoders.replay).toBeUndefined(); // and no report claims a replay.bin
      expect(rec.record).not.toHaveBeenCalled(); // rrweb was never started
    });

    it('does not throw, and stays SILENT — no onError', () => {
      noDom();
      const errors: unknown[] = [];
      expect(() =>
        registerReplay(
          fakeClient(),
          {},
          { record: fakeRecord().record, onError: (e) => errors.push(e) },
        ),
      ).not.toThrow();
      // A DOM-less host is a supported environment, not a misconfiguration, and replay is on by DEFAULT —
      // an onError here would fire on every server render. Same contract as @bugsee/capture's interceptors,
      // which return silently when their global is absent.
      expect(errors).toEqual([]);
    });

    it('stays silent even for a misconfiguration a DOM-ful launch WOULD report', () => {
      // The silence is unconditional, not "silent unless something else is also wrong": a typo'd selector
      // is reported through onError with a DOM (test above), and reported not at all without one, because
      // the skip returns before any masking is resolved.
      noDom();
      const errors: unknown[] = [];
      registerReplay(
        fakeClient(),
        {},
        { record: fakeRecord().record, blockSelector: 'div[', onError: (e) => errors.push(e) },
      );
      expect(errors).toEqual([]); // with a DOM this same call reports a dropped selector (test above)
    });

    it('positive control: the SAME call registers normally once the DOM is back', () => {
      // Proves the three zeros above come from the DOM probe and not from a broken fake or a stubbed-out
      // module — the identical arguments produce a provider + an encoder when `document` exists.
      noDom();
      const a = fakeClient();
      const encodersA: ReplayFileEncoders = {};
      expect(registerReplay(a, encodersA, { record: fakeRecord().record })).toBeUndefined();

      vi.unstubAllGlobals();
      const b = fakeClient();
      const encodersB: ReplayFileEncoders = {};
      expect(registerReplay(b, encodersB, { record: fakeRecord().record })).toBeDefined();
      expect(b.providers).toHaveLength(1);
      expect(encodersB.replay).toBe(encodeReplay);
    });
  });

  it('omits canvas by default (no canvas option → DOM-only record)', () => {
    const rec = fakeRecord();
    const recorder = mustRegister(fakeClient(), {}, { record: rec.record });
    recorder.init(fakeInit());
    recorder.start({} as never);
    expect(rec.getOptions()?.recordCanvas).toBeUndefined();
  });
});

describe("canBuildCanvasWorker (the recorder's Trusted Types probe)", () => {
  it('asks the record function, handing it the policy, and returns its answer', () => {
    const policy = (u: string) => u;
    const probe = vi.fn((_p?: unknown) => false);
    const record = Object.assign(vi.fn(), {
      canBuildCanvasWorker: probe,
    }) as unknown as ReplayRecordFn;
    expect(canBuildCanvasWorker(policy, record)).toBe(false);
    expect(probe).toHaveBeenCalledWith(policy);
    probe.mockReturnValue(true);
    expect(canBuildCanvasWorker(undefined, record)).toBe(true);
    expect(probe).toHaveBeenLastCalledWith(undefined);
  });

  it('a record function without the probe answers true (nothing is known to be refused)', () => {
    expect(canBuildCanvasWorker(undefined, vi.fn() as unknown as ReplayRecordFn)).toBe(true);
  });

  it('the vendored recorder has the probe (it really builds, and here cannot: no Worker)', () => {
    // jsdom has no Worker: the real probe answers false, where a bundle without the probe would answer true (the fallback)
    expect(canBuildCanvasWorker()).toBe(false);
  });
});
