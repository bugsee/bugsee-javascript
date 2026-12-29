import { BugseeOption, type EnvironmentEnvelope, type FileType } from '@bugsee/protocol';
import { createServiceContainer, defineService, serviceToken } from '@bugsee/service';
import { strFromU8, unzipSync } from '@bugsee/util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addReportAttachment, decodeRequestFromMarker } from './attachments';
import { BlackoutToken } from './blackout';
import { createMemoryBody } from './bundle-body';
import { createMemorySink } from './bundle-sink';
import { CaptureDataEntryBase } from './capture-data-entry';
import { createCaptureExporter } from './capture-exporter';
import { recoverReports } from './capture-recovery';
import {
  asInternalClient,
  type BugseeClient,
  createClient,
  defaultScheduler,
  type Scheduler,
  SchedulerToken,
} from './client';
import { type Clock, ClockToken } from './clock';
import {
  type CaptureProvider,
  type CaptureSnapshot,
  type CaptureStore,
  CaptureStoreToken,
  type DetectionProvider,
  type DetectionReportSink,
} from './contracts';
import { attachDisplayOnlyContext, buildCrashJson, type CrashJson } from './crash';
import { carryFloodNote, exemptFromFloodControl, floodNoteCount } from './detected-report-limiter';
import {
  type BundleStore,
  createDurableUploadPipeline,
  type IdentifiedBundle,
} from './durable-upload-pipeline';
import { BugseeError } from './errors';
import { type FilterableSpan, FiltersToken, type ReportHandler } from './filters';
import { runInNewContext } from './foreign-realm.test-helper';
import { BugseeStatus } from './launch-status';
import { LifecycleEvents } from './lifecycle-events';
import { createMemoryCaptureStore } from './memory-capture-store';
import { createMemoryChunkBackend } from './memory-chunk-backend';
import {
  COMMON_OPTION_DEFINITIONS,
  createOptionsContainer,
  DETECTED_REPORT_LIMIT_OPTION_KEY,
  IGNORE_ERRORS_OPTION_KEY,
  resolveLaunchOptions,
} from './options';
import { createPartitionedCaptureStore } from './partitioned-capture-store';
import type { ReportMarker, ReportMarkerStore } from './report-marker-store';
import {
  createReportingRequest,
  type Report,
  type ReportAttachmentInput,
  type ReportingRequest,
} from './reporting';
import { ContextProviderToken, type RequestContext } from './request-context';
import { markUrlFiltered } from './script-url-filter';
import { parseV8Stack, type StackFrame, setStackAppRoot } from './stack';
import { createStreamingCaptureStore } from './streaming-capture-store';
import {
  type Bundle,
  type UploadPipeline,
  UploadPipelineToken,
  type UploadResult,
} from './transport';
import type { TriggerPipeline } from './trigger-pipeline';

/** The runtime's process, structurally: only what a test listening for an unhandled rejection needs (no Node types here). */
type UnhandledHost = {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
};

/** A macrotask later, through the runtime's timer (no Node or DOM types here). */
const later = (ms: number): Promise<void> =>
  new Promise((resolve) =>
    (globalThis as unknown as { setTimeout: (fn: () => void, ms: number) => unknown }).setTimeout(
      resolve,
      ms,
    ),
  );

/** Test-only service token (mirrors how a real contract exports its token). */
const Svc = serviceToken<{ v: number }>('svc');

const getEnvironment = (): EnvironmentEnvelope => ({
  platform: { type: 'web', version: '1' },
  runtime: { type: 'web', version: '' },
  sdk: { version: '0', type: 'javascript' },
});

// Fixed-time clock so capture-entry timestamps are deterministic.
const fixedClock = (wall = 1000): Clock => ({ wallNow: () => wall, monotonicNow: () => 0 });
// The aggregator is write-only; read captured entries back via an exporter over the client's store.
const firstEntry = async (store: CaptureStore, type: FileType) =>
  (await createCaptureExporter(store).drain()).get(type)?.[0];

// Test-only extension typing so registerExt/ext is exercised (services use tokens — see `Svc`).
declare module '@bugsee/types' {
  interface NameExtensionMapping {
    demo: { ping(): string };
  }
}

const captureProvider = (name: string): CaptureProvider => ({
  name,
  init: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
});
const detectionProvider = (name: string): DetectionProvider => ({
  name,
  start: vi.fn(),
  stop: vi.fn(),
});

describe('createClient — wiring', () => {
  it('exposes a working operation dispatcher', () => {
    const client = createClient();
    const seen: string[] = [];
    client.operations.registerObserver((o) => seen.push(o.type));
    client.operations.onOperation({ type: 'http', timestamp: 1 });
    expect(seen).toEqual(['http']);
  });

  it('exposes a working capture aggregator', async () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const client = createClient({ captureStore: store });
    client.captureAggregator.addEntry(new CaptureDataEntryBase('log', 1, { msg: 'hi' }));
    expect((await createCaptureExporter(store).drain()).get('log')).toHaveLength(1);
  });
});

describe('createClient — request context', () => {
  it('stamps captured entries with the active context when a contextProvider is injected', async () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const ctx: RequestContext = {
      contextId: 'ctx-1',
      trace: {
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        sampled: true,
      },
    };
    const client = createClient({
      captureStore: store,
      contextProvider: { getCurrent: () => ctx },
    });
    client.captureAggregator.addEntry(new CaptureDataEntryBase('log', 1, { msg: 'hi' }));
    expect((await firstEntry(store, 'log'))?.data).toEqual({
      msg: 'hi',
      context_id: 'ctx-1',
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
      span_id: '00f067aa0ba902b7',
    });
  });

  it('registers the injected contextProvider as a resolvable service', () => {
    const provider = { getCurrent: () => undefined };
    const client = createClient({ contextProvider: provider });
    expect(client.getService(ContextProviderToken)).toBe(provider);
  });

  it('does not stamp or register a provider by default (today’s behavior)', async () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const client = createClient({ captureStore: store });
    client.captureAggregator.addEntry(new CaptureDataEntryBase('log', 1, { msg: 'hi' }));
    expect((await firstEntry(store, 'log'))?.data).toEqual({ msg: 'hi' });
    expect(
      client.getServiceProvider(ContextProviderToken).getImmediate({ optional: true }),
    ).toBeNull();
  });

  it('merges the active request context (context_id + user) into the reported bundle', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const ctx: RequestContext = {
      contextId: 'ctx-9',
      user: 'req@x.com',
      attributes: { route: '/pay' },
    };
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      contextProvider: { getCurrent: () => ctx },
    });
    await client.logException(new Error('boom'));
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    expect(bundle.request.context_id).toBe('ctx-9');
    expect(bundle.request.email).toBe('req@x.com');
  });

  it('captures the context at SUBMIT time, not assembly time (survives ALS detachment)', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    let phase = 'submit';
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      // The submit reads the context in the turn logException is called; a (wrong) assembly-time read would see 'later-ctx'.
      contextProvider: { getCurrent: () => ({ contextId: `${phase}-ctx` }) },
    });
    const pending = client.logException(new Error('boom'));
    phase = 'later';
    await pending;
    expect((enqueue.mock.calls[0]?.[0] as Bundle).request.context_id).toBe('submit-ctx');
  });

  it('reports no context_id when no context is active at submit', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      contextProvider: { getCurrent: () => undefined },
    });
    await client.logException(new Error('boom'));
    expect((enqueue.mock.calls[0]?.[0] as Bundle).request.context_id).toBeUndefined();
  });

  it('a throwing contextProvider degrades to no context — never breaks reporting', async () => {
    // The provider is integrator-replaceable; a custom binding whose getCurrent() throws must read
    // as "no active context" at submit, not propagate out of logException into the application.
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      contextProvider: {
        getCurrent: (): RequestContext => {
          throw new Error('custom provider broken');
        },
      },
    });
    await client.logException(new Error('boom')); // must not throw…
    expect((enqueue.mock.calls[0]?.[0] as Bundle).request.context_id).toBeUndefined(); // …and reports clean
  });

  // Round 20 item 3: the request context is the application's object. A throwing accessor (attributes, user, trace), a revoked trace
  // or a contextId that is not a string LOST the report (`{ok:false}`, no onError): the submit read it raw and assembly spread it.
  // It is now read ONCE at submit into a plain snapshot; only the broken field is left out, told once, and the report is sent.
  describe('a request context the application broke (round 20)', () => {
    const throwingGetter = (target: object, name: string): object =>
      Object.defineProperty(target, name, {
        enumerable: true,
        get() {
          throw new Error(`${name} getter`);
        },
      });
    const revoked = (): object => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return proxy;
    };
    const send = async (context: unknown) => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const onError = vi.fn();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        onError,
        contextProvider: { getCurrent: () => context as RequestContext },
      });
      client.setUserIdentifier('global@x.com');
      const result = await client.logException(new Error('in a request'));
      const bundle = enqueue.mock.calls[0]?.[0] as Bundle | undefined;
      const files = bundle === undefined ? {} : unzipSync(bundle.body as Uint8Array);
      const manifest = files['manifest.json']
        ? JSON.parse(strFromU8(files['manifest.json']))
        : undefined;
      const told = onError.mock.calls.map(([e]) => String((e as Error)?.message ?? e));
      return { result, bundle, manifest, told, enqueue };
    };

    it('a throwing attributes getter: sent with the id, user and trace, told once', async () => {
      const context = throwingGetter(
        {
          contextId: 'c1',
          user: 'req@x.com',
          trace: {
            traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
            spanId: '00f067aa0ba902b7',
            sampled: true,
          },
        },
        'attributes',
      );
      const { result, bundle, manifest, told } = await send(context);
      expect(result).toEqual({ ok: true });
      expect(bundle?.request).toMatchObject({
        context_id: 'c1',
        email: 'req@x.com',
        trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
        span_id: '00f067aa0ba902b7',
      });
      expect(manifest.attrs).toEqual({});
      expect(told).toEqual(['Request context attributes cannot be read: not sent']);
    });

    it('a throwing user getter: sent with the global user and the context attributes, told once', async () => {
      const context = throwingGetter({ contextId: 'c1', attributes: { tenant: 'acme' } }, 'user');
      const { result, bundle, manifest, told } = await send(context);
      expect(result).toEqual({ ok: true });
      expect(bundle?.request.context_id).toBe('c1');
      expect(bundle?.request.email).toBe('global@x.com');
      expect(manifest.attrs).toEqual({ tenant: 'acme' });
      expect(told).toEqual(['Request context user cannot be read: not sent']);
    });

    it('a throwing trace getter / a revoked trace: sent with the id, no trace, told once', async () => {
      for (const context of [
        throwingGetter({ contextId: 'c1' }, 'trace'),
        { contextId: 'c1', trace: revoked() },
      ]) {
        const { result, bundle, told } = await send(context);
        expect(result).toEqual({ ok: true });
        expect(bundle?.request.context_id).toBe('c1');
        expect(bundle && 'trace_id' in bundle.request).toBe(false);
        expect(told).toEqual(['Request context trace cannot be read: not sent']);
      }
    });

    it('a contextId that is not a string: sent without context_id, told once', async () => {
      const { result, bundle, told } = await send({
        contextId: {
          toString() {
            throw new Error('cid');
          },
        },
        user: 'req@x.com',
      });
      expect(result).toEqual({ ok: true });
      expect(bundle && 'context_id' in bundle.request).toBe(false);
      expect(bundle?.request.email).toBe('req@x.com');
      expect(told).toEqual(['Request context contextId is not a string: not sent']);
    });

    it('a revoked context: sent with nothing of it, every unreadable field told in ONE error', async () => {
      const { result, bundle, manifest, told } = await send(revoked());
      expect(result).toEqual({ ok: true });
      expect(bundle && 'context_id' in bundle.request).toBe(false);
      expect(bundle?.request.email).toBe('global@x.com');
      expect(manifest.attrs).toEqual({});
      expect(told).toEqual([
        'Request context contextId cannot be read: not sent; Request context trace cannot be read: not sent; Request context owner cannot be read: not sent; Request context user cannot be read: not sent; Request context attributes cannot be read: not sent',
      ]);
    });

    it('a user that is not a string: the global user is sent (it never suppresses it), told once', async () => {
      const { result, bundle, told } = await send({ contextId: 'c1', user: { email: 'x' } });
      expect(result).toEqual({ ok: true });
      expect(bundle?.request.email).toBe('global@x.com');
      expect(told).toEqual(['Request context user is not a string: not sent']);
    });

    it('a context that is not an object: sent as no context, told once', async () => {
      const { result, bundle, told } = await send(42);
      expect(result).toEqual({ ok: true });
      expect(bundle && 'context_id' in bundle.request).toBe(false);
      expect(told).toEqual(['Request context is not an object: not sent']);
    });

    it('reads the context at SUBMIT into a copy: what the app does to it afterwards is not what the report carries', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const context = { contextId: 'c1', user: 'req@x.com', attributes: { tenant: 'acme' } };
      let attributeReads = 0;
      const counted = Object.defineProperty({ ...context }, 'attributes', {
        enumerable: true,
        get() {
          attributeReads += 1;
          return context.attributes;
        },
      });
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        contextProvider: { getCurrent: () => counted as RequestContext },
      });
      const pending = client.logException(new Error('boom'));
      context.attributes.tenant = 'changed later';
      await pending;
      const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
      const manifest = JSON.parse(
        strFromU8(unzipSync(bundle.body as Uint8Array)['manifest.json'] as Uint8Array),
      );
      expect(manifest.attrs).toEqual({ tenant: 'acme' });
      expect(attributeReads).toBe(1); // read ONCE, at submit
    });
  });
});

describe('createClient — registration seams', () => {
  it('registers a capture provider (delegates to the coordinator; duplicate name throws)', () => {
    const client = createClient();
    client.addCaptureProvider(captureProvider('network'));
    expect(() => client.addCaptureProvider(captureProvider('network'))).toThrow(
      /already registered/,
    );
  });

  it('registers a detection provider (duplicate name throws)', () => {
    const client = createClient();
    client.addDetectionProvider(detectionProvider('crash'));
    expect(() => client.addDetectionProvider(detectionProvider('crash'))).toThrow(
      /already registered/,
    );
  });

  it('registers and retrieves an extension API', () => {
    const client = createClient();
    const api = { ping: () => 'pong' };
    client.registerExt('demo', api);
    expect(client.ext('demo')).toBe(api);
    expect(client.ext('demo').ping()).toBe('pong');
  });
});

describe('createClient — internal service container (DI)', () => {
  it('lazily instantiates a registered service exactly once (singleton)', () => {
    const factory = vi.fn(() => ({ v: 7 }));
    const client = createClient();
    client.addService(defineService(Svc, factory));
    expect(client.getService(Svc)).toEqual({ v: 7 });
    expect(client.getService(Svc)).toBe(client.getService(Svc));
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('resolves a service registered AFTER getServiceProvider (late registration)', async () => {
    const client = createClient();
    const pending = client.getServiceProvider(Svc).get();
    client.addService(defineService(Svc, () => ({ v: 9 })));
    expect(await pending).toEqual({ v: 9 });
  });

  it('uses an injected container when provided', () => {
    const container = createServiceContainer();
    container.addService(defineService(Svc, () => ({ v: 42 })));
    const client = createClient({ services: container });
    expect(client.getService(Svc)).toEqual({ v: 42 });
  });

  it('registers the provided captureStore as a resolvable service', () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const client = createClient({ captureStore: store });
    expect(client.getService(CaptureStoreToken)).toBe(store); // same instance the aggregator uses
  });

  it('registers the default in-memory captureStore as a service when none is provided', () => {
    const client = createClient();
    const store = client.getService(CaptureStoreToken);
    // it is the SAME store the aggregator writes to (drains what was added)
    client.captureAggregator.addEntry(new CaptureDataEntryBase('log', 1, { msg: 'hi' }));
    return createCaptureExporter(store)
      .drain()
      .then((parts) => expect(parts.get('log')).toHaveLength(1));
  });

  it('registers the resolved clock and scheduler as services', () => {
    const clock = fixedClock(1234);
    const scheduler = { setInterval: () => 'h', clearInterval: () => {} };
    const client = createClient({ clock, scheduler });
    expect(client.getService(ClockToken)).toBe(clock);
    expect(client.getService(SchedulerToken)).toBe(scheduler);
  });

  it('registers the uploadPipeline as a service when one is provided', () => {
    const uploadPipeline = {
      enqueue: async () => ({ ok: true }),
      flush: async () => true,
      drop: () => {},
    };
    const client = createClient({ uploadPipeline });
    expect(client.getService(UploadPipelineToken)).toBe(uploadPipeline);
  });

  it('does not register an uploadPipeline service when none is provided', () => {
    const client = createClient();
    expect(() => client.getService(UploadPipelineToken)).toThrow();
  });
});

describe('createClient — redaction filters', () => {
  const memStore = () => createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
  const drainType = async (store: CaptureStore, type: FileType) =>
    (await createCaptureExporter(store).drain()).get(type) ?? [];

  it('set* write the filters service (the same instance the capture pipeline reads)', () => {
    const client = createClient();
    const nf = (e: { url: string }) => e as never;
    client.setNetworkEventFilter(nf as never);
    expect(client.getService(FiltersToken).network).toBe(nf);
    client.setNetworkEventFilter(null);
    expect(client.getService(FiltersToken).network).toBeNull();
  });

  it('setBreadcrumbFilter mutates, drops, and clears', async () => {
    const store = memStore();
    const client = createClient({ captureStore: store });
    client.setBreadcrumbFilter((b) => ({ ...b, message: 'redacted' }));
    client.addBreadcrumb({ message: 'secret' });
    expect((await drainType(store, 'breadcrumbs'))[0]?.data).toMatchObject({ message: 'redacted' });
    client.setBreadcrumbFilter(() => null); // drop
    client.addBreadcrumb({ message: 'gone' });
    expect(await drainType(store, 'breadcrumbs')).toHaveLength(1); // dropped one not added
    client.setBreadcrumbFilter(null); // cleared → passes through
    client.addBreadcrumb({ message: 'kept' });
    expect(await drainType(store, 'breadcrumbs')).toHaveLength(2);
  });

  it('setLogEventFilter mutates or drops logs', async () => {
    const store = memStore();
    const client = createClient({ captureStore: store });
    client.setLogEventFilter((e) => (e.message.includes('drop') ? null : { ...e, message: 'X' }));
    client.log('keep me');
    client.log('please drop');
    const logs = await drainType(store, 'log');
    expect(logs).toHaveLength(1);
    expect((logs[0]?.data as { message: string }).message).toBe('X');
  });

  it('a throwing filter drops the event and routes to onError once', async () => {
    const store = memStore();
    const onError = vi.fn();
    const client = createClient({ captureStore: store, onError });
    client.setBreadcrumbFilter(() => {
      throw new Error('bad scrubber');
    });
    client.addBreadcrumb({ message: 'x' });
    expect((await createCaptureExporter(store).drain()).size).toBe(0); // dropped (privacy-safe)
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('setReportHandler before mutates the report; a null veto blocks the upload', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    client.setReportHandler({
      before: (r) => {
        r.report.summary = 'masked';
        return r;
      },
    });
    await client.logException(new Error('boom'));
    expect((enqueue.mock.calls[0]?.[0] as Bundle).request.summary).toBe('masked');

    client.setReportHandler({ before: () => null }); // veto
    expect(await client.logException(new Error('veto'))).toEqual({ ok: false });
    expect(enqueue).toHaveBeenCalledTimes(1); // no second enqueue
  });

  // A JavaScript `before` can set a value the upload contract does not declare. The report is the incident: it is SENT, with the nearest
  // valid value, and the application is told (the collector rejects an unknown issue type; severity 'urgent' went out as none).
  it('a `before` that sets a severity, type, label or mechanism the contract does not declare: sent with valid ones, and told', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const onError = vi.fn();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, onError });
    client.setReportHandler({
      before: (r) => {
        Object.assign(r.report, { severity: 'urgent', type: 'banana', labels: ['ok', 1] });
        Object.assign(r.source, { mechanism: 'mine' });
        return r;
      },
    });
    await client.logException(new Error('boom'));
    expect(enqueue).toHaveBeenCalledTimes(1);
    const request = (enqueue.mock.calls[0]?.[0] as Bundle).request;
    expect(request).toMatchObject({
      type: 'error', // what its trigger (`error`) gives
      severity: 3, // the default of an error: high
      labels: ['ok'],
      source: { type: 'error', mechanism: 'programmatic' },
    });
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      [
        'Report type "banana" is not an issue type: sent as "error"',
        'Report labels: 1 of 2 entries are not strings: not sent',
        'Report severity "urgent" is not a severity name: sent as "high"',
        'Report source mechanism "mine" is not a mechanism: sent as "programmatic"',
      ].join('; '), // ONE diagnostic per assembly
    ]);
  });

  it.each([
    ['reportDefaultErrorPriority', 'error', 'low', 1],
    ['reportDefaultCrashPriority', 'crash', 'medium', 2],
    ['reportDefaultBugPriority', 'bug', 'critical', 4],
  ] as const)('a severity outside the contract is sent as the CONFIGURED %s', async (option, type, configured, wire) => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      onError,
      launchOptions: resolveLaunchOptions(
        { [option]: configured },
        COMMON_OPTION_DEFINITIONS,
        onError,
      ).options,
    });
    client.setReportHandler({
      before: (r) => {
        Object.assign(r.report, { type, severity: 'urgent' });
        return r;
      },
    });
    await client.logException(new Error('boom'));
    expect((enqueue.mock.calls[0]?.[0] as Bundle).request).toMatchObject({ type, severity: wire });
    expect(onError.mock.calls.map(([e]) => String((e as Error).message))).toEqual([
      `Report severity "urgent" is not a severity name: sent as "${configured}"`,
    ]);
  });
});

describe('createClient — identity & attributes', () => {
  it('round-trips and clears the user identifier', () => {
    const client = createClient();
    expect(client.getUserIdentifier()).toBeNull();
    client.setUserIdentifier('user-1');
    expect(client.getUserIdentifier()).toBe('user-1');
    client.clearUserIdentifier();
    expect(client.getUserIdentifier()).toBeNull();
  });

  it('round-trips, reads, and clears attributes', () => {
    const client = createClient();
    expect(client.getAttribute('k')).toBeUndefined();
    client.setAttribute('k', 1);
    client.setAttribute('j', 'x');
    expect(client.getAttribute('k')).toBe(1);
    expect(client.getAllAttributes()).toEqual({ k: 1, j: 'x' });
    client.clearAttribute('k');
    expect(client.getAttribute('k')).toBeUndefined();
    client.clearAllAttributes();
    expect(client.getAllAttributes()).toEqual({});
  });

  it('uses a separate environment per client instance', () => {
    const a = createClient();
    const b = createClient();
    a.setUserIdentifier('only-a');
    expect(b.getUserIdentifier()).toBeNull();
  });
});

describe('createClient — capture entry points', () => {
  it('addBreadcrumb pushes a breadcrumbs entry stamped from the clock', async () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const client = createClient({ captureStore: store, clock: fixedClock(1000) });
    client.addBreadcrumb({ message: 'clicked', category: 'ui' });
    const entry = await firstEntry(store, 'breadcrumbs');
    expect(entry?.timestamp).toBe(1000);
    expect(entry?.data).toEqual({ message: 'clicked', category: 'ui', timestamp: 1000 });
  });

  it('addBreadcrumb honors an explicit timestamp', async () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const client = createClient({ captureStore: store, clock: fixedClock(1000) });
    client.addBreadcrumb({ message: 'x', timestamp: 42 });
    const entry = await firstEntry(store, 'breadcrumbs');
    expect(entry?.timestamp).toBe(42);
    expect((entry?.data as { timestamp: number }).timestamp).toBe(42);
  });

  // The wire level is NUMERIC (mobile parity: 1=Error … 5=Verbose). The
  // console-CAPTURE path was fixed and left `client.log()` — the manual API users are told to call — shipping the
  // string name. These two tests asserted `level: 'info'` and `level: 'error'`, so they pinned the defect
  // in place; the e2e upload contract is what finally named it.
  it('log pushes a log entry whose level is the NUMERIC wire value', async () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const client = createClient({ captureStore: store, clock: fixedClock(1000) });
    client.log('hello');
    expect((await firstEntry(store, 'log'))?.data).toEqual({
      timestamp: 1000,
      level: 3, // 'info' (1=Error, 2=Warning, 3=Info, 4=Debug, 5=Verbose)
      source: 'logger',
      message: 'hello',
    });
  });

  it('log honors an explicit level and timestamp, still encoding the level', async () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const client = createClient({ captureStore: store, clock: fixedClock(1000) });
    client.log('boom', 'error', 7);
    expect((await firstEntry(store, 'log'))?.data).toEqual({
      timestamp: 7,
      level: 1, // 'error'
      source: 'logger',
      message: 'boom',
    });
  });

  it('passes an ALREADY-numeric level through unchanged', async () => {
    // The API accepts both, so the encoder must be idempotent — re-encoding a number would corrupt it.
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const client = createClient({ captureStore: store, clock: fixedClock(1000) });
    client.log('n', 2);
    expect((await firstEntry(store, 'log'))?.data).toMatchObject({ level: 2 });
  });

  it('shows the LOG FILTER the friendly name, not the wire number', async () => {
    // A user's filter is application code written against the documented API, where levels are names.
    // Encoding before the filter would silently break every `level === 'error'` check ever written.
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const seen: unknown[] = [];
    const client = createClient({ captureStore: store, clock: fixedClock(1000) });
    const filters = client.getService(FiltersToken);
    filters.log = (e) => {
      seen.push(e.level);
      return e;
    };
    client.log('boom', 'error');
    expect(seen).toEqual(['error']);
    expect((await firstEntry(store, 'log'))?.data).toMatchObject({ level: 1 });
  });

  it('event pushes an events.user entry with params', async () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const client = createClient({ captureStore: store, clock: fixedClock(1000) });
    client.event('checkout', { total: 9 });
    expect((await firstEntry(store, 'events.user'))?.data).toEqual({
      timestamp: 1000,
      name: 'checkout',
      params: { total: 9 },
    });
  });

  it('event omits params when not provided', async () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const client = createClient({ captureStore: store, clock: fixedClock(1000) });
    client.event('opened');
    expect((await firstEntry(store, 'events.user'))?.data).toEqual({
      timestamp: 1000,
      name: 'opened',
    });
  });

  it('trace pushes a traces.user entry with name and value', async () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const client = createClient({ captureStore: store, clock: fixedClock(1000) });
    client.trace('fps', 60);
    expect((await firstEntry(store, 'traces.user'))?.data).toEqual({
      timestamp: 1000,
      name: 'fps',
      value: 60,
    });
  });

  it('routes each entry to its own file type', async () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const client = createClient({ captureStore: store, clock: fixedClock(1000) });
    client.addBreadcrumb({ message: 'b' });
    client.log('l');
    client.event('e');
    client.trace('t', 1);
    const snap = await createCaptureExporter(store).drain();
    expect([...snap.keys()].sort()).toEqual(['breadcrumbs', 'events.user', 'log', 'traces.user']);
  });
});

const gatedCaptureProvider = (name: string, controllingOption?: string): CaptureProvider => ({
  name,
  ...(controllingOption !== undefined ? { controllingOption } : {}),
  init: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
});

function capturingDetector(name: string) {
  let captured: DetectionReportSink | undefined;
  const provider: DetectionProvider = {
    name,
    start: vi.fn((_client, report: DetectionReportSink) => {
      captured = report;
    }),
    stop: vi.fn(),
  };
  return { provider, fire: (request: ReportingRequest) => captured?.(request) };
}

function fakeUpload() {
  const flush = vi.fn(async () => true);
  const enqueue = vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
  const uploadPipeline: UploadPipeline = { enqueue, flush, drop: vi.fn() };
  return { uploadPipeline, flush, enqueue };
}

/**
 * Let every already-queued microtask run — enough for `submitReport`'s settle handler, which is a
 * plain `.then` on the report promise. A `vi.waitFor` cannot express "and then nothing happened".
 */
const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

function fakeMarkers() {
  const put = vi.fn<(marker: ReportMarker) => void | Promise<void>>();
  const remove = vi.fn<(id: string) => void>();
  const store: ReportMarkerStore = { put, list: () => [], remove };
  return { store, put, remove };
}

describe('createClient — file encoders', () => {
  it('threads fileEncoders into bundle assembly (a binary file type → bytes, not JSON)', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      // Inject a `replay` entry at report time + a binary encoder for it (mirrors @bugsee/replay's wiring).
      reportSnapshots: [() => [new CaptureDataEntryBase('replay', 1, { e: 1 })]],
      fileEncoders: { replay: (payloads) => new Uint8Array([7, payloads.length]) },
    });
    await client.logException(new Error('x'));
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    expect(unzipSync(bundle.body as Uint8Array)['replay.bin']).toEqual(new Uint8Array([7, 1])); // encoder output, stored raw
  });
});

describe('createClient — streaming export', () => {
  const mutableClock = (start: number) => {
    let now = start;
    const clock: Clock = { wallNow: () => now, monotonicNow: () => now };
    return {
      clock,
      set: (v: number) => {
        now = v;
      },
    };
  };
  const filesOf = (bundle: Bundle) => unzipSync(bundle.body as Uint8Array);
  const manifestOf = (bundle: Bundle) =>
    JSON.parse(strFromU8(filesOf(bundle)['manifest.json'] as Uint8Array)) as {
      time: { start: number; end: number };
      files: Array<{ filename: string }>;
    };

  it('exports the capture window: older records are trimmed and the manifest starts at the window start', async () => {
    const t = mutableClock(100_000);
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: 5000, clock: t.clock });
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      captureStore: store,
      clock: t.clock,
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
    });
    client.captureAggregator.addEntry(new CaptureDataEntryBase('log', 100_000, { msg: 'old' }));
    t.set(103_000);
    client.captureAggregator.addEntry(new CaptureDataEntryBase('log', 103_000, { msg: 'new' }));
    t.set(106_000);
    await client.logException(new Error('x'));
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    expect(manifestOf(bundle).time).toEqual({ start: 101_000, end: 106_000 });
    const logs = JSON.parse(strFromU8(filesOf(bundle)['logs.json'] as Uint8Array)) as Array<{
      msg: string;
    }>;
    expect(logs.map((l) => l.msg)).toEqual(['new']);
  });

  it('lets a started provider prepare the snapshot: it gets the recording window, writes land and returned entries ride along as extras', async () => {
    const t = mutableClock(100_000);
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: 5000, clock: t.clock });
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      captureStore: store,
      clock: t.clock,
      maxRecordingTime: 5,
      reportSnapshots: [
        () => [new CaptureDataEntryBase('log', 106_000, { msg: 'snapshot-source' })],
      ],
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
    });
    const windows: unknown[] = [];
    client.addCaptureProvider({
      name: 'seeder',
      init: () => {},
      start: () => {},
      stop: () => {},
      prepareSnapshot: (w) => {
        windows.push(w);
        client.captureAggregator.addEntry(
          new CaptureDataEntryBase('log', w.end, { msg: 'written' }),
        );
        return [new CaptureDataEntryBase('log', w.start, { msg: 'returned' })];
      },
    });
    client.launch();
    t.set(106_000);
    await client.logException(new Error('x'));
    expect(windows).toEqual([{ start: 101_000, end: 106_000 }]);
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    const logs = JSON.parse(strFromU8(filesOf(bundle)['logs.json'] as Uint8Array)) as Array<{
      msg: string;
    }>;
    expect(logs.map((l) => l.msg)).toEqual(
      expect.arrayContaining(['written', 'returned', 'snapshot-source']),
    );
  });

  it('keeps a carried seed, clamped to the manifest start, when the clock ticks between the window read and the snapshot', async () => {
    let now = 100_000;
    const clock: Clock = { wallNow: () => (now += 1), monotonicNow: () => now }; // every read advances 1 ms
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: 5000, clock });
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      captureStore: store,
      clock,
      maxRecordingTime: 5,
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
    });
    client.addCaptureProvider({
      name: 'seeder',
      init: () => {},
      start: () => {},
      stop: () => {},
      prepareSnapshot: (w) => [
        new CaptureDataEntryBase('traces.system', w.start, {
          timestamp: w.start,
          name: 'app_state',
          value: 'background',
        }),
      ],
    });
    client.launch();
    await client.logException(new Error('x'));
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    const rows = JSON.parse(
      strFromU8(filesOf(bundle)['traces.system.json'] as Uint8Array),
    ) as Array<{
      timestamp: number;
      name: string;
    }>;
    const seed = rows.find((r) => r.name === 'app_state');
    expect(seed).toBeDefined();
    // the store's range starts a ms after the window start (the clock advanced); the seed is moved up to the manifest start
    expect(seed?.timestamp).toBe(manifestOf(bundle).time.start);
  });

  it('takes the snapshot window from the resolved Duration option when one is set', async () => {
    const t = mutableClock(100_000);
    const { uploadPipeline } = fakeUpload();
    const client = createClient({
      clock: t.clock,
      launchOptions: createOptionsContainer({ [BugseeOption.Duration]: 20 }),
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
    });
    const windows: unknown[] = [];
    client.addCaptureProvider({
      name: 'w',
      init: () => {},
      start: () => {},
      stop: () => {},
      prepareSnapshot: (w) => void windows.push(w),
    });
    client.launch();
    await client.logException(new Error('x'));
    expect(windows).toEqual([{ start: 80_000, end: 100_000 }]);
  });

  it('ends the manifest at the snapshot a report dialog froze, not at the later Send', async () => {
    const t = mutableClock(100_000);
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: 5000, clock: t.clock });
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      captureStore: store,
      clock: t.clock,
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
    });
    t.set(102_000);
    const prepared = client.prepareUpload();
    await flushMicrotasks();
    t.set(109_000); // the person sits in the dialog for 7 s
    await prepared?.send({ summary: 's' });
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    expect(manifestOf(bundle).time.end).toBe(102_000);
  });

  it('threads streamEncoders, which win over fileEncoders and see the window plan', async () => {
    const t = mutableClock(100_000);
    const { uploadPipeline, enqueue } = fakeUpload();
    const plans: unknown[] = [];
    const client = createClient({
      clock: t.clock,
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportSnapshots: [() => [new CaptureDataEntryBase('replay', 100_000, { e: 1 })]],
      fileEncoders: { replay: () => new Uint8Array([1]) },
      streamEncoders: {
        replay: {
          begin: (plan) => {
            plans.push(plan);
            return { write: () => [new Uint8Array([9, 9])], end: () => [] };
          },
        },
      },
    });
    await client.logException(new Error('x'));
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    expect(Array.from(filesOf(bundle)['replay.bin'] as Uint8Array)).toEqual([9, 9]);
    expect(plans).toHaveLength(1);
  });

  it('releases the store snapshot once the report is built', async () => {
    const store = createMemoryCaptureStore({});
    const release = vi.fn();
    const realSnapshot = store.snapshot.bind(store);
    store.snapshot = (options) => {
      const snapshot = realSnapshot(options);
      return { ...snapshot, release: () => (release(), snapshot.release()) };
    };
    const { uploadPipeline } = fakeUpload();
    const client = createClient({
      captureStore: store,
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
    });
    await client.logException(new Error('x'));
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('hands a non-memory sink body to the upload as a body, and plain bytes for the default sink', async () => {
    const body = createMemoryBody([new Uint8Array([1])]);
    const lazy = { ...body, peek: () => undefined };
    const sink = {
      open: () => ({
        write: () => {},
        finish: async () => lazy,
        abort: () => {},
      }),
    };
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      bundleSink: sink,
    });
    await client.logException(new Error('x'));
    expect((enqueue.mock.calls[0]?.[0] as Bundle).body).toBe(lazy);

    const plain = fakeUpload();
    const client2 = createClient({
      uploadPipeline: plain.uploadPipeline,
      appToken: 'tok',
      getEnvironment,
    });
    await client2.logException(new Error('x'));
    expect(ArrayBuffer.isView((plain.enqueue.mock.calls[0]?.[0] as Bundle).body)).toBe(true);
  });

  it('a failing snapshot source AND a throwing onError: the report still ships and the snapshot is released once', async () => {
    const store = createMemoryCaptureStore({});
    const release = vi.fn();
    const realSnapshot = store.snapshot.bind(store);
    store.snapshot = (options) => {
      const snapshot = realSnapshot(options);
      return { ...snapshot, release: () => (release(), snapshot.release()) };
    };
    const { uploadPipeline } = fakeUpload();
    const client = createClient({
      captureStore: store,
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportSnapshots: [() => Promise.reject(new Error('source failed'))],
      onError: () => {
        throw new Error('the error sink itself fails');
      },
    });
    await expect(client.logException(new Error('x'))).resolves.toEqual({ ok: true });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('a sink that cannot even open (unwritable export dir) still ships the report, through memory', async () => {
    const sink = { open: () => Promise.reject(new Error('EACCES: export dir')) };
    const onError = vi.fn();
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      bundleSink: sink,
      onError,
      reportSnapshots: [() => [new CaptureDataEntryBase('viewtree', 1, { v: 1 })]],
    });
    const result = await client.logException(new Error('x'));
    expect(result).toEqual({ ok: true });
    expect(onError).toHaveBeenCalled();
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    expect(ArrayBuffer.isView(bundle.body)).toBe(true); // built in memory, not through the failed sink
    expect(Object.keys(filesOf(bundle))).toContain('request.json');
    expect(Object.keys(filesOf(bundle))).toContain('viewtree.json'); // the report-time snapshot survives
  });

  it('releases the live snapshot when building the report fails before the assembler has it', async () => {
    const store = createMemoryCaptureStore({});
    const release = vi.fn();
    const realSnapshot = store.snapshot.bind(store);
    store.snapshot = (options) => {
      const snapshot = realSnapshot(options);
      return { ...snapshot, release: () => (release(), snapshot.release()) };
    };
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      captureStore: store,
      uploadPipeline,
      appToken: 'tok',
      getEnvironment: () => {
        throw new Error('environment getter failed');
      },
    });
    const result = await client.logException(new Error('x'));
    expect(result.ok).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('a sink that cannot write costs the data, not the report: the request still ships and the failure is reported', async () => {
    let attempts = 0;
    const sink = {
      open: () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            write: () => {
              throw new Error('disk full');
            },
            finish: async () => createMemoryBody([]),
            abort: () => {},
          };
        }
        return createMemorySink().open();
      },
    };
    const onError = vi.fn();
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      bundleSink: sink,
      onError,
    });
    client.captureAggregator.addEntry(
      new CaptureDataEntryBase('log', 1, { msg: 'lost with the export' }),
    );
    const result = await client.logException(new Error('x'));
    expect(result).toEqual({ ok: true });
    expect(onError).toHaveBeenCalled();
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    expect(Object.keys(filesOf(bundle))).toContain('request.json');
    expect(filesOf(bundle)['logs.json']).toBeUndefined();
  });

  it('a sink that cannot write: request.json is built twice, its field fixes are told ONCE', async () => {
    let attempts = 0;
    const sink = {
      open: () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            write: () => {
              throw new Error('disk full');
            },
            finish: async () => createMemoryBody([]),
            abort: () => {},
          };
        }
        return createMemorySink().open();
      },
    };
    const onError = vi.fn();
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      bundleSink: sink,
      onError,
    });
    client.setReportHandler({
      before: (r) => {
        Object.assign(r.report, { severity: 'urgent' });
        return r;
      },
    });
    client.captureAggregator.addEntry(new CaptureDataEntryBase('log', 1, { msg: 'm' }));
    expect(await client.logException(new Error('x'))).toEqual({ ok: true });
    expect(attempts).toBe(1); // the retry builds in memory, not through the failed sink
    expect((enqueue.mock.calls[0]?.[0] as Bundle).request.severity).toBe(3);
    const told = onError.mock.calls.map(([e]) => String((e as Error).message));
    expect(told.filter((t) => t.includes('is not a severity name'))).toEqual([
      'Report severity "urgent" is not a severity name: sent as "high"',
    ]);
    expect(told.filter((t) => t.includes('disk full'))).toHaveLength(1); // the failure itself is still told
  });

  // The first attempt fails after request.json (its field fix told) and before the members (an attachment named like a bundle member):
  // the retry tells the fix again (left out, told once) and the attachment for the FIRST time (told, never swallowed with the repeats).
  it('a sink that fails mid-way: what only the retry reached is told, what the first attempt told is not repeated', async () => {
    let attempts = 0;
    const sink = {
      open: () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            write: () => {
              throw new Error('disk full');
            },
            finish: async () => createMemoryBody([]),
            abort: () => {},
          };
        }
        return createMemorySink().open();
      },
    };
    const onError = vi.fn();
    const { uploadPipeline } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      bundleSink: sink,
      onError,
    });
    client.setReportHandler({
      before: (r) => {
        // a report attachment named like a bundle member is skipped by assembly's members step, which the first attempt never reached
        Object.assign(r.report, {
          severity: 'urgent',
          attachments: [{ name: 'request.json', data: 'x' }],
        });
        return r;
      },
    });
    // Enough records that the failed write is seen while the data is still being read, before the members are built.
    for (let i = 0; i < 200; i++) {
      client.captureAggregator.addEntry(new CaptureDataEntryBase('log', i + 1, { msg: `m${i}` }));
    }
    expect(await client.logException(new Error('x'))).toEqual({ ok: true });
    const told = onError.mock.calls.map(([e]) => String((e as Error).message));
    expect(told.filter((t) => t.includes('is not a severity name'))).toHaveLength(1);
    expect(told.filter((t) => t.startsWith('Report attachment skipped'))).toEqual([
      'Report attachment skipped: "request.json" is not a usable, unused bundle file name',
    ]);
    expect(told.indexOf('disk full')).toBeLessThan(
      told.findIndex((t) => t.startsWith('Report attachment skipped')),
    );
  });

  // Round 22: what the first attempt told was keyed by its message CUT at 1,024 characters, so a different, long tell of the retry that
  // shared those 1,024 characters was taken for a repeat and swallowed. Keyed on the whole text now.
  it('a sink that fails at finish: two long DIFFERENT tells sharing 1,024 characters are both told, a repeat is not', async () => {
    let attempts = 0;
    const sink = {
      open: () => {
        attempts += 1;
        const opened = createMemorySink().open();
        return attempts === 1
          ? {
              ...opened,
              finish: async () => {
                throw new Error('disk full');
              },
            }
          : opened;
      },
    };
    const onError = vi.fn();
    const { uploadPipeline, enqueue } = fakeUpload();
    const shared = 'u'.repeat(2000);
    let writes = 0;
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      bundleSink: sink,
      onError,
      // a report-time entry: both attempts encode it, and each encoding tells a record it could not write
      reportSnapshots: [() => [new CaptureDataEntryBase('replay', 1, { e: 1 })]],
      streamEncoders: {
        replay: {
          begin: () => ({
            write: () => {
              writes += 1;
              throw new Error(`${shared}${writes}`);
            },
            end: () => [],
          }),
        },
      },
    });
    expect(await client.logException(new Error('x'))).toEqual({ ok: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(writes).toBe(2);
    const told = onError.mock.calls.map(([e]) => String((e as Error).message));
    expect(told.filter((t) => t.startsWith(shared))).toEqual([`${shared}1`, `${shared}2`]);
    expect(told.filter((t) => t === 'disk full')).toHaveLength(1);
  });

  it('a sink that fails to OPEN, before anything is told: the rebuilt request tells its field fixes, once', async () => {
    const sink = {
      open: () => {
        throw new Error('export dir gone');
      },
    };
    const onError = vi.fn();
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      bundleSink: sink,
      onError,
    });
    client.setReportHandler({
      before: (r) => {
        Object.assign(r.report, { severity: 'urgent' });
        return r;
      },
    });
    expect(await client.logException(new Error('x'))).toEqual({ ok: true });
    expect((enqueue.mock.calls[0]?.[0] as Bundle).request.severity).toBe(3);
    const told = onError.mock.calls.map(([e]) => String((e as Error).message));
    expect(told.filter((t) => t.includes('is not a severity name'))).toEqual([
      'Report severity "urgent" is not a severity name: sent as "high"',
    ]);
    expect(told.filter((t) => t.includes('export dir gone'))).toHaveLength(1);
  });

  it('a report dialog keeps the capture as of when it was opened, with the window it covered, and releases the snapshot at once', async () => {
    const t = mutableClock(100_000);
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: 5000, clock: t.clock });
    const release = vi.fn();
    const realSnapshot = store.snapshot.bind(store);
    store.snapshot = (options) => {
      const snapshot = realSnapshot(options);
      return { ...snapshot, release: () => (release(), snapshot.release()) };
    };
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      captureStore: store,
      clock: t.clock,
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
    });
    client.captureAggregator.addEntry(new CaptureDataEntryBase('log', 100_500, { msg: 'before' }));
    t.set(102_000);
    const prepared = client.prepareUpload();
    await flushMicrotasks();
    expect(release).toHaveBeenCalledTimes(1); // frozen: read out, so an abandoned dialog pins nothing
    t.set(150_000);
    client.captureAggregator.addEntry(new CaptureDataEntryBase('log', 150_000, { msg: 'after' }));
    await prepared?.send({ summary: 's' });
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    const logs = JSON.parse(strFromU8(filesOf(bundle)['logs.json'] as Uint8Array)) as Array<{
      msg: string;
    }>;
    expect(logs.map((l) => l.msg)).toEqual(['before']);
    expect(manifestOf(bundle).time.start).toBe(100_000); // the window as it was frozen, not as of Send
  });

  it('a frozen capture that cannot be read releases the snapshot and falls back to a live one', async () => {
    const store = createMemoryCaptureStore({});
    let first = true;
    const release = vi.fn();
    const realSnapshot = store.snapshot.bind(store);
    store.snapshot = (options) => {
      const snapshot = realSnapshot(options);
      if (first) {
        first = false;
        return {
          ...snapshot,
          stream: () => ({
            next: () => Promise.reject(new Error('unreadable')),
            return: async () => ({ done: true as const, value: undefined }),
            [Symbol.asyncIterator]() {
              return this;
            },
          }),
          release: () => (release(), snapshot.release()),
        };
      }
      return snapshot;
    };
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      captureStore: store,
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
    });
    client.captureAggregator.addEntry(new CaptureDataEntryBase('log', Date.now(), { msg: 'live' }));
    const prepared = client.prepareUpload();
    await flushMicrotasks();
    expect(await prepared?.send({ summary: 's' })).toEqual({ ok: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1); // the unreadable snapshot was released, not left pinned
    const logs = JSON.parse(
      strFromU8(filesOf(enqueue.mock.calls[0]?.[0] as Bundle)['logs.json'] as Uint8Array),
    ) as Array<{ msg: string }>;
    expect(logs.map((l) => l.msg)).toEqual(['live']); // and the report fell back to a live capture
  });
});

describe('createClient — crash.json', () => {
  const crashOf = (bundle: Bundle) =>
    JSON.parse(strFromU8(unzipSync(bundle.body as Uint8Array)['crash.json'] as Uint8Array));

  it('logException writes a structured crash.json (handled) into the bundle', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    const err = new Error('boom');
    err.stack = 'Error: boom\n    at handleClick (app.min.js:1:2345)';
    await client.logException(err);
    const crash = crashOf(enqueue.mock.calls[0]?.[0] as Bundle);
    expect(crash.exception_type).toBe('error');
    expect(crash.handled).toBe(true);
    expect(crash.exception.name).toBe('Error');
    expect(crash.exception.reason).toBe('boom');
    expect(crash.exception.frames[0].trace).toBe('at handleClick (app.min.js:1:2345)');
    expect(crash.exception.frames[0].data).toEqual({
      source: 'app.min.js',
      member: 'handleClick',
      line: 1,
      column: 2345,
    });
  });

  it('gives a thrown NON-Error the caller\u2019s frames, not an empty list', async () => {
    // `logException('a string')` shipped `frames: []`, and the backend only emits a grouping
    // signature when it has a top frame (worker/crash/managed/common.py:88) \u2014 so each occurrence
    // became a new issue rather than another event. This test calls through a named function so the
    // caller is identifiable in the resulting frames.
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    async function applicationCode(): Promise<void> {
      await client.logException('a string throwable');
    }
    await applicationCode();
    const crash = crashOf(enqueue.mock.calls[0]?.[0] as Bundle);
    expect(crash.exception.name).toBe('String');
    expect(crash.exception.frames.length).toBeGreaterThan(0);
    // The caller is present and the SDK boundary is not.
    const members = crash.exception.frames.map(
      (f: { data?: { member?: string } }) => f.data?.member,
    );
    expect(members).toContain('applicationCode');
    // The PUBLIC wrapper (`Object.logException`) used to be frame 0. Frame 0 IS the application.
    expect(members[0]).toBe('applicationCode');
    expect(members.some((m: string | undefined) => m?.includes('logException'))).toBe(false);
  });

  it.each([
    ['false', false],
    ['a plain object (an Angular HttpErrorResponse)', { status: 500 }],
    ['a string', 'payment failed'],
  ])('stamps the debug_id of the caller’s bundle onto the frames of a thrown NON-Error: %s', async (_label, thrown) => {
    // The injected build stub registers `new Error().stack` per bundle; its top frame is the bundle's own file, which is
    // THIS file here. The worker symbolicates by per-frame `debug_id` and a frame without one ships minified, with
    // the report still `ready`: this is the shape of an Angular `ErrorHandler` getting `false`.
    const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
    const prev = g._bugseeDebugIds;
    g._bugseeDebugIds = { [new Error().stack as string]: 'dbg-bundle' };
    try {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
      async function applicationCode(): Promise<void> {
        await client.logException(thrown);
      }
      await applicationCode();
      const crash = crashOf(enqueue.mock.calls[0]?.[0] as Bundle);
      const frame = crash.exception.frames.find(
        (f: { data?: { member?: string } }) => f.data?.member === 'applicationCode',
      );
      expect(frame?.debug_id).toBe('dbg-bundle');
    } finally {
      if (prev === undefined) delete g._bugseeDebugIds;
      else g._bugseeDebugIds = prev;
    }
  });

  it('skipFrames on a non-Error counts from the APPLICATION frame, not the SDK wrapper', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    async function applicationCode(): Promise<void> {
      await client.logException('str', { skipFrames: 1 });
    }
    await applicationCode();
    const crash = crashOf(enqueue.mock.calls[0]?.[0] as Bundle);
    const frames = crash.exception.frames as { hidden?: boolean; data?: { member?: string } }[];
    expect(frames[0]?.data?.member).toBe('applicationCode');
    expect(frames[0]?.hidden).toBe(true);
    expect(frames[1]?.hidden).not.toBe(true);
  });

  it('the fallback (no Error.captureStackTrace) also starts at the application frame', async () => {
    const original = (Error as { captureStackTrace?: unknown }).captureStackTrace;
    (Error as { captureStackTrace?: unknown }).captureStackTrace = undefined;
    try {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
      async function applicationCode(): Promise<void> {
        await client.logException('str');
      }
      await applicationCode();
      const crash = crashOf(enqueue.mock.calls[0]?.[0] as Bundle);
      expect(crash.exception.frames[0].data.member).toBe('applicationCode');
    } finally {
      (Error as { captureStackTrace?: unknown }).captureStackTrace = original;
    }
  });

  describe('an Error whose stack was stripped (round 16, U1)', () => {
    const stripped = (message: string): Error => {
      const error = new Error(message);
      error.stack = '';
      return error;
    };

    it('is located by the CALLER, like a thrown non-Error: two call sites of one message no longer group together', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
      async function checkout(): Promise<void> {
        await client.logException(stripped('declined'));
      }
      async function refund(): Promise<void> {
        await client.logException(stripped('declined'));
      }
      await checkout();
      await refund();
      const first = crashOf(enqueue.mock.calls[0]?.[0] as Bundle).exception;
      const second = crashOf(enqueue.mock.calls[1]?.[0] as Bundle).exception;
      expect(first.frames[0].data.member).toBe('checkout');
      expect(second.frames[0].data.member).toBe('refund');
      expect(first.reason).toBe('declined');
      expect(first.name).toBe('Error');
    });

    it('the fallback (no Error.captureStackTrace) also starts at the application frame', async () => {
      const original = (Error as { captureStackTrace?: unknown }).captureStackTrace;
      (Error as { captureStackTrace?: unknown }).captureStackTrace = undefined;
      try {
        const { uploadPipeline, enqueue } = fakeUpload();
        const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
        async function applicationCode(): Promise<void> {
          await client.logException(stripped('x'));
        }
        await applicationCode();
        const crash = crashOf(enqueue.mock.calls[0]?.[0] as Bundle);
        expect(crash.exception.frames[0].data.member).toBe('applicationCode');
      } finally {
        (Error as { captureStackTrace?: unknown }).captureStackTrace = original;
      }
    });

    it('an adapter-supplied call site ships behind the message-keyed marker, as for a non-Error', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
      const callSiteStack = 'Error\n    at layer (/app/node_modules/express/lib/layer.js:95:5)';
      await asInternalClient(client).logException(stripped('card declined'), { callSiteStack });
      const frames = crashOf(enqueue.mock.calls[0]?.[0] as Bundle).exception.frames;
      expect(frames.map((f: { trace: string }) => f.trace)[0]).toBe('at card declined (<unknown>)');
      expect(frames[1].data.member).toBe('layer');
      expect(frames).toHaveLength(2);
    });

    it('the call site of an Error is taken LAZILY: a supplied one is never parsed for an Error with frames of its own', async () => {
      const { uploadPipeline } = fakeUpload();
      const parsed: string[] = [];
      const stackParser = (stack: string) => {
        parsed.push(stack);
        return parseV8Stack(stack);
      };
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, stackParser });
      const callSiteStack = 'Error\n    at supplied (/app/supplied.js:1:1)';
      await asInternalClient(client).logException(new Error('own'), { callSiteStack });
      expect(parsed).not.toContain(callSiteStack);
      // A stripped one asks for it.
      const stripped = new Error('none');
      stripped.stack = '';
      await asInternalClient(client).logException(stripped, { callSiteStack });
      expect(parsed).toContain(callSiteStack);
    });

    it('an Error with frames of its own keeps them; the call site is not taken', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
      function thrower(): Error {
        return new Error('own');
      }
      const error = thrower();
      async function caller(): Promise<void> {
        await client.logException(error);
      }
      await caller();
      const frames = crashOf(enqueue.mock.calls[0]?.[0] as Bundle).exception.frames;
      expect(frames[0].data.member).toBe('thrower');
    });

    it('no call site at all (a parser that finds none): the message marker still locates it', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        stackParser: () => [],
      });
      await client.logException(stripped('lonely'));
      const frames = crashOf(enqueue.mock.calls[0]?.[0] as Bundle).exception.frames;
      expect(frames.map((f: { trace: string }) => f.trace)).toEqual(['at lonely (<unknown>)']);
    });

    it('a CAUSE with no stack is not given the call site (only the reported Error is)', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
      const error = stripped('outer');
      (error as { cause?: unknown }).cause = stripped('inner');
      async function site(): Promise<void> {
        await client.logException(error);
      }
      await site();
      const exception = crashOf(enqueue.mock.calls[0]?.[0] as Bundle).exception;
      expect(exception.frames[0].data.member).toBe('site');
      expect(exception.cause.frames.map((f: { trace: string }) => f.trace)).toEqual([
        'at inner (<unknown>)',
      ]);
    });
  });

  it('an adapter-supplied callSiteStack (captured at call time) locates a non-Error report', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    const callSiteStack =
      'Error\n    at checkout (/app/checkout.js:12:3)\n    at main (/app/main.js:1:1)';
    await asInternalClient(client).logException('card declined', { callSiteStack });
    const crash = crashOf(enqueue.mock.calls[0]?.[0] as Bundle);
    expect(crash.exception.frames[0].trace).toBe('at card declined (<unknown>)');
    expect(crash.exception.frames[1].data.member).toBe('checkout');
    expect(crash.exception.frames).toHaveLength(3);
  });

  it('an adapter-supplied callSiteStack ships as CONTEXT behind a reason-keyed marker (its frames are the framework, not the fault)', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    const callSiteStack = 'Error\n    at layer (/app/node_modules/express/lib/layer.js:95:5)';
    await asInternalClient(client).logException('card declined', { callSiteStack });
    const frames = crashOf(enqueue.mock.calls[0]?.[0] as Bundle).exception.frames;
    expect(frames).toHaveLength(2);
    expect(frames[0].trace).toBe('at card declined (<unknown>)'); // the locator the backend groups on
    expect(frames[1].data.member).toBe('layer'); // the framework frame is still shipped
  });

  it('an EMPTY callSiteStack means "no usable call site": the marker alone locates the report', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    await asInternalClient(client).logException('boom', { callSiteStack: '' });
    const frames = crashOf(enqueue.mock.calls[0]?.[0] as Bundle).exception.frames;
    expect(frames.map((f: { trace: string }) => f.trace)).toEqual(['at boom (<unknown>)']);
  });

  it('a callSiteStack that fails to parse costs the location, not the report', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const stackParser = vi.fn(() => {
      throw new Error('parser blew up');
    });
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, stackParser });
    await asInternalClient(client).logException('x', { callSiteStack: 'whatever' });
    const crash = crashOf(enqueue.mock.calls[0]?.[0] as Bundle);
    expect(crash.exception.frames.map((f: { trace: string }) => f.trace)).toEqual([
      'at x (<unknown>)',
    ]); // only the marker
  });

  it('an adapter-supplied extraDescription is appended to the description', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    await asInternalClient(client).logException('plain', {
      extraDescription: 'React component stack:\n  at App',
    });
    const descriptionOf = (call: number): string | undefined =>
      (
        JSON.parse(
          strFromU8(
            unzipSync(enqueue.mock.calls[call]?.[0]?.body as Uint8Array)[
              'request.json'
            ] as Uint8Array,
          ),
        ) as { description?: string }
      ).description;
    // exactly the extra text: no `undefined\n` prefix from a missing base description
    expect(descriptionOf(0)).toBe('React component stack:\n  at App');
    const withCause = Object.assign(new Error('outer'), { cause: 'inner' });
    await asInternalClient(client).logException(withCause, { extraDescription: 'EXTRA-LINE' });
    const body = JSON.stringify(enqueue.mock.calls[1]?.[0]);
    expect(body).toContain('Caused by: inner\\nEXTRA-LINE');
    await asInternalClient(client).logException('another', { extraDescription: '' });
    expect(descriptionOf(2)).toBeUndefined(); // an empty extra adds nothing
  });

  it('the wrapper callSite wins over a caller-supplied one', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    async function applicationCode(): Promise<void> {
      await client.logException('str', {
        callSite: { boundary: () => undefined, sdkFrames: 0 },
      } as never);
    }
    await applicationCode();
    const crash = crashOf(enqueue.mock.calls[0]?.[0] as Bundle);
    expect(crash.exception.frames[0].data.member).toBe('applicationCode');
  });

  it('uses the injected stackParser (browser passes its multi-engine parser)', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const stackParser = vi.fn(() => [{ function: 'fn', file: 'x.js', line: 5, column: 6 }]);
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, stackParser });
    await client.logException(new Error('e'));
    expect(stackParser).toHaveBeenCalled();
    const crash = crashOf(enqueue.mock.calls[0]?.[0] as Bundle);
    expect(crash.exception.frames[0].data).toEqual({
      source: 'x.js',
      member: 'fn',
      line: 5,
      column: 6,
    });
  });

  describe('logException domain and skipFrames', () => {
    const stacked = () => {
      const err = new Error('boom');
      err.stack =
        'Error: boom\n    at wrapper (a.js:1:1)\n    at inner (b.js:2:2)\n    at app (c.js:3:3)';
      return err;
    };
    const run = async (opts: Record<string, unknown>) => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const onError = vi.fn();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, onError });
      await client.logException(stacked(), opts);
      return { crash: crashOf(enqueue.mock.calls[0]?.[0] as Bundle), onError };
    };

    it('writes exception.domain, the field the Android worker folds into the signature', async () => {
      const { crash, onError } = await run({ domain: 'checkout ' });
      expect(crash.exception.domain).toBe('checkout '); // verbatim, not trimmed
      expect(onError).not.toHaveBeenCalled();
    });

    it('omits domain when not given', async () => {
      const { crash } = await run({});
      expect('domain' in crash.exception).toBe(false);
      expect(crash.exception.frames.some((f: { hidden?: boolean }) => f.hidden)).toBe(false);
    });

    it('ignores a non-string or empty domain and warns through onError', async () => {
      for (const bad of [42, '', {}]) {
        const { crash, onError } = await run({ domain: bad });
        expect('domain' in crash.exception).toBe(false);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(String(onError.mock.calls[0]?.[0])).toContain('domain');
      }
    });

    it('marks the top skipFrames frames hidden, so grouping skips them but they stay visible', async () => {
      const { crash } = await run({ skipFrames: 2 });
      const f = crash.exception.frames as { trace: string; hidden?: boolean }[];
      expect(f).toHaveLength(3);
      expect(f.map((x) => x.hidden)).toEqual([true, true, undefined]);
    });

    it('clamps skipFrames to frames.length - 1 so a location always remains; 0 hides none', async () => {
      const all = await run({ skipFrames: 99 });
      const hidden = all.crash.exception.frames.map((x: { hidden?: boolean }) => x.hidden);
      expect(hidden).toEqual([true, true, undefined]); // 3 frames: the last one stays visible
      expect(all.onError).toHaveBeenCalledTimes(1);
      expect(String(all.onError.mock.calls[0]?.[0])).toContain('skipFrames');
      const exact = await run({ skipFrames: 3 }); // == frames.length also clamps
      expect(exact.crash.exception.frames.map((x: { hidden?: boolean }) => x.hidden)).toEqual([
        true,
        true,
        undefined,
      ]);
      expect(exact.onError).toHaveBeenCalledTimes(1);
      const inRange = await run({ skipFrames: 2 }); // frames.length - 1: no clamp, no warning
      expect(inRange.onError).not.toHaveBeenCalled();
      const none = await run({ skipFrames: 0 });
      expect(none.crash.exception.frames.some((x: { hidden?: boolean }) => x.hidden)).toBe(false);
      expect(none.onError).not.toHaveBeenCalled();
    });

    it('caps domain at 150 characters and says so once', async () => {
      const { crash, onError } = await run({ domain: 'd'.repeat(151) });
      expect(crash.exception.domain).toBe('d'.repeat(150));
      expect(onError).toHaveBeenCalledTimes(1);
      const ok = await run({ domain: 'd'.repeat(150) });
      expect(ok.crash.exception.domain).toBe('d'.repeat(150));
      expect(ok.onError).not.toHaveBeenCalled();
    });

    it('does not cut a surrogate pair in half when capping domain', async () => {
      const { crash } = await run({ domain: `${'d'.repeat(149)}\u{1F600}` });
      expect(crash.exception.domain).toBe('d'.repeat(149));
    });

    it('skipFrames on a stackless throwable keeps one frame visible', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const onError = vi.fn();
      // A parser that finds no call site either: the message marker is its one frame.
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        onError,
        stackParser: () => [],
      });
      const err = new Error('x');
      err.stack = 'Error: x';
      await client.logException(err, { skipFrames: 5 });
      const crash = crashOf(enqueue.mock.calls[0]?.[0] as Bundle);
      expect(crash.exception.frames).toHaveLength(1);
      expect(crash.exception.frames.some((x: { hidden?: boolean }) => x.hidden)).toBe(false);
      // Located by its caller (round 16 U1): every frame but the last may be hidden.
      const located = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, onError });
      const again = new Error('x');
      again.stack = 'Error: x';
      await located.logException(again, { skipFrames: 1_000 });
      const frames = crashOf(enqueue.mock.calls[1]?.[0] as Bundle).exception.frames as {
        hidden?: boolean;
      }[];
      expect(frames.length).toBeGreaterThan(1);
      expect(frames.filter((x) => !x.hidden)).toHaveLength(1);
      expect(frames.at(-1)?.hidden).not.toBe(true);
    });

    it('ignores an invalid skipFrames (negative, fractional, non-number) and warns', async () => {
      for (const bad of [-1, 1.5, '2', Number.NaN]) {
        const { crash, onError } = await run({ skipFrames: bad });
        expect(crash.exception.frames.some((x: { hidden?: boolean }) => x.hidden)).toBe(false);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(String(onError.mock.calls[0]?.[0])).toContain('skipFrames');
      }
    });

    it('applies to a non-Error throwable too', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
      await client.logException('str', { domain: 'd', skipFrames: 1 });
      const crash = crashOf(enqueue.mock.calls[0]?.[0] as Bundle);
      expect(crash.exception.domain).toBe('d');
      expect(crash.exception.frames[0].hidden).toBe(true);
    });
  });

  it('still writes a crash.json for a non-Error logException, with a synthetic exception', async () => {
    // A bundle with no crash.json produced an issue the backend could only answer with "Crash data
    // for the issue was not found" — present, counted, unusable. Non-Error throwables are ordinary
    // JS, and `logException` accepts them.
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    await client.logException('just a string');
    const files = unzipSync((enqueue.mock.calls[0]?.[0] as Bundle).body as Uint8Array);
    expect('crash.json' in files).toBe(true);
    const crash = JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as {
      handled: boolean;
      exception: { name: string; reason: string };
    };
    expect(crash.exception).toMatchObject({ name: 'String', reason: 'just a string' });
    expect(crash.handled).toBe(true); // logException is a caught exception
  });

  it('summarises a non-Error object by its class and contents, never "[object Object]"', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    await client.logException({ code: 'E_QUOTA' });
    const files = unzipSync((enqueue.mock.calls[0]?.[0] as Bundle).body as Uint8Array);
    const request = JSON.parse(strFromU8(files['request.json'] as Uint8Array)) as {
      summary: string;
    };
    expect(request.summary).toBe('Object: {"code":"E_QUOTA"}');
  });
});

describe('createClient — report identity is snapshotted at submit time', () => {
  // Assembly runs DETACHED from the call that reported: the trigger pipeline awaits the capture drain
  // (and any report snapshots) before it builds the bundle. Reading the global attributes / user
  // identifier at that point reads whatever the app has done to them in the meantime — so
  // `logException(e)` followed by `clearAllAttributes()` uploaded an empty `manifest.attrs`, and the
  // recovery marker (which HAS always snapshotted at submit) disagreed with the live upload of the
  // very same report. The request context was already snapshotted at submit for exactly this reason;
  // these two were left reading live.
  const assembledFrom = (enqueue: ReturnType<typeof fakeUpload>['enqueue'], call = 0) => {
    const files = unzipSync((enqueue.mock.calls[call]?.[0] as Bundle).body as Uint8Array);
    return {
      attrs: (
        JSON.parse(strFromU8(files['manifest.json'] as Uint8Array)) as {
          attrs: Record<string, unknown>;
        }
      ).attrs,
      email: (JSON.parse(strFromU8(files['request.json'] as Uint8Array)) as { email?: string })
        .email,
    };
  };

  it('uploads the attributes + user identifier that were live when logException was CALLED', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    client.setAttribute('k', 1);
    client.setAttribute('tier', 'gold');
    client.setUserIdentifier('u@e.com');

    // Report, then mutate the global state in the SAME synchronous turn — assembly has not run yet.
    const pending = client.logException(new Error('boom'));
    client.clearAllAttributes();
    client.clearUserIdentifier();
    await pending;

    expect(assembledFrom(enqueue)).toEqual({ attrs: { k: 1, tier: 'gold' }, email: 'u@e.com' });
  });

  it('gives each report ITS OWN snapshot when attributes change between two reports', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });

    client.setAttribute('step', 'first');
    const first = client.logException(new Error('one'));
    client.setAttribute('step', 'second');
    const second = client.logException(new Error('two'));
    client.setAttribute('step', 'third'); // after BOTH — must reach neither
    await Promise.all([first, second]);

    expect(assembledFrom(enqueue, 0).attrs).toEqual({ step: 'first' });
    expect(assembledFrom(enqueue, 1).attrs).toEqual({ step: 'second' });
  });

  it('agrees with the recovery marker written for the same report', async () => {
    // The marker is what a recovered (crashed-before-upload) report carries. If the live upload reads
    // later state, the same incident is described two different ways depending on how it was delivered.
    const { uploadPipeline, enqueue } = fakeUpload();
    const { store, put } = fakeMarkers();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });
    client.setAttribute('k', 1);
    client.setUserIdentifier('u@e.com');

    const pending = client.logException(new Error('boom'));
    client.clearAllAttributes();
    client.clearUserIdentifier();
    await pending;

    const marker = put.mock.calls[0]?.[0] as ReportMarker;
    const assembled = assembledFrom(enqueue);
    expect(assembled.attrs).toEqual(marker.attributes);
    expect(assembled.email).toBe(marker.request.report.email); // the report carries it (round 14)
    expect(marker.userIdentifier).toBeNull();
  });

  it('stamps the assembled bundle with the SAME report id its recovery marker is keyed by', async () => {
    // The durable queue writes this id into its frame header; recovery matches a staged blob to a still-
    // pending marker on it. If the two disagree, the blob is unreconcilable and the incident is reported
    // twice (or, worse, a blob is mistaken for one that was already delivered).
    const { uploadPipeline, enqueue } = fakeUpload();
    const { store, put } = fakeMarkers();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });

    await client.logException(new Error('boom'));

    const marker = put.mock.calls[0]?.[0] as ReportMarker;
    const bundle = enqueue.mock.calls[0]?.[0] as IdentifiedBundle;
    expect(bundle.reportId).toBe(marker.request.id);
    expect(bundle.reportId).toBeTypeOf('string');
    // The id goes on the wire in ONE place (#708): as the `idempotency_key` the collector deduplicates a repeated create-issue on.
    expect(bundle.request.idempotency_key).toBe(bundle.reportId);
    expect(JSON.stringify({ ...bundle.request, idempotency_key: undefined })).not.toContain(
      bundle.reportId as string,
    );
  });

  it("keys the bundle and the marker by the SUBMISSION's own key: neither the request id nor the nested Report id", async () => {
    // The marker store, the durable queue and submitReport's clear all use the client's key for the submission, so a hand-built
    // request (a detection provider's) is reconcilable whatever ids it carries.
    const { uploadPipeline, enqueue } = fakeUpload();
    const { store, put } = fakeMarkers();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();

    const base = createReportingRequest({ source: { type: 'crash' }, id: 'request-id' });
    fire({ ...base, report: { ...base.report, id: 'nested-report-id' } });

    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    const key = (enqueue.mock.calls[0]?.[0] as IdentifiedBundle).reportId;
    expect(key).toMatch(/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/);
    expect(['request-id', 'nested-report-id']).not.toContain(key);
    expect((put.mock.calls[0]?.[0] as ReportMarker).request.id).toBe(key); // the same key
  });

  // Markers and the durable queue name FILES by the request id. A request the SDK did not build (Electron's main forwards a renderer's
  // `{ source, report }`; a `before` may return a copy without it) wrote `undefined.marker`, shared by every such report and removed by
  // the first to settle; a hostile id (`../x`) named a path. Each gets an id of its own, used everywhere the id is.
  describe('a request without a usable top-level id', () => {
    const bare = (summary: string, id?: unknown): ReportingRequest => {
      const { source, report } = createReportingRequest({ source: { type: 'crash' }, summary });
      return (id === undefined ? { source, report } : { id, source, report }) as ReportingRequest;
    };

    it('gets one of its own: never undefined, never shared, never a path; the marker, its rewrite, its removal, the bundle and every lifecycle event agree', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const { store, put, remove } = fakeMarkers();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        reportMarkers: { store, generation: 1 },
      });
      client.setReportHandler({ after: (r) => void r.report.labels.push('after') }); // rewrites the marker
      const events: Array<[string, unknown]> = [];
      client.setLifecycleEventsListener((type, data) => events.push([type, data]));
      const { provider, fire } = capturingDetector('crash');
      client.addDetectionProvider(provider);
      client.launch();
      for (const [summary, id] of [
        ['a', undefined],
        ['b', undefined],
        ['c', '../../escape'],
        ['d', 7],
        ['e', ''],
        ['f', '.'],
      ] as const) {
        fire(bare(summary, id));
      }
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(6));
      await client.flush();
      const bySummary = new Map<string, string[]>();
      for (const [marker] of put.mock.calls) {
        const summary = String(marker.request.report.summary);
        bySummary.set(summary, [...(bySummary.get(summary) ?? []), marker.request.id]);
      }
      const ids = [...bySummary.values()].map((written) => {
        expect(written).toHaveLength(2); // the submit and the `after` rewrite
        expect(written[1]).toBe(written[0]); // the rewrite replaces, under the same id
        return written[0] as string;
      });
      expect(ids).toHaveLength(6);
      for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/);
      expect(new Set(ids).size).toBe(6);
      const bundleIds = enqueue.mock.calls.map(([b]) => (b as IdentifiedBundle).reportId);
      expect([...bundleIds].sort()).toEqual([...ids].sort());
      await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(6));
      expect(remove.mock.calls.map(([id]) => id).sort()).toEqual([...ids].sort());
      const reported = new Set(
        events
          .map(([, data]) => (data as { reportId?: unknown } | undefined)?.reportId)
          .filter((id) => id !== undefined),
      );
      expect([...reported].sort()).toEqual([...ids].sort());
    });

    it('the "unrecoverable" diagnostic names that id, not undefined', async () => {
      const { store } = fakeMarkers();
      const put = vi.fn(() => {
        throw new Error('disk');
      });
      const onError = vi.fn();
      const client = createClient({
        uploadPipeline: {
          enqueue: async () => ({ ok: false }),
          flush: async () => true,
          drop: vi.fn(),
        },
        appToken: 'tok',
        getEnvironment,
        onError,
        reportMarkers: { store: { ...store, put }, generation: 1 },
      });
      const events: Array<[string, unknown]> = [];
      client.setLifecycleEventsListener((type, data) => events.push([type, data]));
      const { provider, fire } = capturingDetector('crash');
      client.addDetectionProvider(provider);
      client.launch();
      fire(bare('a'));
      await vi.waitFor(() =>
        expect(onError.mock.calls.map(([e]) => String(e)).join('\n')).toMatch(/unrecoverable/),
      );
      const id = (
        events.find(([type]) => type === LifecycleEvents.BeforeReportAssembled)?.[1] as {
          reportId: string;
        }
      ).reportId;
      expect(id).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(onError.mock.calls.map(([e]) => String(e))).toContain(
        `Error: Bugsee: incident ${id} is unrecoverable — the upload did not complete, nothing was durably staged, and its report marker could not be persisted.`,
      );
    });
  });

  // The marker / lifecycle / durable-queue KEY is the client's own, one per SUBMISSION. A request's own id is not unique: two Electron
  // renderers may forward the same one, a `before` may return a fixed id, a provider may fire one object twice. Sharing a key shared ONE
  // marker, so the first to settle removed the other's, and a crash then lost it.
  describe('every submission is keyed by an id of its own', () => {
    const held = () => {
      const markers = new Map<string, ReportMarker>();
      const store: ReportMarkerStore = {
        put: (marker) => void markers.set(marker.request.id, marker),
        list: () => [...markers.values()],
        remove: (id) => void markers.delete(id),
      };
      const releases: Array<() => void> = [];
      const enqueue = vi.fn<UploadPipeline['enqueue']>(
        () => new Promise((resolve) => releases.push(() => resolve({ ok: true }))),
      );
      const uploadPipeline: UploadPipeline = { enqueue, flush: async () => true, drop: vi.fn() };
      return { markers, store, releases, enqueue, uploadPipeline };
    };
    const summaries = (markers: Map<string, ReportMarker>): string[] =>
      [...markers.values()].map((m) => String(m.request.report.summary)).sort();

    const run = async (
      submit: (
        fire: (r: ReportingRequest) => void,
        client: ReturnType<typeof createClient>,
      ) => void,
      before?: ReportHandler['before'],
    ) => {
      const h = held();
      const client = createClient({
        uploadPipeline: h.uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        reportMarkers: { store: h.store, generation: 1 },
      });
      if (before !== undefined) client.setReportHandler({ before });
      const events: Array<[string, unknown]> = [];
      client.setLifecycleEventsListener((type, data) => events.push([type, data]));
      const { provider, fire } = capturingDetector('crash');
      client.addDetectionProvider(provider);
      client.launch();
      submit(fire, client);
      // Both are submitted (their markers written) and the first is uploading, held: a crash now must find BOTH.
      await vi.waitFor(() => expect(h.enqueue).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(h.markers.size).toBeGreaterThanOrEqual(2));
      const keys = [...h.markers.keys()];
      return { ...h, client, events, keys };
    };
    const bundleKeysOf = (r: Awaited<ReturnType<typeof run>>): string[] =>
      r.enqueue.mock.calls.map(([b]) => (b as IdentifiedBundle).reportId as string);
    const assertBothSurviveUntilEachSettles = async (r: Awaited<ReturnType<typeof run>>) => {
      expect(r.keys).toHaveLength(2); // two markers while both are in flight (a crash now recovers BOTH)
      const [first] = bundleKeysOf(r);
      expect(r.keys).toContain(first);
      r.releases[0]?.();
      await vi.waitFor(() => expect(r.enqueue).toHaveBeenCalledTimes(2));
      const second = bundleKeysOf(r)[1] as string;
      expect(second).not.toBe(first);
      expect(r.keys).toContain(second);
      await vi.waitFor(() => expect(r.markers.has(first as string)).toBe(false));
      expect([...r.markers.keys()]).toEqual([second]); // the first to settle removed only its own
      r.releases[1]?.();
      await vi.waitFor(() => expect(r.markers.size).toBe(0));
      const settledKeys = r.events
        .filter(([type]) => type === LifecycleEvents.AfterReportUploaded)
        .map(([, data]) => (data as { reportId: string }).reportId);
      expect(settledKeys.sort()).toEqual([first as string, second].sort());
    };

    it('two forwarded reports carrying the SAME valid id keep two markers', async () => {
      const r = await run((fire) => {
        for (const summary of ['a', 'b']) {
          const { source, report } = createReportingRequest({ source: { type: 'crash' }, summary });
          fire({ id: 'renderer-7', source, report });
        }
      });
      expect(summaries(r.markers)).toEqual(['a', 'b']);
      expect(r.keys).not.toContain('renderer-7'); // a request's own id is never the key
      await assertBothSurviveUntilEachSettles(r);
    });

    it('a `before` that returns a fixed id keeps a marker per report', async () => {
      const r = await run(
        (_fire, client) => {
          void client.logException(new Error('a'));
          void client.logException(new Error('b'));
        },
        (request) => ({ ...request, id: 'my-report' }),
      );
      expect(r.keys).toHaveLength(2);
      expect(r.keys).not.toContain('my-report');
      await assertBothSurviveUntilEachSettles(r);
    });

    it('ONE request object fired twice is two submissions, two keys', async () => {
      const r = await run((fire) => {
        const request = createReportingRequest({ source: { type: 'crash' }, summary: 'same' });
        fire(request);
        fire(request);
      });
      expect(summaries(r.markers)).toEqual(['same', 'same']);
      await assertBothSurviveUntilEachSettles(r);
    });

    it('a `before` returning ONE object for two uploads keeps a key per upload', async () => {
      const shared = createReportingRequest({ source: { type: 'code_upload' }, summary: 'fixed' });
      const r = await run(
        (_fire, client) => {
          void client.upload({ summary: 'x' });
          void client.upload({ summary: 'y' });
        },
        () => shared,
      );
      expect(summaries(r.markers)).toEqual(['fixed', 'fixed']);
      await assertBothSurviveUntilEachSettles(r);
    });

    it('ONE object submitted again AFTER it settled gets a fresh key (its retained blob may still be named by the old one)', async () => {
      const h = held();
      const client = createClient({
        uploadPipeline: h.uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        reportMarkers: { store: h.store, generation: 1 },
      });
      const { provider, fire } = capturingDetector('crash');
      client.addDetectionProvider(provider);
      client.launch();
      const request = createReportingRequest({ source: { type: 'crash' }, summary: 'again' });
      fire(request);
      await vi.waitFor(() => expect(h.enqueue).toHaveBeenCalledTimes(1));
      h.releases[0]?.();
      await vi.waitFor(() => expect(h.markers.size).toBe(0));
      fire(request);
      await vi.waitFor(() => expect(h.enqueue).toHaveBeenCalledTimes(2));
      const [first, second] = h.enqueue.mock.calls.map(([b]) => (b as IdentifiedBundle).reportId);
      expect(second).not.toBe(first);
      expect([...h.markers.keys()]).toEqual([second]);
    });

    it('a key is never reused: not by the same id on the next launch, not by a later submission', async () => {
      const seen = new Set<string>();
      for (let launch = 0; launch < 3; launch += 1) {
        const r = await run((fire) => {
          fire(createReportingRequest({ source: { type: 'crash' }, id: 'fixed', summary: 'a' }));
          fire(createReportingRequest({ source: { type: 'crash' }, id: 'fixed', summary: 'b' }));
        });
        for (const key of r.keys) {
          expect(seen.has(key)).toBe(false);
          seen.add(key);
        }
        for (const release of r.releases) release();
      }
      expect(seen.size).toBe(6);
    });
  });

  it('snapshots a DETECTION report at submit too', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    client.setAttribute('at_crash', 'yes');

    fire(createReportingRequest({ source: { type: 'crash' }, id: 'det-attrs' }));
    client.clearAllAttributes(); // same turn — before the detached assembly runs

    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(assembledFrom(enqueue).attrs).toEqual({ at_crash: 'yes' });
  });
});

describe('createClient — capture-recovery markers', () => {
  it('logException persists a recovery marker BEFORE assembly and clears it on settle', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const { store, put, remove } = fakeMarkers();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 42 },
    });
    client.setAttribute('k', 1);
    client.setUserIdentifier('u@e.com');

    const result = await client.logException(new Error('boom'));

    expect(result.ok).toBe(true);
    expect(put).toHaveBeenCalledTimes(1);
    const marker = put.mock.calls[0]?.[0] as ReportMarker;
    expect(marker.generation).toBe(42);
    expect(marker.attributes).toEqual({ k: 1 }); // incident-time global attributes
    expect(marker.userIdentifier).toBeNull(); // the report carries the email (round 14): recovery never adds one back
    expect(marker.request.report.email).toBe('u@e.com');
    expect(marker.request.report.summary).toBe('boom');
    // put happened before the bundle was enqueued (so a crash during assembly still leaves the marker).
    expect(
      (put.mock.invocationCallOrder[0] as number) < (enqueue.mock.invocationCallOrder[0] as number),
    ).toBe(true);
    expect(remove).toHaveBeenCalledWith(marker.request.id); // cleared on settle
  });

  it('a detection report also routes through the marker hook', async () => {
    const { uploadPipeline } = fakeUpload();
    const { store, put, remove } = fakeMarkers();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 7 },
    });
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();

    fire(createReportingRequest({ source: { type: 'crash' }, id: 'det-1' }));

    expect(put).toHaveBeenCalledTimes(1);
    const marker = put.mock.calls[0]?.[0] as ReportMarker;
    expect(marker.generation).toBe(7);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith(marker.request.id)); // cleared on settle, by its key
  });

  it('a marker put failure routes to onError and the report still proceeds', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const onError = vi.fn();
    const store: ReportMarkerStore = {
      put: () => {
        throw new Error('put boom');
      },
      list: () => [],
      remove: vi.fn(),
    };
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
      onError,
    });
    const result = await client.logException(new Error('x'));
    expect(result.ok).toBe(true); // report still delivered
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
  });

  it('a marker remove failure on settle routes to onError', async () => {
    const { uploadPipeline } = fakeUpload();
    const onError = vi.fn();
    const store: ReportMarkerStore = {
      put: vi.fn(),
      list: () => [],
      remove: () => {
        throw new Error('remove boom');
      },
    };
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
      onError,
    });
    await client.logException(new Error('x'));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.any(Error)));
  });

  // ── When may the marker be retired? ────────────────────────────────────────────────────────────
  //
  // The marker is the ONLY trace of an incident whose bundle never reached durable storage, and it is
  // what keeps that incident's capture generation alive: `capture-recovery.ts`'s sweep frees every
  // generation no marker still names. So retiring one is a deletion, and it needs the same
  // justification every other deletion in the SDK needs.
  //
  // This used to be `result.then(clear, clear)` — retire on ANY settlement — justified by "the durable
  // bundle queue owns delivery from here". It does not always: `durable-upload-pipeline.ts` CATCHES a
  // throwing `store.put` and continues, so a full disk plus one 503 erased the blob, the marker and the
  // recording of a crash that had already happened. The test that stood here asserted exactly that
  // behaviour, with a bare `vi.fn` pipeline that staged nothing — so its own parenthetical was false.

  const failedUpload = (over: Partial<UploadResult> = {}): UploadPipeline => ({
    enqueue: vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: false, ...over })),
    flush: vi.fn(async () => true),
    drop: vi.fn(),
  });

  it('threads enrichFrames into the crash it builds, so a platform can attach locals', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      enrichFrames: (_error, frames) => frames.map((f) => ({ ...f, variables: { a: '1' } })),
    });
    await client.logException(new Error('boom'));
    const files = unzipSync(enqueue.mock.calls[0]?.[0]?.body as Uint8Array);
    const crash = JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as {
      exception: { frames: Array<{ variables?: Record<string, string> }> };
    };
    expect(crash.exception.frames[0]?.variables).toEqual({ a: '1' });
  });

  it('describes a stackless Error by the frames an enricher supplied (an async platform rejection)', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      enrichFrames: (_error, frames) =>
        frames.length > 0
          ? frames
          : [
              {
                function: 'startPlayback',
                file: 'https://app.test/p.js',
                line: 4,
                column: 2,
                origin: 'call',
              },
            ],
    });
    const stackless = new Error('The element has no supported sources');
    Object.defineProperty(stackless, 'stack', { value: undefined });
    await client.logException(stackless);
    const files = unzipSync(enqueue.mock.calls[0]?.[0]?.body as Uint8Array);
    const request = JSON.parse(strFromU8(files['request.json'] as Uint8Array)) as {
      description?: string;
    };
    expect(request.description).toBe('    at startPlayback (https://app.test/p.js:4:2)');
  });

  describe('logException description with a call site (async platform rejection)', () => {
    const callSite = (): StackFrame[] => [
      {
        function: 'startPlayback',
        file: 'https://app.test/p.js',
        line: 4,
        column: 2,
        origin: 'call',
      },
    ];
    const run = async (
      error: Error,
      extra: { describeTarget?: (error: unknown) => string | undefined } = {},
    ) => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        enrichFrames: (_error, frames) => (frames.length > 0 ? frames : callSite()),
        ...extra,
      });
      await client.logException(error);
      const files = unzipSync(enqueue.mock.calls[0]?.[0]?.body as Uint8Array);
      return (
        JSON.parse(strFromU8(files['request.json'] as Uint8Array)) as { description?: string }
      ).description;
    };
    const withStack = (stack: string | undefined, name = 'NotSupportedError'): Error => {
      const e = Object.assign(new Error('no sources'), { name });
      Object.defineProperty(e, 'stack', { value: stack });
      return e;
    };

    it('keeps the header of a header-only stack (Chromium DOMException) and adds the call site under it', async () => {
      expect(await run(withStack('NotSupportedError: no sources'))).toBe(
        'NotSupportedError: no sources\n    at startPlayback (https://app.test/p.js:4:2)',
      );
    });

    it('an empty stack string is stackless too', async () => {
      expect(await run(withStack(''))).toBe('    at startPlayback (https://app.test/p.js:4:2)');
    });

    it('the call site comes BEFORE a linked cause (React linkComponentStack): the cause no longer suppresses it', async () => {
      const error = withStack(undefined);
      attachDisplayOnlyContext(
        error,
        Object.assign(new Error('React component stack:'), {
          stack: 'React component stack:\n    in Player\n    in BugseeErrorBoundary',
        }),
      );
      const description = (await run(error)) ?? '';
      expect(description.startsWith('    at startPlayback (https://app.test/p.js:4:2)')).toBe(true);
      expect(description).toContain('Caused by: React component stack:');
      expect(description.indexOf('startPlayback')).toBeLessThan(description.indexOf('Caused by'));
    });

    it('appends the target description when one is supplied, and never fails the report because it threw', async () => {
      expect(
        await run(withStack(undefined), { describeTarget: () => 'Target: <video id="hero">' }),
      ).toBe('    at startPlayback (https://app.test/p.js:4:2)\nTarget: <video id="hero">');
      expect(
        await run(withStack(undefined), {
          describeTarget: () => {
            throw new Error('describer failed');
          },
        }),
      ).toBe('    at startPlayback (https://app.test/p.js:4:2)');
    });

    it('a non-Error reason (a cross-realm DOMException) gets the Target line too', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        describeTarget: () => 'Target: <video id="hero">',
      });
      await client.logException({ name: 'NotSupportedError', message: 'cross-realm' });
      const files = unzipSync(enqueue.mock.calls[0]?.[0]?.body as Uint8Array);
      const request = JSON.parse(strFromU8(files['request.json'] as Uint8Array)) as {
        description?: string;
      };
      expect(request.description).toBe('Target: <video id="hero">');
    });

    it('a describeTarget that throws, with an onError that also throws, never stops the report', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        onError: () => {
          throw new Error('sink failed');
        },
        describeTarget: () => {
          throw new Error('describer failed');
        },
      });
      await expect(client.logException({ name: 'X' })).resolves.toBeDefined();
      expect(enqueue).toHaveBeenCalledTimes(1);
    });

    it('leaves an error that has frames of its own exactly as before', async () => {
      const own = 'NotSupportedError: x\n    at thrower (https://app.test/t.js:1:1)';
      // (the real describer answers only for an error whose origin it recorded: none was, for an error with its own frames)
      expect(await run(withStack(own), { describeTarget: () => undefined })).toBe(own);
    });
  });

  it('adds no description to a stackless Error when nothing supplied frames', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    const stackless = new Error('x');
    Object.defineProperty(stackless, 'stack', { value: undefined });
    await client.logException(stackless);
    const files = unzipSync(enqueue.mock.calls[0]?.[0]?.body as Uint8Array);
    const request = JSON.parse(strFromU8(files['request.json'] as Uint8Array)) as {
      description?: string;
    };
    expect(request.description).toBeUndefined();
  });

  it('calls onReportSite at the boundary of logException, before the crash is built', async () => {
    // The seam exists for ONE reason: at this instant the caller's catch block is still on the stack,
    // so a platform with a debugger attached can read the scope the report was made from. A moment
    // later — inside buildCrashJson, or in any promise callback — those frames are gone.
    const { uploadPipeline } = fakeUpload();
    const order: string[] = [];
    const thrown = new Error('boom');
    const seen: unknown[] = [];
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      onReportSite: (error) => {
        seen.push(error);
        order.push('report-site');
      },
      enrichFrames: (_error, frames) => {
        order.push('enrich');
        return frames;
      },
    });
    await client.logException(thrown);
    expect(seen).toEqual([thrown]);
    expect(order).toEqual(['report-site', 'enrich']);
  });

  it('does not call onReportSite for a report it is going to refuse anyway', async () => {
    // Pausing the process to look at a scope whose report is then dropped is pure cost.
    const { uploadPipeline } = fakeUpload();
    const onReportSite = vi.fn();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      onReportSite,
      captureRateLimit: { limit: 1, windowMs: 60_000 },
    });
    await client.logException(new Error('one'));
    await client.logException(new Error('two')); // over the capture rate limit
    expect(onReportSite).toHaveBeenCalledTimes(1);
  });

  it('does not let a throwing onReportSite lose the report', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      onError,
      onReportSite: () => {
        throw new Error('inspector detached');
      },
    });
    const result = await client.logException(new Error('boom'));
    expect(result.ok).toBe(true);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
  });

  it('stores a span filter for the capture pipeline to read live', async () => {
    // The seam consumed OpenTelemetry spans are scrubbed through — `@bugsee/performance` reads
    // `filters.span` from this same store at both of its transaction funnels. Set here, read there.
    const client = createClient({ appToken: 'tok', getEnvironment });
    const filters = client.getService(FiltersToken);
    expect(filters.span).toBeNull();
    const filter = (span: FilterableSpan): FilterableSpan => span;
    client.setSpanFilter(filter);
    expect(filters.span).toBe(filter);
    client.setSpanFilter(null); // and it clears
    expect(filters.span).toBeNull();
  });

  it('KEEPS the marker when the upload fails retryably and nothing durably retained the bundle', async () => {
    const { store, remove } = fakeMarkers();
    const client = createClient({
      uploadPipeline: failedUpload(),
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });
    expect(await client.logException(new Error('x'))).toEqual({ ok: false });
    await flushMicrotasks();
    expect(remove).not.toHaveBeenCalled();
  });

  it('KEEPS the marker when the durable queue could not stage the bundle ASYNCHRONOUSLY', async () => {
    // COMPOSITION. Every other `retained` test on this path drives a STUB pipeline that stages nothing,
    // so each pins this file's rule while being unable to see whether the queue's answer is TRUE. On the
    // browser and worker tiers the durable write is an IndexedDB transaction that is accepted and then
    // fails — quota exhaustion, the routine failure there — and a queue that could only observe a
    // SYNCHRONOUS throw answered `retained: true` regardless. The marker was then retired here with
    // nothing durable behind the incident, which is the one deletion that makes a crash unrecoverable.
    const { store, remove } = fakeMarkers();
    const persisted = new Map<string, Uint8Array>();
    const asyncFailingStore: BundleStore = {
      put: () => Promise.reject(new Error('QuotaExceededError')),
      list: () => [...persisted.keys()],
      read: (id) => persisted.get(id),
      remove: (id) => {
        persisted.delete(id);
      },
    };
    const client = createClient({
      uploadPipeline: createDurableUploadPipeline({
        store: asyncFailingStore,
        pipeline: failedUpload(), // retryable — nothing is settled either
        onError: () => {},
      }),
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });
    expect(await client.logException(new Error('x'))).toMatchObject({ ok: false });
    await flushMicrotasks();
    expect(persisted.size).toBe(0); // nothing durable carries this incident forward …
    expect(remove).not.toHaveBeenCalled(); // … so the marker is the only trace, and MUST survive
  });

  it('retires the marker when an ASYNCHRONOUS durable write SUCCEEDS — the positive control', async () => {
    // Without this the test above also passes on a queue that never reports `retained` for an async
    // store at all, which would strand every browser marker forever and re-upload on every launch.
    const { store, remove } = fakeMarkers();
    const persisted = new Map<string, Uint8Array>();
    const asyncStore: BundleStore = {
      put: (id, bytes) => {
        persisted.set(id, bytes);
        return Promise.resolve();
      },
      list: () => [...persisted.keys()],
      read: (id) => persisted.get(id),
      remove: (id) => {
        persisted.delete(id);
      },
    };
    const client = createClient({
      uploadPipeline: createDurableUploadPipeline({
        store: asyncStore,
        pipeline: failedUpload(),
        onError: () => {},
      }),
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });
    await client.logException(new Error('x'));
    expect(persisted.size).toBe(1); // durably staged ⇒ the next launch replays and reconciles it
    await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
  });

  it('KEEPS the marker, and reports, when the pipeline resolves a NON-CONFORMING result', async () => {
    // `triggerPipeline.report` is an injectable seam, so its answer is not guaranteed to be an
    // `UploadResult`. Reading `.retained` off it before entering the try turned that into a THROW inside
    // a `.then` whose only handler is for the upstream promise — an unhandled rejection surfacing in the
    // host application, which the SDK must never cause. Nothing is known about the upload here, so the
    // fail-safe direction is to keep the marker and let the next launch rebuild the incident.
    const { store, remove } = fakeMarkers();
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline: {
        enqueue: vi.fn(async () => undefined as unknown as UploadResult),
        flush: vi.fn(async () => true),
        drop: vi.fn(),
      },
      appToken: 'tok',
      getEnvironment,
      onError,
      reportMarkers: { store, generation: 1 },
    });
    await client.logException(new Error('x'));
    await flushMicrotasks();
    expect(remove).not.toHaveBeenCalled();
    // TWO sites read this result and both must survive it: the marker gate here, and `track`'s
    // kill-state check. Counting pins them separately — asserting only "called with an Error" is
    // satisfied by either one alone, which would leave the other's guard unpinned.
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
  });

  it('REPORTS an incident that neither uploaded nor left any durable trace', async () => {
    // The end of the line. Keeping the marker is the right answer when nothing settled and nothing was
    // staged — but it is only worth anything if the MARKER itself persisted, and on the browser tier it
    // shares a database with the bundle, so quota exhaustion fails both together. The marker then exists
    // only in the store's in-memory mirror, dies with the page, and takes the incident with it. Silence
    // there is the difference between a degraded install and an invisible one.
    const { store, remove } = fakeMarkers();
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline: failedUpload(), // retryable, nothing retained
      appToken: 'tok',
      getEnvironment,
      onError,
      reportMarkers: {
        store: { ...store, put: () => Promise.reject(new Error('QuotaExceededError')) },
        generation: 1,
      },
    });
    await client.logException(new Error('x'));
    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('unrecoverable') }),
      ),
    );
    expect(remove).not.toHaveBeenCalled(); // still not deleted — the mirror may yet serve this run
  });

  it('stays SILENT when the marker persisted, though the upload failed', async () => {
    // The ordinary retryable failure: the marker is durable, so the next launch rebuilds. No alarm.
    const { store } = fakeMarkers();
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline: failedUpload(),
      appToken: 'tok',
      getEnvironment,
      onError,
      reportMarkers: { store: { ...store, put: () => Promise.resolve() }, generation: 1 },
    });
    await client.logException(new Error('x'));
    await flushMicrotasks();
    expect(onError).not.toHaveBeenCalled();
  });

  it('does NOT call an incident unrecoverable when the queue RETAINED the bundle', async () => {
    // Recovery then rides the staged blob, not the marker, so the failed marker write costs this
    // incident nothing. The write failure is still reported — it is a real storage problem, and that is
    // the diagnostic the store used to emit itself — but the far louder "unrecoverable" claim is not.
    const { store } = fakeMarkers();
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline: failedUpload({ retained: true }),
      appToken: 'tok',
      getEnvironment,
      onError,
      reportMarkers: {
        store: { ...store, put: () => Promise.reject(new Error('QuotaExceededError')) },
        generation: 1,
      },
    });
    await client.logException(new Error('x'));
    await flushMicrotasks();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'QuotaExceededError' }),
    );
    expect(onError).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('unrecoverable') }),
    );
  });

  it('retires the marker when the durable queue RETAINED the bundle, though the upload failed', async () => {
    const { store, remove } = fakeMarkers();
    const client = createClient({
      uploadPipeline: failedUpload({ retained: true }),
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });
    await client.logException(new Error('x'));
    await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
  });

  it('retires the marker when the collector PERMANENTLY refused the bundle', async () => {
    const { store, remove } = fakeMarkers();
    const client = createClient({
      uploadPipeline: failedUpload({ permanent: true }),
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });
    await client.logException(new Error('x'));
    await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
  });

  it('KEEPS the marker when the report path REJECTS — nothing at all is known about delivery', async () => {
    const { store, remove } = fakeMarkers();
    const client = createClient({
      triggerPipeline: { report: () => Promise.reject(new Error('assembly exploded')) },
      uploadPipeline: failedUpload(),
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });
    await expect(client.logException(new Error('x'))).rejects.toThrow('assembly exploded');
    await flushMicrotasks();
    expect(remove).not.toHaveBeenCalled();
  });

  it('a vetoed report writes no marker', async () => {
    const { uploadPipeline } = fakeUpload();
    const { store, put } = fakeMarkers();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });
    client.setReportHandler({ before: () => null });
    expect(await client.logException(new Error('x'))).toEqual({ ok: false });
    expect(put).not.toHaveBeenCalled();
  });
});

describe('createClient — lifecycle', () => {
  it('is not launched initially', () => {
    expect(createClient().isLaunched()).toBe(false);
  });

  it('launch starts capture providers and marks the client launched', () => {
    const client = createClient();
    const provider = gatedCaptureProvider('net');
    client.addCaptureProvider(provider);
    client.launch();
    expect(client.isLaunched()).toBe(true);
    expect(provider.start).toHaveBeenCalledTimes(1);
  });

  it('a throwing capture or detection provider is reported to onError and the rest of the launch proceeds', () => {
    const onError = vi.fn();
    const client = createClient({ onError });
    const badCapture = gatedCaptureProvider('bad-capture');
    vi.mocked(badCapture.start).mockImplementation(() => {
      throw new Error('capture failed');
    });
    const goodCapture = gatedCaptureProvider('good-capture');
    const badDetection = detectionProvider('bad-detection');
    vi.mocked(badDetection.start).mockImplementation(() => {
      throw new Error('detection failed');
    });
    const goodDetection = detectionProvider('good-detection');
    client.addCaptureProvider(badCapture);
    client.addCaptureProvider(goodCapture);
    client.addDetectionProvider(badDetection);
    client.addDetectionProvider(goodDetection);
    client.launch();
    expect(client.isLaunched()).toBe(true);
    expect(goodCapture.start).toHaveBeenCalledTimes(1);
    expect(goodDetection.start).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls.map((c) => (c[0] as Error).message)).toEqual(
      expect.arrayContaining(['capture failed', 'detection failed']),
    );
  });

  it('an onError that stops the client during launch ends the launch: nothing starts afterwards and the client stays stopped', () => {
    let client: ReturnType<typeof createClient> | undefined;
    const onError = vi.fn(() => {
      void client?.stop();
    });
    const timers: unknown[] = [];
    client = createClient({
      onError,
      scheduler: {
        setInterval: (cb: () => void) => {
          timers.push(cb);
          return 'h';
        },
        clearInterval: () => {},
      },
    });
    const bad = gatedCaptureProvider('bad');
    vi.mocked(bad.start).mockImplementation(() => {
      throw new Error('capture failed');
    });
    const det = detectionProvider('det');
    client.addCaptureProvider(bad);
    client.addDetectionProvider(det);
    client.launch();
    expect(client.isLaunched()).toBe(false);
    expect(det.start).not.toHaveBeenCalled();
    expect(timers).toEqual([]); // no tick timer was left running on a stopped client
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('an onError that stops the client when a DETECTION provider fails leaves no tick timer and a stopped client', () => {
    let client: ReturnType<typeof createClient> | undefined;
    const timers: unknown[] = [];
    client = createClient({
      onError: () => void client?.stop(),
      scheduler: {
        setInterval: (cb: () => void) => {
          timers.push(cb);
          return 'h';
        },
        clearInterval: () => {},
      },
    });
    const bad = detectionProvider('bad-det');
    vi.mocked(bad.start).mockImplementation(() => {
      throw new Error('detection failed');
    });
    client.addDetectionProvider(bad);
    client.launch();
    expect(client.isLaunched()).toBe(false);
    expect(timers).toEqual([]);
  });

  it('inits a registered capture provider with the capture pipeline (operations/aggregator)', () => {
    const client = createClient();
    const provider = gatedCaptureProvider('net');
    client.addCaptureProvider(provider);
    expect(provider.init).toHaveBeenCalledTimes(1);
    const init = vi.mocked(provider.init).mock.calls[0]?.[0];
    expect(init?.operations).toBe(client.operations);
    expect(init?.captureAggregator).toBe(client.captureAggregator);
  });

  it('passes the configured launchOptions to each capture provider on start', () => {
    const launchOptions = createOptionsContainer({ captureNetworkBodySizeLimit: 4096 });
    const client = createClient({ launchOptions });
    const provider = gatedCaptureProvider('net');
    client.addCaptureProvider(provider);
    client.launch();
    expect(provider.start).toHaveBeenCalledWith(launchOptions);
  });

  it('launch starts detection providers', () => {
    const client = createClient();
    const { provider } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    expect(provider.start).toHaveBeenCalledTimes(1);
  });

  it('launch is idempotent', () => {
    const client = createClient();
    const provider = gatedCaptureProvider('net');
    client.addCaptureProvider(provider);
    client.launch();
    client.launch();
    expect(provider.start).toHaveBeenCalledTimes(1);
  });

  it('routes a detection submission to the trigger pipeline', () => {
    const report = vi.fn(async () => ({ ok: true }));
    const triggerPipeline = { report } as TriggerPipeline;
    const client = createClient({ triggerPipeline });
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    const request = createReportingRequest({ source: { type: 'crash' }, id: 'r1' });
    fire(request);
    expect(report).toHaveBeenCalledWith(request);
  });

  it('respects the option gate (a disabled capture provider is not started)', () => {
    const client = createClient({ isEnabled: (opt) => opt !== 'captureNetwork' });
    const provider = gatedCaptureProvider('net', 'captureNetwork');
    client.addCaptureProvider(provider);
    client.launch();
    expect(provider.start).not.toHaveBeenCalled();
  });

  it('uses an all-enabled gate by default (a gated provider still starts)', () => {
    const client = createClient(); // no isEnabled -> default all-enabled gate
    const provider = gatedCaptureProvider('net', 'captureNetwork');
    client.addCaptureProvider(provider);
    client.launch();
    expect(provider.start).toHaveBeenCalledTimes(1);
  });

  it('stop stops providers, drains uploads, and clears launched', async () => {
    const { uploadPipeline, flush } = fakeUpload();
    const client = createClient({ uploadPipeline });
    const provider = gatedCaptureProvider('net');
    client.addCaptureProvider(provider);
    client.launch();
    const drained = await client.stop(50);
    expect(drained).toBe(true);
    expect(provider.stop).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledWith(undefined); // the shared drain is unbounded; 50 only bounds this wait
    expect(client.isLaunched()).toBe(false);
  });

  it('stop is a no-op when not launched (does not flush)', async () => {
    const { uploadPipeline, flush } = fakeUpload();
    const client = createClient({ uploadPipeline });
    expect(await client.stop()).toBe(true);
    expect(flush).not.toHaveBeenCalled();
  });

  it('stop without an upload pipeline stops providers and resolves true', async () => {
    const client = createClient(); // no uploadPipeline
    const provider = gatedCaptureProvider('net');
    client.addCaptureProvider(provider);
    client.launch();
    expect(await client.stop()).toBe(true);
    expect(provider.stop).toHaveBeenCalledTimes(1);
    expect(client.isLaunched()).toBe(false);
  });

  it('flush delegates to the upload pipeline', async () => {
    const { uploadPipeline, flush } = fakeUpload();
    const client = createClient({ uploadPipeline });
    await client.flush(99);
    expect(flush).toHaveBeenCalledWith(99);
  });

  it('flush without an upload pipeline resolves true', async () => {
    expect(await createClient().flush()).toBe(true);
  });

  it('getStatus walks Stopped -> Launched -> Stopping -> Stopped around a draining stop', async () => {
    let release!: () => void;
    const flush = vi.fn(() => new Promise<boolean>((r) => (release = () => r(true))));
    const client = createClient({ uploadPipeline: { flush } as unknown as UploadPipeline });
    expect(client.getStatus()).toBe(BugseeStatus.Stopped);
    client.launch();
    expect(client.getStatus()).toBe(BugseeStatus.Launched);
    const stopping = client.stop();
    expect(client.getStatus()).toBe(BugseeStatus.Stopping);
    await vi.waitFor(() => expect(flush).toHaveBeenCalled());
    expect(client.getStatus()).toBe(BugseeStatus.Stopping); // still draining
    release();
    await stopping;
    expect(client.getStatus()).toBe(BugseeStatus.Stopped);
  });

  it('a stop whose drain times out still ends Stopped', async () => {
    const flush = vi.fn(() => new Promise<boolean>(() => {}));
    const client = createClient({ uploadPipeline: { flush } as unknown as UploadPipeline });
    client.launch();
    expect(await client.stop(5)).toBe(false);
    expect(client.getStatus()).toBe(BugseeStatus.Stopped);
  });

  describe('flush / stop timeout normalisation (#603)', () => {
    const hung = () => {
      const flush = vi.fn((_timeout?: number) => new Promise<boolean>(() => {}));
      return { flush, uploadPipeline: { flush } as unknown as UploadPipeline };
    };

    it.each([
      ['NaN', Number.NaN],
      ['a negative value', -7],
      ['-Infinity', Number.NEGATIVE_INFINITY],
    ])('flush(%s) is no wait: the pipeline gets 0 and the call gives up at once', async (_n, value) => {
      const { flush, uploadPipeline } = hung();
      const client = createClient({ uploadPipeline });
      expect(await client.flush(value)).toBe(false);
      expect(flush).toHaveBeenCalledWith(0);
    });

    it.each([
      ['Infinity', Number.POSITIVE_INFINITY],
      ['2^31 (a timer would overflow and fire at once)', 2 ** 31],
      ['2^31 - 1', 2 ** 31 - 1],
    ])('flush(%s) is unbounded: the pipeline gets no timeout and the call keeps waiting', async (_n, value) => {
      const { flush, uploadPipeline } = hung();
      const client = createClient({ uploadPipeline });
      let settled = false;
      void client.flush(value).then(() => {
        settled = true;
      });
      await later(30);
      expect(flush).toHaveBeenCalledWith(undefined);
      expect(settled).toBe(false);
    });

    it('stop(NaN) gives up at once, stop(2^31) keeps waiting', async () => {
      const first = createClient({ uploadPipeline: hung().uploadPipeline });
      first.launch();
      expect(await first.stop(Number.NaN)).toBe(false);
      const second = createClient({ uploadPipeline: hung().uploadPipeline });
      second.launch();
      let settled = false;
      void second.stop(2 ** 31).then(() => {
        settled = true;
      });
      await later(30);
      expect(settled).toBe(false);
    });

    it('a number is not told about, a non-number still is', async () => {
      const errors: unknown[] = [];
      const client = createClient({ onError: (e: unknown) => errors.push(e) });
      await client.flush(Number.POSITIVE_INFINITY);
      await client.flush(Number.NaN);
      expect(errors).toEqual([]);
      await client.flush('x' as never);
      expect(errors).toHaveLength(1);
    });
  });

  it('getLaunchOptions / getHostLaunchOptions return copies of the supplied view (empty by default)', () => {
    expect(createClient().getLaunchOptions()).toEqual({});
    expect(createClient().getHostLaunchOptions()).toEqual({});
    const effective = { a: 1, b: 2 };
    const host = { b: 2 };
    const client = createClient({ launchOptionsView: { effective, host } });
    const got = client.getLaunchOptions();
    expect(got).toEqual(effective);
    expect(got).not.toBe(effective);
    got.a = 99;
    expect(client.getLaunchOptions()).toEqual({ a: 1, b: 2 });
    expect(client.getHostLaunchOptions()).toEqual({ b: 2 });
    expect(client.getHostLaunchOptions()).not.toBe(host);
  });

  it('can relaunch after stop', () => {
    const client = createClient();
    const provider = gatedCaptureProvider('net');
    client.addCaptureProvider(provider);
    client.launch();
    void client.stop();
    client.launch();
    expect(provider.start).toHaveBeenCalledTimes(2);
  });
});

const throwingCaptureProvider = (name: string, err: unknown): CaptureProvider => ({
  name,
  init: vi.fn(),
  start: vi.fn(() => {
    throw err;
  }),
  stop: vi.fn(),
});
const throwingDetectionProvider = (name: string, err: unknown): DetectionProvider => ({
  name,
  start: vi.fn(() => {
    throw err;
  }),
  stop: vi.fn(),
});

describe('createClient — launch never throws', () => {
  it('swallows a throwing capture provider start and routes it to onError', () => {
    const onError = vi.fn();
    const client = createClient({ onError });
    const boom = new Error('capture start failed');
    client.addCaptureProvider(throwingCaptureProvider('bad', boom));
    expect(() => client.launch()).not.toThrow();
    expect(client.isLaunched()).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('still starts detection providers when a capture provider start throws', () => {
    const onError = vi.fn();
    const client = createClient({ onError });
    const { provider: detector } = capturingDetector('crash');
    client.addCaptureProvider(throwingCaptureProvider('bad', new Error('x')));
    client.addDetectionProvider(detector);
    client.launch();
    expect(detector.start).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('swallows a throwing detection provider start and routes it to onError', () => {
    const onError = vi.fn();
    const client = createClient({ onError });
    const boom = new Error('detection start failed');
    client.addDetectionProvider(throwingDetectionProvider('crash', boom));
    expect(() => client.launch()).not.toThrow();
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('launch does not throw with no onError configured (defaults to a no-op)', () => {
    const client = createClient();
    client.addCaptureProvider(throwingCaptureProvider('bad', new Error('x')));
    expect(() => client.launch()).not.toThrow();
  });

  it('routes a throwing operation observer to onError', () => {
    const onError = vi.fn();
    const client = createClient({ onError });
    client.operations.registerObserver(() => {
      throw new Error('observer boom');
    });
    client.operations.onOperation({ type: 'http', timestamp: 1 });
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('createClient — logException', () => {
  const withTrigger = () => {
    const report = vi.fn<TriggerPipeline['report']>(async () => ({ ok: true }));
    return { client: createClient({ triggerPipeline: { report } as TriggerPipeline }), report };
  };

  it('builds an error report (type/mechanism/summary/stack) and reports it', async () => {
    const { client, report } = withTrigger();
    const result = await client.logException(new Error('boom'));
    expect(result).toEqual({ ok: true });
    const request = report.mock.calls[0]?.[0] as ReportingRequest;
    expect(request.report.type).toBe('error');
    expect(request.source).toEqual({ type: 'error', mechanism: 'programmatic' });
    expect(request.report.summary).toBe('boom');
    expect(request.report.description).toMatch(/Error: boom/);
  });

  it('links the error `cause` chain into the description (e.g. a React component stack)', async () => {
    const { client, report } = withTrigger();
    const componentStack = new Error('React component stack:\n    in Widget\n    in App');
    const err = new Error('render failed');
    err.cause = componentStack; // a framework adapter links supplementary context via cause
    await client.logException(err);
    const request = report.mock.calls[0]?.[0] as ReportingRequest;
    expect(request.report.description).toMatch(/Error: render failed/); // the error's own stack
    expect(request.report.description).toContain('Caused by: '); // the cause is linked
    expect(request.report.description).toContain('in Widget'); // the component stack travels with the report
  });

  it('describes context an adapter attached beside the error (attachDisplayOnlyContext) as the LAST Caused by, after the real chain', async () => {
    const { client, report } = withTrigger();
    const shared = new Error('offline');
    shared.stack = 'Error: offline\n    at net (/a.js:9:9)';
    const err = new Error('render failed', { cause: shared });
    err.stack = 'Error: render failed\n    at render (/a.js:1:1)';
    const context = new Error('React component stack:');
    context.stack = 'React component stack:\n    in Widget';
    attachDisplayOnlyContext(err, context);
    await client.logException(err);
    expect((report.mock.calls[0]?.[0] as ReportingRequest).report.description).toBe(
      'Error: render failed\n    at render (/a.js:1:1)\nCaused by: Error: offline\n    at net (/a.js:9:9)\nCaused by: React component stack:\n    in Widget',
    );
    // the shared cause, reported later on its own, says nothing of the component
    await client.logException(shared);
    expect((report.mock.calls[1]?.[0] as ReportingRequest).report.description).toBe(
      'Error: offline\n    at net (/a.js:9:9)',
    );
  });

  // A context applies to the report it was attached for. The application reuses error instances (a module-level `offline`), so a
  // context left on one would show a component's stack on a later, unrelated report through it.
  describe('a context applies only to the report it was attached for', () => {
    const reusable = (): Error => {
      const err = new Error('offline');
      err.stack = 'Error: offline\n    at net (/a.js:9:9)';
      return err;
    };
    const stackOf = (text: string): Error => {
      const context = new Error('React component stack:');
      context.stack = `React component stack:${text}`;
      return context;
    };
    const lastLink = (crash: CrashJson | undefined) => {
      let link = crash?.exception;
      while (link?.cause !== undefined) link = link.cause;
      return [link?.reason, link?.display_only];
    };

    it('reported through logException it carries it (crash.json and description); the same instance later reported by a detection provider does not', async () => {
      const { client, report } = withTrigger();
      const reused = reusable();
      attachDisplayOnlyContext(reused, stackOf('\n    in Widget'));
      await client.logException(reused);
      const request = report.mock.calls[0]?.[0] as ReportingRequest;
      expect(request.report.description).toContain(
        'Caused by: React component stack:\n    in Widget',
      );
      expect(lastLink(request.report.crash as CrashJson)).toEqual(['React component stack:', true]);
      // what every detection provider (window error, unhandled rejection) builds for the instance thrown again
      expect(lastLink(buildCrashJson(reused))).toEqual(['offline', undefined]);
    });

    it('a logException that files nothing (the instance deduped, the client stopped) still takes it, so no later report shows it', async () => {
      const { client, report } = withTrigger();
      const reused = reusable();
      await client.logException(reused);
      attachDisplayOnlyContext(reused, stackOf('\n    in SecondComponent')); // the boundary reports the instance again
      await expect(client.logException(reused)).resolves.toEqual({ ok: false }); // instance dedup
      expect(report).toHaveBeenCalledTimes(1);
      expect(lastLink(buildCrashJson(reused))).toEqual(['offline', undefined]);
      // a STOPPED client: `withTrigger()` never launches, and stop() on a client that never launched changes nothing, so it is
      // launched first; the report after stop is then really the stopped no-op
      const late = reusable();
      client.launch();
      await client.stop();
      attachDisplayOnlyContext(late, stackOf('\n    in AfterStop'));
      await expect(client.logException(late)).resolves.toEqual({ ok: false });
      expect(report).toHaveBeenCalledTimes(1); // nothing filed after stop
      expect(lastLink(buildCrashJson(late))).toEqual(['offline', undefined]);
    });

    it("an adapter's explicit displayContext (each report carries its own) is the one shown, never another component's attached later", async () => {
      const { client, report } = withTrigger();
      const err = reusable();
      const own = Object.assign(new Error('stack of A'), {
        stack: 'stack of A\n    in ComponentA',
      });
      const other = Object.assign(new Error('stack of B'), {
        stack: 'stack of B\n    in ComponentB',
      });
      attachDisplayOnlyContext(err, other); // attached after A's report was held
      await asInternalClient(client).logException(err, { displayContext: own });
      const request = report.mock.calls[0]?.[0] as ReportingRequest;
      expect(request.report.description).toBe(
        'Error: offline\n    at net (/a.js:9:9)\nCaused by: stack of A\n    in ComponentA',
      );
      expect(lastLink(request.report.crash as CrashJson)).toEqual(['stack of A', true]);
      expect(lastLink(buildCrashJson(err))).toEqual(['offline', undefined]); // B was taken with the report
    });

    it('an explicit displayContext that is not an Error is ignored (the attached one is used)', async () => {
      const { client, report } = withTrigger();
      const err = reusable();
      attachDisplayOnlyContext(err, stackOf('\n    in Attached'));
      await asInternalClient(client).logException(err, {
        displayContext: 'not an error' as unknown as Error,
      });
      expect((report.mock.calls[0]?.[0] as ReportingRequest).report.description).toContain(
        'in Attached',
      );
    });
  });

  it('attached context alone makes a description, and it never pushes a real cause out (it is shown only while the chain has room)', async () => {
    const { client, report } = withTrigger();
    const bare = new Error('no stack');
    bare.stack = undefined;
    const context = new Error('ctx');
    context.stack = 'ctx stack';
    attachDisplayOnlyContext(bare, context);
    await client.logException(bare);
    expect((report.mock.calls[0]?.[0] as ReportingRequest).report.description).toBe(
      'Caused by: ctx stack',
    );
    const head = new Error('h');
    head.stack = 'h';
    let tail = head;
    for (let i = 1; i <= 5; i++) {
      const next = new Error(`c${i}`);
      next.stack = `c${i}`;
      tail.cause = next;
      tail = next;
    }
    attachDisplayOnlyContext(head, context);
    await client.logException(head);
    expect((report.mock.calls[1]?.[0] as ReportingRequest).report.description).toBe(
      'h\nCaused by: c1\nCaused by: c2\nCaused by: c3\nCaused by: c4\nCaused by: c5',
    );
    const four = new Error('h4');
    four.stack = 'h4';
    let t4 = four;
    for (let i = 1; i <= 4; i++) {
      const next = new Error(`d${i}`);
      next.stack = `d${i}`;
      t4.cause = next;
      t4 = next;
    }
    attachDisplayOnlyContext(four, context);
    await client.logException(four);
    expect((report.mock.calls[2]?.[0] as ReportingRequest).report.description).toBe(
      'h4\nCaused by: d1\nCaused by: d2\nCaused by: d3\nCaused by: d4\nCaused by: ctx stack',
    );
  });

  it('attached context that is already a link of the chain is described once', async () => {
    const { client, report } = withTrigger();
    const inner = new Error('inner');
    inner.stack = 'inner stack';
    const err = new Error('outer', { cause: inner });
    err.stack = 'outer stack';
    attachDisplayOnlyContext(err, inner);
    await client.logException(err);
    expect((report.mock.calls[0]?.[0] as ReportingRequest).report.description).toBe(
      'outer stack\nCaused by: inner stack',
    );
  });

  it('falls back to the cause message when the cause has no stack, and renders a non-Error cause as the last link', async () => {
    const { client, report } = withTrigger();
    const noStack = new Error('inner');
    noStack.stack = undefined; // a cause without a stack → use its message
    noStack.cause = 'a plain string cause'; // a non-Error cause is the LAST link (nothing below it to follow)
    const err = new Error('outer');
    err.stack = undefined; // the head also lacks a stack → the description is the cause chain alone
    err.cause = noStack;
    await client.logException(err);
    const desc = (report.mock.calls[0]?.[0] as ReportingRequest).report.description as string;
    expect(desc).toBe('Caused by: inner\nCaused by: a plain string cause');
  });

  it('keeps the cause message in Caused by when the engine stack has no header (Firefox/WebKit)', async () => {
    const { client, report } = withTrigger();
    const inner = new Error('inner message');
    inner.stack = 'fa@/a.js:1:1';
    const err = new Error('outer');
    err.stack = undefined;
    err.cause = inner;
    await client.logException(err);
    const desc = (report.mock.calls[0]?.[0] as ReportingRequest).report.description as string;
    expect(desc).toBe('Caused by: Error: inner message\nfa@/a.js:1:1');
  });

  it('survives an Error whose cause getter throws', async () => {
    const { client } = withTrigger();
    const err = new Error('outer');
    Object.defineProperty(err, 'cause', {
      get() {
        throw new Error('hostile cause');
      },
    });
    await expect(client.logException(err)).resolves.toEqual({ ok: true });
  });

  it('omits a blank string cause from the description, as crash.json does', async () => {
    const { client, report } = withTrigger();
    const err = new Error('outer');
    err.stack = undefined;
    err.cause = '   ';
    await client.logException(err);
    const desc = (report.mock.calls[0]?.[0] as ReportingRequest).report.description;
    expect(desc ?? '').not.toContain('Caused by');
  });

  it('links a cause by its STACK when it has one (not just its message)', async () => {
    const { client, report } = withTrigger();
    const inner = new Error('inner message');
    inner.stack = 'Error: inner message\n    at deepFn (/app/deep.js:9:1)';
    const err = new Error('outer');
    err.cause = inner;
    await client.logException(err);
    const desc = (report.mock.calls[0]?.[0] as ReportingRequest).report.description as string;
    expect(desc).toContain('Caused by: Error: inner message\n    at deepFn (/app/deep.js:9:1)');
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
  ])('a %s cause adds no link', async (_l, cause) => {
    const { client, report } = withTrigger();
    const err = new Error('outer');
    err.cause = cause;
    await client.logException(err);
    const desc = (report.mock.calls[0]?.[0] as ReportingRequest).report.description as string;
    expect(desc).not.toContain('Caused by');
  });

  it('describes an object cause by class and message only (never its JSON), and does not follow it further', async () => {
    const { client, report } = withTrigger();
    const err = new Error('outer');
    err.stack = undefined;
    err.cause = { headers: { authorization: 'Bearer abc' }, cause: new Error('never followed') };
    await client.logException(err);
    const desc = (report.mock.calls[0]?.[0] as ReportingRequest).report.description as string;
    expect(desc).toBe('Caused by: Object');
    const withMessage = new Error('outer');
    withMessage.stack = undefined;
    withMessage.cause = { message: 'pool exhausted', password: 'x' };
    await client.logException(withMessage);
    const desc2 = (report.mock.calls[1]?.[0] as ReportingRequest).report.description as string;
    expect(desc2).toBe('Caused by: Object: pool exhausted');
  });

  describe('AggregateError members', () => {
    const run = async (error: unknown) => {
      const { client, report } = withTrigger();
      await client.logException(error);
      return (report.mock.calls[0]?.[0] as ReportingRequest).report.description as string;
    };

    it('are listed as `Suppressed:` lines (stack when they have one, else message), after the causes', async () => {
      const a = new Error('a');
      a.stack = 'Error: a\n    at fa (/app/a.js:1:1)';
      const b = new Error('b');
      b.stack = undefined;
      const agg = new AggregateError([a, b, 'plain', { message: 'm', secret: 's' }], 'all failed');
      agg.stack = 'AggregateError: all failed\n    at run (/app/run.js:1:1)';
      agg.cause = new Error('root cause');
      const desc = await run(agg);
      expect(desc).toContain('at run (/app/run.js:1:1)');
      expect(desc.indexOf('Caused by: ')).toBeLessThan(desc.indexOf('Suppressed: '));
      expect(desc).toContain('Suppressed: Error: a\n    at fa (/app/a.js:1:1)');
      expect(desc).toContain('Suppressed: b');
      expect(desc).toContain('Suppressed: plain');
      expect(desc).toContain('Suppressed: Object: m');
      expect(desc).not.toContain('secret');
    });

    it('are bounded to 10', async () => {
      const agg = new AggregateError(
        Array.from({ length: 50 }, (_, i) => `m${i}`),
        'many',
      );
      agg.stack = undefined;
      const desc = await run(agg);
      expect(desc.match(/Suppressed: /g)).toHaveLength(10);
      expect(desc).toContain('Suppressed: m9');
      expect(desc).not.toContain('Suppressed: m10');
    });

    it('are the whole description of a stackless aggregate', async () => {
      const agg = new AggregateError(['only'], 'x');
      agg.stack = undefined;
      expect(await run(agg)).toBe('Suppressed: only');
    });

    it('are NOT read from an ordinary Error that merely has an `errors` array (validation input lives there)', async () => {
      const validation = new Error('Validation failed');
      validation.stack = undefined;
      (validation as { errors?: unknown }).errors = [{ field: 'password', value: 'hunter2' }];
      const { client, report } = withTrigger();
      await client.logException(validation);
      const request = report.mock.calls[0]?.[0] as ReportingRequest;
      expect(request.report.description).toBeUndefined();
      expect(JSON.stringify(request)).not.toContain('hunter2');
    });

    it('are not read from an `errors` that is not an array (a string would be sliced into characters)', async () => {
      const agg = new AggregateError([], 'x');
      agg.stack = undefined;
      Object.defineProperty(agg, 'errors', { value: 'abc' });
      expect(await run(agg)).toBeUndefined();
    });

    it('survive a hostile `errors` (revoked proxy, throwing element)', async () => {
      const revoked = Proxy.revocable([], {});
      revoked.revoke();
      const a = new AggregateError([], 'x');
      a.stack = 'AggregateError: x\n    at f (/app/a.js:1:1)';
      Object.defineProperty(a, 'errors', { value: revoked.proxy });
      expect(await run(a)).toBe('AggregateError: x\n    at f (/app/a.js:1:1)');
      const b = new AggregateError([], 'y');
      b.stack = undefined;
      Object.defineProperty(b, 'errors', {
        value: [
          {
            get message(): string {
              throw new Error('hostile');
            },
          },
        ],
      });
      expect(await run(b)).toBe('Suppressed: Object');
    });
  });

  it('reports an Error whose name and message getters throw (summary falls back to its class), and does not throw', async () => {
    const { client, report } = withTrigger();
    const hostile = new Error('x');
    for (const key of ['name', 'message']) {
      Object.defineProperty(hostile, key, {
        get() {
          throw new Error('hostile');
        },
      });
    }
    await expect(client.logException(hostile)).resolves.toEqual({ ok: true });
    expect((report.mock.calls[0]?.[0] as ReportingRequest).report.summary).toBe('Error');
  });

  it('treats an Error from another realm as an Error: its stack ships and no call-site frames are invented', async () => {
    const { client, report } = withTrigger();
    const foreign = runInNewContext('new TypeError("from an iframe")') as Error;
    foreign.stack = 'TypeError: from an iframe\n    at widget (https://cdn.test/w.js:3:9)';
    await client.logException(foreign);
    const request = report.mock.calls[0]?.[0] as ReportingRequest;
    expect(request.report.summary).toBe('from an iframe');
    expect(request.report.description).toContain('widget (https://cdn.test/w.js:3:9)');
    const crash = request.report.crash as {
      exception: { name: string; frames: { data?: { member?: string } }[] };
    };
    expect(crash.exception.name).toBe('TypeError');
    expect(crash.exception.frames.map((f) => f.data?.member)).toEqual(['widget']);
  });

  it('bounds the cause chain depth and survives a cyclic cause (no infinite loop)', async () => {
    const { client, report } = withTrigger();
    const a = new Error('a');
    const b = new Error('b');
    a.cause = b;
    b.cause = a; // cycle
    await client.logException(a);
    const desc = (report.mock.calls[0]?.[0] as ReportingRequest).report.description as string;
    // The seen-set breaks the cycle: `b` is linked once, then `a` (already seen) stops the walk.
    expect(desc.match(/Caused by: /g)?.length).toBe(1);
  });

  it('caps the linked cause chain at MAX_CAUSE_DEPTH (5)', async () => {
    const { client, report } = withTrigger();
    // A 7-deep distinct chain: head + 7 causes; only the first 5 causes are linked.
    let tip = new Error('c7');
    for (let i = 6; i >= 1; i--) {
      const next = new Error(`c${i}`);
      next.cause = tip;
      tip = next;
    }
    const head = new Error('head');
    head.cause = tip;
    await client.logException(head);
    const desc = (report.mock.calls[0]?.[0] as ReportingRequest).report.description as string;
    expect(desc.match(/Caused by: /g)?.length).toBe(5); // capped
  });

  it('omits the description for an Error with no stack and no cause', async () => {
    const { client, report } = withTrigger();
    const err = new Error('stackless');
    err.stack = undefined;
    await client.logException(err);
    const request = report.mock.calls[0]?.[0] as ReportingRequest;
    expect(request.report.summary).toBe('stackless'); // summary still set from the message
    expect(request.report.description).toBeUndefined(); // but no description (no stack, no cause)
  });

  it('dedups a re-captured instance (reports once)', async () => {
    const { client, report } = withTrigger();
    const err = new Error('x');
    await client.logException(err);
    expect(await client.logException(err)).toEqual({ ok: false });
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('rate-limits captures beyond the configured limit', async () => {
    const report = vi.fn(async (): Promise<UploadResult> => ({ ok: true }));
    const client = createClient({
      triggerPipeline: { report } as TriggerPipeline,
      captureRateLimit: { limit: 2, windowMs: 1000 },
      clock: fixedClock(0),
    });
    await client.logException(new Error('1'));
    await client.logException(new Error('2'));
    expect(await client.logException(new Error('3'))).toEqual({ ok: false });
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('resolves {ok:false} when there is no trigger pipeline', async () => {
    expect(await createClient().logException(new Error('x'))).toEqual({ ok: false });
  });

  it('is a silent no-op after stop() (does not report), and resumes after re-launch', async () => {
    const report = vi.fn<TriggerPipeline['report']>(async () => ({ ok: true }));
    const client = createClient({
      triggerPipeline: { report } as TriggerPipeline,
      scheduler: { setInterval: () => 'h', clearInterval: () => {} },
    });
    client.launch();
    await client.stop();
    expect(await client.logException(new Error('after-stop'))).toEqual({ ok: false });
    expect(report).not.toHaveBeenCalled();
    client.launch(); // re-launch restores capture
    expect(await client.logException(new Error('after-relaunch'))).toEqual({ ok: true });
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('uses String(value) as the summary for a non-Error value (no description)', async () => {
    const { client, report } = withTrigger();
    await client.logException('plain failure');
    const request = report.mock.calls[0]?.[0] as ReportingRequest;
    expect(request.report.summary).toBe('plain failure');
    expect(request.report.description).toBeUndefined();
  });

  it('applies mechanism, severity and labels overrides', async () => {
    const { client, report } = withTrigger();
    await asInternalClient(client).logException(new Error('x'), {
      mechanism: 'uncaught',
      severity: 'blocker',
      labels: ['p1'],
    });
    const request = report.mock.calls[0]?.[0] as ReportingRequest;
    expect(request.source.mechanism).toBe('uncaught');
    expect(request.report.severity).toBe('blocker');
    expect(request.report.labels).toEqual(['p1']);
  });
});

describe('createClient — report path (built trigger pipeline)', () => {
  it('logException assembles + enqueues a bundle through the built trigger pipeline', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      bundleFileName: () => 'x.bundle.zip',
      clock: fixedClock(1000),
    });
    const result = await client.logException(new Error('boom'));
    expect(result).toEqual({ ok: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    expect(bundle.request.summary).toBe('boom');
    expect(bundle.fileName).toBe('x.bundle.zip');
  });

  it('merges report-snapshot entries (e.g. a viewtree) into the assembled bundle at the report time', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    // Two entries of the same (new) type exercise BOTH merge branches: the first creates the list, the
    // second appends to it — and the order is preserved.
    const snap = vi.fn((now: number) => [
      new CaptureDataEntryBase('viewtree' as FileType, now, { tag: 'body', children: [] }),
      new CaptureDataEntryBase('viewtree' as FileType, now, { tag: 'dialog' }),
    ]);
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      clock: fixedClock(1000),
      reportSnapshots: [snap],
    });
    await client.logException(new Error('boom'));
    expect(snap).toHaveBeenCalledWith(1000); // pulled with the report's wall-clock timestamp
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    const files = unzipSync(bundle.body as Uint8Array);
    // viewtree.json holds the array of entry data, in source order.
    expect(JSON.parse(strFromU8(files['viewtree.json'] as Uint8Array))).toEqual([
      { tag: 'body', children: [] },
      { tag: 'dialog' },
    ]);
  });

  it('merges entries from an ASYNC snapshot source (e.g. a node CPU profile)', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const snap = vi.fn(async (now: number) => [
      new CaptureDataEntryBase('profile' as FileType, now, { nodes: [], samples: [1] }),
    ]);
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      clock: fixedClock(1000),
      reportSnapshots: [snap],
    });
    await client.logException(new Error('boom'));
    expect(snap).toHaveBeenCalledWith(1000);
    const files = unzipSync((enqueue.mock.calls[0]?.[0] as Bundle).body as Uint8Array);
    // profile.json is the single bare object (the assembler's profile special-case).
    expect(JSON.parse(strFromU8(files['profile.json'] as Uint8Array))).toEqual({
      nodes: [],
      samples: [1],
    });
  });

  it('isolates a REJECTING async snapshot source: onError fires and the report still uploads', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      onError,
      reportSnapshots: [async () => Promise.reject(new Error('async snapshot failed'))],
    });
    expect(await client.logException(new Error('boom'))).toEqual({ ok: true });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('isolates a throwing snapshot source: onError fires and the report still uploads', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      onError,
      reportSnapshots: [
        () => {
          throw new Error('snapshot failed');
        },
      ],
    });
    const result = await client.logException(new Error('boom'));
    expect(result).toEqual({ ok: true }); // delivered despite the snapshot failure
    expect(onError).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('puts the global userIdentifier on the wire as request.json email', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    client.setUserIdentifier('alice@example.com');
    await client.logException(new Error('boom'));
    expect((enqueue.mock.calls[0]?.[0] as Bundle).request.email).toBe('alice@example.com');

    // Clearing the identity drops the email on subsequent reports.
    client.clearUserIdentifier();
    await client.logException(new Error('boom2'));
    expect('email' in (enqueue.mock.calls[1]?.[0] as Bundle).request).toBe(false);
  });

  it('a detection submission assembles + enqueues through the built trigger pipeline', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    fire(
      createReportingRequest({
        source: { type: 'crash', mechanism: 'uncaught' },
        id: 'r1',
        summary: 'crashed',
      }),
    );
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect((enqueue.mock.calls[0]?.[0] as Bundle).request.summary).toBe('crashed');
  });

  it('does not build a trigger pipeline without appToken/getEnvironment (reports drop)', async () => {
    const { uploadPipeline, enqueue } = fakeUpload(); // uploadPipeline only
    const client = createClient({ uploadPipeline });
    expect(await client.logException(new Error('x'))).toEqual({ ok: false });
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('createClient — kill-state (collector KILL_SDK)', () => {
  const killClient = (
    over: { enqueue?: UploadPipeline['enqueue']; onError?: (e: unknown) => void } = {},
  ) => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const enqueue = over.enqueue ?? vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: true }));
    const onError = over.onError ?? vi.fn();
    const client = createClient({
      uploadPipeline: { enqueue, flush: vi.fn(async () => true), drop: vi.fn() },
      appToken: 'tok',
      getEnvironment,
      captureStore: store,
      scheduler: { setInterval: () => 'h', clearInterval: () => {} },
      onError,
    });
    return { client, store, enqueue, onError };
  };
  // The kill-state is the collector's KILL_SDK verdict (99099), NOT an HTTP 401 and NOT an invalid
  // app token (which is 14019 → `permanent`). `code` is 0 because no HTTP status carried it.
  const fatal = () => new BugseeError('sdk switched off', 0, { fatal: true, serverCode: 99_099 });

  it('enters the kill-state on a fatal report result: onError once, halts, captures no-op', async () => {
    const err = fatal();
    const { client, store, onError } = killClient({
      enqueue: async () => ({ ok: false, error: err }),
    });
    const provider = { name: 'p', init: vi.fn(), start: vi.fn(), stop: vi.fn() } as CaptureProvider;
    client.addCaptureProvider(provider);
    client.launch();
    await client.logException(new Error('boom'));

    expect(onError).toHaveBeenCalledWith(err);
    expect(client.isLaunched()).toBe(false); // capture/detection halted
    expect(client.getStatus()).toBe(BugseeStatus.Stopped); // a killed SDK is not 'Launched'
    expect(provider.stop).toHaveBeenCalled(); // the capture coordinator was stopped
    // Subsequent captures are no-ops.
    client.log('after-kill');
    client.event('e');
    client.trace('t', 1);
    client.addBreadcrumb({ message: 'b' });
    const drained = await createCaptureExporter(store).drain();
    expect(drained.size).toBe(0);
    expect(await client.logException(new Error('again'))).toEqual({ ok: false }); // no-op
  });

  it('a throwing clearInterval at the kill still stops the providers and is told to onError after the kill verdict (#787)', async () => {
    const boom = new Error('clearInterval refused');
    const told: unknown[] = [];
    const sequence: string[] = [];
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const err = fatal();
    const client = createClient({
      uploadPipeline: {
        enqueue: async () => ({ ok: false, error: err }),
        flush: vi.fn(async () => true),
        drop: vi.fn(),
      },
      appToken: 'tok',
      getEnvironment,
      captureStore: store,
      scheduler: {
        setInterval: () => 'h',
        clearInterval: () => {
          throw boom;
        },
      },
      onError: (e) => {
        told.push(e);
        sequence.push(e === boom ? 'cancel-failure' : 'verdict');
      },
    });
    client.setLifecycleEventsListener((type) => {
      sequence.push(`lifecycle:${String(type)}`);
    });
    const provider = { name: 'p', init: vi.fn(), start: vi.fn(), stop: vi.fn() } as CaptureProvider;
    client.addCaptureProvider(provider);
    client.launch();
    await client.logException(new Error('boom'));
    expect(provider.stop).toHaveBeenCalledTimes(1);
    expect(client.getStatus()).toBe(BugseeStatus.Stopped);
    expect(told).toEqual([err, boom]); // the verdict first, then the failed cancel
    // the failed cancel is told only after the kill transition has announced Stopped
    expect(sequence.indexOf(`lifecycle:${String(LifecycleEvents.Stopped)}`)).toBeGreaterThanOrEqual(
      0,
    );
    expect(sequence.indexOf(`lifecycle:${String(LifecycleEvents.Stopped)}`)).toBeLessThan(
      sequence.indexOf('cancel-failure'),
    );
  });

  it('a throwing provider stop() at the kill is told to onError after the kill transition announced Stopped (#804)', async () => {
    const boom = new Error('provider stop refused');
    const sequence: string[] = [];
    const err = fatal();
    const client = createClient({
      uploadPipeline: {
        enqueue: async () => ({ ok: false, error: err }),
        flush: vi.fn(async () => true),
        drop: vi.fn(),
      },
      appToken: 'tok',
      getEnvironment,
      captureStore: createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY }),
      onError: (e) => sequence.push(e === boom ? 'failure' : 'verdict'),
    });
    client.setLifecycleEventsListener((type) => sequence.push(`lifecycle:${String(type)}`));
    const capture = captureProvider('cap');
    (capture.stop as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw boom;
    });
    const detection = detectionProvider('det');
    client.addCaptureProvider(capture);
    client.addDetectionProvider(detection);
    client.launch();
    await client.logException(new Error('boom'));
    expect(detection.stop).toHaveBeenCalledTimes(1); // the failing capture stop did not strand detection
    const kill = sequence.slice(sequence.indexOf('verdict'), sequence.indexOf('failure') + 1);
    expect(kill).toEqual([
      'verdict',
      `lifecycle:${String(LifecycleEvents.Stopping)}`,
      `lifecycle:${String(LifecycleEvents.Stopped)}`,
      'failure',
    ]);
  });

  it('a logException in the kill-state files nothing and still takes the context attached for it', async () => {
    const { client, enqueue } = killClient({
      enqueue: vi.fn(async () => ({ ok: false, error: fatal() })),
    });
    client.launch();
    await client.logException(new Error('boom')); // → kill
    const late = new Error('offline');
    late.stack = 'Error: offline\n    at net (/a.js:9:9)';
    const context = new Error('React component stack:');
    context.stack = 'React component stack:\n    in AfterKill';
    attachDisplayOnlyContext(late, context);
    await expect(client.logException(late)).resolves.toEqual({ ok: false });
    expect(enqueue).toHaveBeenCalledTimes(1); // nothing filed after the kill
    let link = buildCrashJson(late).exception;
    while (link?.cause !== undefined) link = link.cause;
    expect([link?.reason, link?.display_only]).toEqual(['offline', undefined]);
  });

  it('fires onError exactly once even when multiple fatal reports settle', async () => {
    const { client, onError } = killClient({
      enqueue: async () => ({ ok: false, error: fatal() }),
    });
    client.launch();
    const a = client.logException(new Error('a'));
    const b = client.logException(new Error('b')); // both in flight before either settles
    await Promise.all([a, b]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('stays dead: launch() after a kill is a no-op (does not re-arm capture)', async () => {
    const { client } = killClient({ enqueue: async () => ({ ok: false, error: fatal() }) });
    const provider = { name: 'p', init: vi.fn(), start: vi.fn(), stop: vi.fn() } as CaptureProvider;
    client.addCaptureProvider(provider);
    client.launch();
    await client.logException(new Error('boom')); // → kill
    (provider.start as ReturnType<typeof vi.fn>).mockClear();
    client.launch(); // attempt to re-arm a killed client
    expect(client.isLaunched()).toBe(false);
    expect(provider.start).not.toHaveBeenCalled(); // capture was NOT restarted
  });

  it('onKill: runs each listener once on the kill verdict, never on stop(), and a throwing one hurts nothing', async () => {
    const { client, onError } = killClient({
      enqueue: async () => ({ ok: false, error: fatal() }),
    });
    const first = vi.fn();
    const second = vi.fn();
    const internal = asInternalClient(client);
    internal.onKill(() => {
      throw new Error('listener bug');
    });
    internal.onKill(first);
    internal.onKill(second);
    client.launch();
    expect(first).not.toHaveBeenCalled();
    await client.logException(new Error('boom'));
    await client.logException(new Error('again')); // already killed: no second verdict
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(client.isLaunched()).toBe(false); // the kill still completed
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'listener bug' }));
  });

  it('onKill: a listener added after the kill runs at once; a plain stop() never fires them', async () => {
    const { client } = killClient({ enqueue: async () => ({ ok: false, error: fatal() }) });
    client.launch();
    const early = vi.fn();
    asInternalClient(client).onKill(early);
    await client.stop();
    expect(early).not.toHaveBeenCalled();

    const killed = killClient({ enqueue: async () => ({ ok: false, error: fatal() }) });
    killed.client.launch();
    await killed.client.logException(new Error('boom'));
    const late = vi.fn();
    asInternalClient(killed.client).onKill(late);
    expect(late).toHaveBeenCalledTimes(1);
  });

  it('does NOT kill on a non-fatal report failure', async () => {
    const nonFatal = new BugseeError('5xx', 500); // fatal defaults false
    const { client, store, onError } = killClient({
      enqueue: async () => ({ ok: false, error: nonFatal }),
    });
    client.launch();
    await client.logException(new Error('boom'));
    expect(onError).not.toHaveBeenCalled();
    expect(client.isLaunched()).toBe(true);
    client.log('still-capturing');
    expect((await createCaptureExporter(store).drain()).get('log')).toHaveLength(1);
  });
});

describe('createClient — flush/stop await pending reports', () => {
  const delay = (ms: number): Promise<void> =>
    new Promise((resolve) =>
      (globalThis as unknown as { setTimeout(cb: () => void, ms: number): unknown }).setTimeout(
        resolve,
        ms,
      ),
    );
  // Tracks whether a promise has settled yet (without consuming it).
  const tracked = <T>(p: Promise<T>) => {
    let settled = false;
    void p.finally(() => {
      settled = true;
    });
    return {
      p,
      get settled() {
        return settled;
      },
    };
  };
  // A trigger pipeline whose report() stays pending until we release it — modelling the async
  // assemble→enqueue→upload a report drives (report resolves only after the upload completes).
  const deferredTrigger = () => {
    const resolvers: Array<(r: UploadResult) => void> = [];
    const report = vi.fn<TriggerPipeline['report']>(
      () => new Promise<UploadResult>((resolve) => resolvers.push(resolve)),
    );
    return {
      triggerPipeline: { report } as TriggerPipeline,
      report,
      releaseAll: (r: UploadResult = { ok: true }) => {
        for (const res of resolvers) {
          res(r);
        }
      },
    };
  };

  it('flush() does not resolve until an in-flight logException report settles', async () => {
    const { triggerPipeline, report, releaseAll } = deferredTrigger();
    const client = createClient({ triggerPipeline });
    void client.logException(new Error('x'));
    expect(report).toHaveBeenCalledTimes(1);
    const f = tracked(client.flush());
    await delay(5);
    expect(f.settled).toBe(false); // report still assembling/uploading → flush waits
    releaseAll();
    expect(await f.p).toBe(true);
  });

  it('flush() awaits an in-flight detection report (fire-and-forget submission)', async () => {
    const { triggerPipeline, report, releaseAll } = deferredTrigger();
    const client = createClient({ triggerPipeline });
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    fire(createReportingRequest({ source: { type: 'crash' }, id: 'r1' }));
    expect(report).toHaveBeenCalledTimes(1);
    const f = tracked(client.flush());
    await delay(5);
    expect(f.settled).toBe(false);
    releaseAll();
    expect(await f.p).toBe(true);
  });

  it('stop() awaits an in-flight report before resolving', async () => {
    const { triggerPipeline, releaseAll } = deferredTrigger();
    const client = createClient({ triggerPipeline });
    client.launch();
    void client.logException(new Error('x'));
    const s = tracked(client.stop());
    await delay(5);
    expect(s.settled).toBe(false);
    releaseAll();
    expect(await s.p).toBe(true);
  });

  it('flush(timeout) resolves false when a report does not settle within the budget', async () => {
    const { triggerPipeline } = deferredTrigger(); // never released
    const client = createClient({ triggerPipeline });
    void client.logException(new Error('x'));
    expect(await client.flush(10)).toBe(false);
  });

  it('drains an in-flight report that rejects, without surfacing an unhandled rejection', async () => {
    // Explicitly watch for unhandled rejections: drainPending's own allSettled tolerates the
    // rejection regardless, so the ONLY thing distinguishing track's `.then(forget, forget)` from a
    // `.finally` (whose discarded derived promise re-raises) is whether an unhandled rejection fires.
    const proc = (
      globalThis as unknown as {
        process: {
          on(event: string, listener: (reason: unknown) => void): unknown;
          off(event: string, listener: (reason: unknown) => void): unknown;
        };
      }
    ).process;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    proc.on('unhandledRejection', onUnhandled);
    try {
      let reject!: (reason: unknown) => void;
      const report = vi.fn<TriggerPipeline['report']>(
        () => new Promise<UploadResult>((_resolve, rej) => (reject = rej)),
      );
      const client = createClient({ triggerPipeline: { report } as TriggerPipeline });
      const logged = client.logException(new Error('x'));
      logged.catch(() => {}); // the public promise rejects too; handle it so it isn't "unhandled"
      const f = tracked(client.flush());
      await delay(5);
      expect(f.settled).toBe(false); // still awaiting the pending report
      reject(new Error('report blew up'));
      expect(await f.p).toBe(true); // allSettled tolerates the rejection; flush still resolves
      await delay(10); // let any unhandled rejection settle into a macrotask
      expect(unhandled).toEqual([]); // track must not leak the rejection (reverting to .finally would)
    } finally {
      proc.off('unhandledRejection', onUnhandled);
    }
  });

  it('tracks a dropped report when a detection fires with no trigger pipeline', async () => {
    const client = createClient(); // no triggerPipeline → report resolves {ok:false}
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    fire(createReportingRequest({ source: { type: 'crash' }, id: 'r1' }));
    expect(await client.flush()).toBe(true); // the settled {ok:false} report drains
  });

  it('a report that already settled does not block a later flush', async () => {
    // (The pending-set cleanup itself is non-observable memory hygiene — a resolved promise left in
    // the set wouldn't change flush; what's validated here is that a settled report can't stall flush.)
    const { triggerPipeline, releaseAll } = deferredTrigger();
    const client = createClient({ triggerPipeline });
    void client.logException(new Error('x'));
    releaseAll(); // report settles before flush is called
    await delay(0);
    expect(await client.flush()).toBe(true);
  });
});

function tickStore() {
  const tick = vi.fn();
  const store: CaptureStore = {
    add: vi.fn(),
    tick,
    snapshot: () =>
      ({
        stream: async function* () {},
        drainAll: async () => new Map(),
        release: () => {},
      }) as CaptureSnapshot,
    clear: vi.fn(),
  };
  return { store, tick };
}

function fakeScheduler() {
  const calls: Array<{ cb: () => void; ms: number }> = [];
  const cleared: unknown[] = [];
  const scheduler: Scheduler = {
    setInterval: (cb, ms) => {
      calls.push({ cb, ms });
      return `handle-${calls.length}`;
    },
    clearInterval: (handle) => {
      cleared.push(handle);
    },
  };
  return { scheduler, calls, cleared };
}

describe('createClient — capture-store tick timer', () => {
  it('ticks the store on the scheduler interval (default 1000ms) while launched', () => {
    const { store, tick } = tickStore();
    const sched = fakeScheduler();
    createClient({
      captureStore: store,
      scheduler: sched.scheduler,
      clock: fixedClock(7777),
    }).launch();
    expect(sched.calls).toHaveLength(1);
    expect(sched.calls[0]?.ms).toBe(1000);
    sched.calls[0]?.cb(); // fire the interval
    expect(tick).toHaveBeenCalledWith(7777);
  });

  it('a scheduler whose clearInterval throws still stops every provider, and the failure goes to onError (#787)', async () => {
    const { store, tick } = tickStore();
    const boom = new Error('clearInterval refused');
    const sched = fakeScheduler();
    const scheduler: Scheduler = {
      ...sched.scheduler,
      clearInterval: () => {
        throw boom;
      },
    };
    const onError = vi.fn();
    const client = createClient({
      captureStore: store,
      scheduler,
      clock: fixedClock(1),
      onError,
    });
    const capture = captureProvider('cap');
    const detection = detectionProvider('det');
    client.addCaptureProvider(capture);
    client.addDetectionProvider(detection);
    client.launch();
    await expect(client.stop()).resolves.toBeDefined();
    expect(sched.calls).toHaveLength(1);
    sched.calls[0]?.cb(); // the interval the scheduler failed to cancel still fires: a stopped client must not tick its store
    expect(tick).not.toHaveBeenCalled();
    expect(capture.stop).toHaveBeenCalledTimes(1);
    expect(detection.stop).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('an onError that relaunches from a failed clearInterval gets a client whose providers really run again (#787)', async () => {
    const { store } = tickStore();
    const boom = new Error('clearInterval refused');
    const sched = fakeScheduler();
    let refuse = true;
    const scheduler: Scheduler = {
      ...sched.scheduler,
      clearInterval: (handle) => {
        if (refuse) {
          refuse = false;
          throw boom;
        }
        sched.scheduler.clearInterval(handle);
      },
    };
    const client = createClient({
      captureStore: store,
      scheduler,
      clock: fixedClock(1),
      onError: (error) => {
        if (error === boom) client.launch(); // the host restarts on failure, synchronously
      },
    });
    const capture = captureProvider('cap');
    const detection = detectionProvider('det');
    client.addCaptureProvider(capture);
    client.addDetectionProvider(detection);
    client.launch();
    await client.stop();
    expect(capture.start).toHaveBeenCalledTimes(2); // the relaunch really started them, after the old session was stopped
    expect(detection.start).toHaveBeenCalledTimes(2);
    expect(capture.stop).toHaveBeenCalledTimes(1);
    expect(detection.stop).toHaveBeenCalledTimes(1);
    expect(client.isLaunched()).toBe(true);
    expect(client.getStatus()).toBe(BugseeStatus.Launched); // `stopping` is cleared, not left behind by the superseded stop
  });

  it('an onError that relaunches from a throwing capture-provider stop() meets a fully stopped client (#804)', async () => {
    const { store } = tickStore();
    const boom = new Error('capture stop refused');
    const sched = fakeScheduler();
    let relaunched = false;
    const client = createClient({
      captureStore: store,
      scheduler: sched.scheduler,
      clock: fixedClock(1),
      onError: (error) => {
        if (error === boom && !relaunched) {
          relaunched = true;
          client.launch(); // synchronously, while the old teardown is still running
        }
      },
    });
    const capture = captureProvider('cap');
    (capture.stop as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw boom;
    });
    const detection = detectionProvider('det');
    client.addCaptureProvider(capture);
    client.addDetectionProvider(detection);
    client.launch();
    await client.stop();
    expect(capture.start).toHaveBeenCalledTimes(2);
    expect(detection.start).toHaveBeenCalledTimes(2); // the relaunch did not hit "already started"
    expect(detection.stop).toHaveBeenCalledTimes(1); // only the OLD session's providers were stopped
    expect(client.isLaunched()).toBe(true);
    expect(client.getStatus()).toBe(BugseeStatus.Launched);
  });

  it('a throwing detection-provider stop() is reported while the client is Stopping, after the providers stopped (#804)', async () => {
    const { store } = tickStore();
    const boom = new Error('detection stop refused');
    const seen: Array<{ error: unknown; status: BugseeStatus }> = [];
    const client = createClient({
      captureStore: store,
      scheduler: fakeScheduler().scheduler,
      clock: fixedClock(1),
      onError: (error) => seen.push({ error, status: client.getStatus() }),
    });
    const detection = detectionProvider('det');
    (detection.stop as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw boom;
    });
    client.addDetectionProvider(detection);
    client.launch();
    await client.stop();
    expect(seen).toEqual([{ error: boom, status: BugseeStatus.Stopping }]);
  });

  it('every halt failure is reported, in order: the cancel, then capture, then detection (#804)', async () => {
    const { store } = tickStore();
    const cancel = new Error('cancel refused');
    const cap = new Error('capture stop refused');
    const det = new Error('detection stop refused');
    const told: unknown[] = [];
    const client = createClient({
      captureStore: store,
      scheduler: {
        setInterval: () => 'h',
        clearInterval: () => {
          throw cancel;
        },
      },
      clock: fixedClock(1),
      onError: (e) => told.push(e),
    });
    const capture = captureProvider('cap');
    (capture.stop as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw cap;
    });
    const detection = detectionProvider('det');
    (detection.stop as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw det;
    });
    client.addCaptureProvider(capture);
    client.addDetectionProvider(detection);
    client.launch();
    await client.stop();
    expect(told).toEqual([cancel, cap, det]);
  });

  it('an onError that calls stop() from a failed clearInterval is handed the real drain, not an early true (#787)', async () => {
    const { store } = tickStore();
    const boom = new Error('clearInterval refused');
    const sched = fakeScheduler();
    let openFlush: () => void = () => {};
    let inner: Promise<boolean> | undefined;
    const client = createClient({
      captureStore: store,
      scheduler: {
        ...sched.scheduler,
        clearInterval: () => {
          throw boom;
        },
      },
      uploadPipeline: {
        enqueue: async () => ({ ok: true }),
        flush: () =>
          new Promise<boolean>((resolve) => {
            openFlush = () => resolve(true);
          }),
        drop: vi.fn(),
      },
      appToken: 'tok',
      getEnvironment,
      clock: fixedClock(1),
      onError: (error) => {
        if (error === boom) inner = client.stop();
      },
    });
    client.launch();
    const outer = client.stop();
    expect(inner).toBeDefined();
    let innerDone = false;
    void inner?.then(() => {
      innerDone = true;
    });
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    expect(innerDone).toBe(false); // it answers for the drain still running, not for an already finished one
    openFlush();
    await expect(outer).resolves.toBe(true);
    await expect(inner).resolves.toBe(true);
    expect(client.getStatus()).toBe(BugseeStatus.Stopped);
  });

  describe('with a background-capable scheduler (#519)', () => {
    const backgroundScheduler = () => {
      const sched = fakeScheduler();
      const posted: Array<() => void> = [];
      const scheduler: Scheduler = {
        ...sched.scheduler,
        postBackground: (cb) => {
          posted.push(cb);
        },
      };
      return { ...sched, scheduler, posted };
    };

    it('defers the tick to the background queue instead of running it in the timer task', () => {
      const { store, tick } = tickStore();
      const sched = backgroundScheduler();
      createClient({
        captureStore: store,
        scheduler: sched.scheduler,
        clock: fixedClock(7777),
      }).launch();
      sched.calls[0]?.cb();
      expect(tick).not.toHaveBeenCalled();
      expect(sched.posted).toHaveLength(1);
      sched.posted[0]?.();
      expect(tick).toHaveBeenCalledWith(7777);
    });

    it('queues at most one tick: a busy page that starves the queue does not pile them up', () => {
      const { store, tick } = tickStore();
      const sched = backgroundScheduler();
      createClient({ captureStore: store, scheduler: sched.scheduler }).launch();
      sched.calls[0]?.cb();
      sched.calls[0]?.cb();
      sched.calls[0]?.cb();
      expect(sched.posted).toHaveLength(1);
      sched.posted[0]?.();
      sched.calls[0]?.cb(); // the queue drained: the next interval queues again
      expect(sched.posted).toHaveLength(2);
      expect(tick).toHaveBeenCalledTimes(1);
    });

    it("a tick that fires after stop() is dropped (the store is no longer the client's to tick)", async () => {
      const { store, tick } = tickStore();
      const sched = backgroundScheduler();
      const client = createClient({ captureStore: store, scheduler: sched.scheduler });
      client.launch();
      sched.calls[0]?.cb();
      await client.stop();
      sched.posted[0]?.();
      expect(tick).not.toHaveBeenCalled();
    });

    it('a tick queued by a PREVIOUS launch is dropped after a relaunch (the new launch queues its own)', async () => {
      const { store, tick } = tickStore();
      const sched = backgroundScheduler();
      const client = createClient({ captureStore: store, scheduler: sched.scheduler });
      client.launch();
      sched.calls[0]?.cb();
      await client.stop();
      client.launch();
      sched.posted[0]?.(); // the old launch's tick
      expect(tick).not.toHaveBeenCalled();
      sched.calls[1]?.cb();
      sched.posted[1]?.();
      expect(tick).toHaveBeenCalledTimes(1);
    });

    it('a postBackground that throws is told to onError and the tick still runs, now and at every later interval', () => {
      const { store, tick } = tickStore();
      const sched = fakeScheduler();
      const onError = vi.fn();
      createClient({
        captureStore: store,
        scheduler: {
          ...sched.scheduler,
          postBackground: () => {
            throw new Error('cannot defer');
          },
        },
        onError,
      }).launch();
      expect(() => sched.calls[0]?.cb()).not.toThrow();
      sched.calls[0]?.cb();
      expect(tick).toHaveBeenCalledTimes(2);
      expect(onError).toHaveBeenCalledTimes(2);
    });

    it('a deferred tick that throws goes to onError, never out of the queue', () => {
      const { store, tick } = tickStore();
      tick.mockImplementation(() => {
        throw new Error('rotate failed');
      });
      const sched = backgroundScheduler();
      const onError = vi.fn();
      createClient({ captureStore: store, scheduler: sched.scheduler, onError }).launch();
      sched.calls[0]?.cb();
      expect(() => sched.posted[0]?.()).not.toThrow();
      expect(onError).toHaveBeenCalledTimes(1);
    });
  });

  describe('a store that needs no ticks', () => {
    const streaming = () => createStreamingCaptureStore({ post: () => {}, encodeEntry: () => '' });

    it('gets no interval, on the first launch, after stop() and on a relaunch', async () => {
      const sched = fakeScheduler();
      const onError = vi.fn();
      const client = createClient({
        captureStore: streaming(),
        scheduler: sched.scheduler,
        onError,
      });
      client.launch();
      await client.stop();
      client.launch();
      await client.stop();
      expect(sched.calls).toHaveLength(0);
      expect(sched.cleared).toEqual([]);
      expect(onError).not.toHaveBeenCalled();
    });

    it.each([
      ['a store that says nothing', () => tickStore().store],
      [
        'the memory store',
        () => createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY }),
      ],
    ])('%s keeps its interval, cleared by stop() and started again by a relaunch', async (_, make) => {
      const sched = fakeScheduler();
      const client = createClient({ captureStore: make(), scheduler: sched.scheduler });
      client.launch();
      await client.stop();
      client.launch();
      await client.stop();
      expect(sched.calls.map((c) => c.ms)).toEqual([1000, 1000]);
      expect(sched.cleared).toEqual(['handle-1', 'handle-2']);
    });
  });

  it('uses the configured tickIntervalMs', () => {
    const { store } = tickStore();
    const sched = fakeScheduler();
    createClient({ captureStore: store, scheduler: sched.scheduler, tickIntervalMs: 250 }).launch();
    expect(sched.calls[0]?.ms).toBe(250);
  });

  it('does not start a timer before launch', () => {
    const { store } = tickStore();
    const sched = fakeScheduler();
    createClient({ captureStore: store, scheduler: sched.scheduler });
    expect(sched.calls).toHaveLength(0);
  });

  it('clears the tick timer on stop', async () => {
    const { store } = tickStore();
    const sched = fakeScheduler();
    const client = createClient({ captureStore: store, scheduler: sched.scheduler });
    client.launch();
    await client.stop();
    expect(sched.cleared).toEqual(['handle-1']);
  });

  it('a throwing tick is routed to onError, never thrown out of the timer (no uncaughtException)', () => {
    const { store } = tickStore();
    (store.tick as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('tick boom'); // e.g. a backend that throws — must not crash the host via the timer
    });
    const sched = fakeScheduler();
    const onError = vi.fn();
    createClient({ captureStore: store, scheduler: sched.scheduler, onError }).launch();
    expect(() => sched.calls[0]?.cb()).not.toThrow(); // the interval callback must never throw
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'tick boom' }));
  });

  it('drives the store via the global timers by default, and stops on stop()', async () => {
    vi.useFakeTimers();
    try {
      const { store, tick } = tickStore();
      const client = createClient({ captureStore: store, clock: fixedClock(123) }); // default scheduler
      client.launch();
      vi.advanceTimersByTime(1000);
      expect(tick).toHaveBeenCalledWith(123);
      await client.stop();
      tick.mockClear();
      vi.advanceTimersByTime(3000);
      expect(tick).not.toHaveBeenCalled(); // timer cleared on stop
    } finally {
      vi.useRealTimers();
    }
  });

  // A browser timer has no unref: the flush / stop deadline must not stay pending after the drain won the race (issue #333).
  it('flush(timeout) and stop(timeout) cancel their deadline timer once the drain has answered', async () => {
    vi.useFakeTimers();
    try {
      const { store } = tickStore();
      const client = createClient({
        captureStore: store,
        scheduler: fakeScheduler().scheduler,
      });
      client.launch();
      const before = vi.getTimerCount();
      await expect(client.flush(30_000)).resolves.toBe(true);
      expect(vi.getTimerCount()).toBe(before); // flush's 30 s deadline is gone
      await expect(client.stop(30_000)).resolves.toBe(true);
      expect(vi.getTimerCount()).toBe(before); // and stop's
    } finally {
      vi.useRealTimers();
    }
  });

  it('a deadline that elapses first still answers false, and its timer is spent', async () => {
    vi.useFakeTimers();
    try {
      const { store } = tickStore();
      let release: (ok: boolean) => void = () => undefined;
      const pending = new Promise<boolean>((resolve) => (release = resolve));
      const client = createClient({
        captureStore: store,
        scheduler: fakeScheduler().scheduler,
        uploadPipeline: { enqueue: vi.fn(), flush: () => pending } as never,
      });
      client.launch();
      const before = vi.getTimerCount();
      const answer = client.flush(50);
      expect(vi.getTimerCount()).toBe(before + 1); // the deadline is armed
      await vi.advanceTimersByTimeAsync(60);
      await expect(answer).resolves.toBe(false);
      expect(vi.getTimerCount()).toBe(before); // spent: fired and nothing left pending
      release(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

// An incident drains only the faulting TENANT.
//
// The client-level statement of the leak proven on real workerd, where tenant C's bundle carried tenant
// A's and B's secrets. Store, aggregator and exporter are all REAL
// here — only the context provider is driven, standing in for per-DO contexts in one isolate.
describe('createClient — per-tenant capture isolation', () => {
  it('an incident in one tenant enqueues that tenant only', async () => {
    let current: RequestContext | undefined;
    const store = createPartitionedCaptureStore({
      createPartition: () => createMemoryCaptureStore(),
    });
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      captureStore: store,
      contextProvider: { getCurrent: () => current },
    });

    current = { contextId: 'ca', owner: 'tenant-A' };
    client.log('SECRET-OF-A');
    current = { contextId: 'cb', owner: 'tenant-B' };
    client.log('SECRET-OF-B');
    current = { contextId: 'cc', owner: 'tenant-C' };
    client.log('INCIDENT-IN-C');
    await client.logException(new Error('boom in C'));

    const bundle = enqueue.mock.calls[0]?.[0] as { body: Uint8Array };
    const files = unzipSync(bundle.body as Uint8Array) as Record<string, Uint8Array>;
    const text = Object.values(files)
      .map((b) => strFromU8(b))
      .join('\n');
    expect(text).toContain('INCIDENT-IN-C');
    expect(text).not.toContain('SECRET-OF-A');
    expect(text).not.toContain('SECRET-OF-B');
  });

  it('a prepared upload freezes only the tenant it was prepared in', async () => {
    let current: RequestContext | undefined;
    const store = createPartitionedCaptureStore({
      createPartition: () => createMemoryCaptureStore(),
    });
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      captureStore: store,
      contextProvider: { getCurrent: () => current },
    });
    current = { contextId: 'ca', owner: 'tenant-A' };
    client.log('SECRET-OF-A');
    current = { contextId: 'cc', owner: 'tenant-C' };
    client.log('MINE-IN-C');

    await client.prepareUpload()?.send({ summary: 'from C' });

    const files = unzipSync((enqueue.mock.calls[0]?.[0] as { body: Uint8Array }).body) as Record<
      string,
      Uint8Array
    >;
    const text = Object.values(files)
      .map((b) => strFromU8(b))
      .join('\n');
    expect(text).toContain('MINE-IN-C');
    expect(text).not.toContain('SECRET-OF-A');
  });

  // Round 20: an owner the application broke (not a string, a throwing getter) is NO owner, on the write and on the drain alike: the
  // entries land in the default partition, the report (and a prepared upload) drains the default partition only, never another
  // tenant's, and the report is still sent.
  it('an owner that is not a string or cannot be read is no owner: default partition only, report sent', async () => {
    let current: unknown;
    const store = createPartitionedCaptureStore({
      createPartition: () => createMemoryCaptureStore(),
    });
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      captureStore: store,
      contextProvider: { getCurrent: () => current as RequestContext },
    });
    current = { contextId: 'ca', owner: 'tenant-A' };
    client.log('SECRET-OF-A');
    current = { contextId: 'cx', owner: { id: 'x' } };
    client.log('BROKEN-OWNER-LOG');
    current = Object.defineProperty({ contextId: 'cy' }, 'owner', {
      get() {
        throw new Error('owner getter');
      },
    });
    client.log('THROWING-OWNER-LOG');
    await expect(client.logException(new Error('boom'))).resolves.toEqual({ ok: true });
    current = { contextId: 'cx', owner: 42 };
    await client.prepareUpload()?.send({ summary: 'prepared' });
    expect(enqueue).toHaveBeenCalledTimes(2);
    for (const call of enqueue.mock.calls) {
      const files = unzipSync((call[0] as { body: Uint8Array }).body) as Record<string, Uint8Array>;
      const text = Object.values(files)
        .map((b) => strFromU8(b))
        .join('\n');
      expect(text).toContain('BROKEN-OWNER-LOG');
      expect(text).toContain('THROWING-OWNER-LOG');
      expect(text).not.toContain('SECRET-OF-A');
    }
  });

  it('with no owners in play, the bundle still carries everything (single-tenant unchanged)', async () => {
    const store = createPartitionedCaptureStore({
      createPartition: () => createMemoryCaptureStore(),
    });
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      captureStore: store,
    });
    client.log('FIRST');
    client.log('SECOND');
    await client.logException(new Error('boom'));
    const bundle = enqueue.mock.calls[0]?.[0] as { body: Uint8Array };
    const files = unzipSync(bundle.body as Uint8Array) as Record<string, Uint8Array>;
    const text = Object.values(files)
      .map((b) => strFromU8(b))
      .join('\n');
    expect(text).toContain('FIRST');
    expect(text).toContain('SECOND');
  });
});

describe('createClient — upload (manual report)', () => {
  const upload = () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    const sent = (): Bundle['request'] => (enqueue.mock.calls[0]?.[0] as Bundle).request;
    return { client, enqueue, sent };
  };

  it('reports with the code_upload trigger and the supplied fields', async () => {
    const { client, sent } = upload();

    const result = await client.upload({
      summary: 'Checkout is stuck',
      description: 'Spinner never stops',
      severity: 'critical',
      labels: ['checkout', 'payments'],
      email: 'jane@example.com',
    });

    expect(result).toEqual({ ok: true });
    expect(sent().source.type).toBe('code_upload');
    expect(sent().summary).toBe('Checkout is stuck');
    expect(sent().description).toBe('Spinner never stops');
    expect(sent().labels).toEqual(['checkout', 'payments']);
    expect(sent().email).toBe('jane@example.com');
    expect(sent().severity).toBe(4); // critical on the wire
  });

  it('attaches UploadOptions.attachments to the uploaded bundle and drops over-limit ones to onError', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const onError = vi.fn();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, onError });

    await client.upload({
      attachments: [
        { name: 'one', data: 'a' },
        { name: 'two', data: 'b' },
        { name: 'three', data: 'c' },
        { name: 'four', data: 'd' },
      ],
    });

    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    const files = unzipSync(bundle.body as Uint8Array) as Record<string, Uint8Array>;
    const manifest = JSON.parse(strFromU8(files['manifest.json'] as Uint8Array));
    const names = manifest.files
      .filter((f: { type: string }) => f.type === 'attachment')
      .map((f: { name: string }) => f.name);
    expect(names).toEqual(['one', 'two', 'three']);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('a THROWING user onError never loses a report that carries a bad attachment', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const onError = vi.fn(() => {
      throw new Error('the app\u2019s onError is broken');
    });
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, onError });

    const result = await client.upload({
      attachments: [
        { name: 'ok', data: 'fine' },
        { name: '', data: 'x' },
        'junk',
        { name: 'x', data: 'y', fileName: 42 },
      ],
    } as never);

    expect(result.ok).toBe(true);
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    const files = unzipSync(bundle.body as Uint8Array) as Record<string, Uint8Array>;
    const manifest = JSON.parse(strFromU8(files['manifest.json'] as Uint8Array));
    const names = manifest.files
      .filter((f: { type: string }) => f.type === 'attachment')
      .map((f: { name: string }) => f.name);
    expect(names).toEqual(['ok', 'x']);
    expect(onError).toHaveBeenCalled();
  });

  it('a throwing onError and a FROZEN report (limits cannot be applied at submit) still deliver', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const onError = vi.fn(() => {
      throw new Error('the app\u2019s onError is broken');
    });
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, onError });
    client.setReportHandler({
      before: (request) => {
        Object.freeze(request.report.userAttachments);
        Object.freeze(request.report);
        return request;
      },
    });

    const result = await client.upload({
      attachments: [
        { name: 'ok', data: 'fine' },
        { name: '', data: 'x' },
      ],
    } as never);

    expect(result.ok).toBe(true);
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    const files = unzipSync(bundle.body as Uint8Array) as Record<string, Uint8Array>;
    const manifest = JSON.parse(strFromU8(files['manifest.json'] as Uint8Array));
    expect(
      manifest.files
        .filter((f: { type: string }) => f.type === 'attachment')
        .map((f: { name: string }) => f.name),
    ).toEqual(['ok']);
  });

  it('delivers the report for a plain-JS attachment with a non-string fileName', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const onError = vi.fn();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, onError });

    const result = await client.upload({
      attachments: [{ name: 'x', data: 'y', fileName: 42 }],
    } as never);

    expect(result.ok).toBe(true);
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    const files = unzipSync(bundle.body as Uint8Array) as Record<string, Uint8Array>;
    const manifest = JSON.parse(strFromU8(files['manifest.json'] as Uint8Array));
    const entry = manifest.files.find((f: { type: string }) => f.type === 'attachment');
    expect(entry.attrs.fileName).toBe('x');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('persists attachments in the recovery marker already limited and JSON-safe', async () => {
    const { uploadPipeline } = fakeUpload();
    const { store, put } = fakeMarkers();
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      onError,
      reportMarkers: { store, generation: 1 },
    });
    const bytes = new Uint8Array([0, 7, 255]);

    await client.upload({
      attachments: [
        { name: 'bin', data: bytes },
        { name: 'huge', data: new Uint8Array(3 * 1024 * 1024 + 1) },
        { name: 'bad', data: 'x', fileName: 42 as never },
      ],
    });

    const marker = put.mock.calls[0]?.[0] as ReportMarker;
    const wire = JSON.stringify(marker);
    expect(wire.length).toBeLessThan(2000); // the 3 MB attachment never reached the marker
    const back = decodeRequestFromMarker(JSON.parse(wire).request, vi.fn());
    const names = back.report.userAttachments?.map((a) => a.name);
    expect(names).toEqual(['bin', 'bad']);
    expect(Array.from(back.report.userAttachments?.[0]?.data as Uint8Array)).toEqual([0, 7, 255]);
    expect(onError).toHaveBeenCalledTimes(2); // the oversize one and the bad fileName, once each
  });

  it('still delivers a report whose handler froze it (attachment normalisation cannot assign)', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const onError = vi.fn();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, onError });
    client.setReportHandler({
      before: (request) => {
        Object.freeze(request.report);
        return request;
      },
    });
    const result = await client.upload({ attachments: [{ name: 'a', data: 'x' }] });
    expect(result.ok).toBe(true);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('what ReportHandler.after adds reaches the recovery marker: a recovered report equals the live one', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const { store, put } = fakeMarkers();
    const wires: string[] = []; // what a real store would have serialised AT each put
    put.mockImplementation((marker) => {
      wires.push(JSON.stringify(marker));
    });
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });
    client.setReportHandler({
      after: (request) => {
        request.report.summary = 'edited-by-after';
        request.report.labels.push('late-label');
        addReportAttachment(request.report, { name: 'late.bin', data: new Uint8Array([9, 8, 7]) });
        // Over the limit: the marker must stay bounded however late the attachment arrives.
        addReportAttachment(request.report, {
          name: 'huge',
          data: new Uint8Array(3 * 1024 * 1024 + 1),
        });
      },
    });

    client.setAttribute('k', 1);
    client.setUserIdentifier('u@e.com');
    await client.upload({ summary: 'original' });

    const live = (enqueue.mock.calls[0]?.[0] as Bundle).request;
    expect(live.summary).toBe('edited-by-after');
    const markers = wires.map((w) => JSON.parse(w) as ReportMarker);
    expect(markers).toHaveLength(2); // the submit-time marker, then the one carrying what `after` did
    const last = markers[1] as ReportMarker;
    expect(wires[1]?.length).toBeLessThan(2000); // 3 MB never reached the marker
    const recovered = decodeRequestFromMarker(last.request, vi.fn());
    expect(recovered.report.summary).toBe(live.summary);
    expect(recovered.report.labels).toEqual(live.labels);
    expect(recovered.report.userAttachments?.map((a) => a.name)).toEqual(['late.bin']);
    expect(last.attributes).toEqual(markers[0]?.attributes);
    // `after` was shown the global attributes inside `report.attributes`, so the marker carries them THERE, and its own global layer is empty
    // (a key `after` removed must not come back on recovery).
    expect(last.attributes).toEqual({});
    expect(recovered.report.attributes).toEqual({ k: 1 });
    expect(last.userIdentifier).toBeNull();
    expect(recovered.report.email).toBe('u@e.com');
    expect(markers[0]?.request.report.summary).toBe('original'); // what was persisted FIRST
  });

  it('a retained `before` swaps a sendable attachment for over-limit data and `after` edits it at the same length: the marker is still rewritten (#809)', async () => {
    // The signature of an over-limit attachment is its length alone, so two different over-limit payloads of one length compare equal. The
    // rewrite gate must not read that as "unchanged": the marker written at submit still holds the ORIGINAL sendable attachment, which the
    // live report (assembly drops the over-limit data) does not send, so a crash-recovered report would replay what the live one excluded.
    const { uploadPipeline, enqueue } = fakeUpload();
    const { store, put } = fakeMarkers();
    const wires: string[] = [];
    put.mockImplementation((marker) => {
      wires.push(JSON.stringify(marker));
    });
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });
    const over = (fill: number) => new Uint8Array(3 * 1024 * 1024 + 1).fill(fill);
    client.setReportHandler({
      before: (request) => {
        // Kept: it edits the request after submit (the marker is already written), before assembly reads it.
        void Promise.resolve().then(() => {
          (request.report.userAttachments as Array<{ name: string; data: unknown }>)[0] = {
            name: 'orig.bin',
            data: over(1),
          };
        });
        return request;
      },
      after: (request) => {
        (request.report.userAttachments as Array<{ name: string; data: unknown }>)[0] = {
          name: 'orig.bin',
          data: over(2),
        };
      },
    });
    await client.upload({
      summary: 's',
      attachments: [{ name: 'orig.bin', data: new Uint8Array([1, 2, 3]) }],
    });

    const markers = wires.map((w) => JSON.parse(w) as ReportMarker);
    expect(
      decodeRequestFromMarker(
        (markers[0] as ReportMarker).request,
        vi.fn(),
      ).report.userAttachments?.map((a) => a.name),
    ).toEqual(['orig.bin']); // submit time: the sendable original
    expect(markers).toHaveLength(2); // rewritten
    const recovered = decodeRequestFromMarker((markers[1] as ReportMarker).request, vi.fn());
    expect(recovered.report.userAttachments ?? []).toEqual([]); // the original is gone: nothing a recovery could replay
    const live = unzipSync(
      ((enqueue.mock.calls[0]?.[0] as Bundle).body ?? new Uint8Array()) as Uint8Array,
    );
    expect(Object.keys(live).some((k) => k.includes('orig'))).toBe(false); // and the live report did not send it either
  });

  it('does not rewrite the marker when there is no `after` handler, or the write throws', async () => {
    const { uploadPipeline } = fakeUpload();
    const { store, put } = fakeMarkers();
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      onError,
      reportMarkers: { store, generation: 1 },
    });
    await client.upload({ summary: 'plain' });
    expect(put).toHaveBeenCalledTimes(1);

    client.setReportHandler({
      after: (request) => {
        request.report.summary = 'edited';
      },
    });
    put.mockImplementationOnce(() => {}); // the submit-time write succeeds ...
    put.mockImplementationOnce(() => {
      throw new Error('disk full'); // ... the rewrite fails: reported, never fatal
    });
    const result = await client.upload({ summary: 'second' });
    expect(result.ok).toBe(true);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'disk full' }));
  });

  it('an `after` handler that changes nothing leaves the marker written once', async () => {
    const { uploadPipeline } = fakeUpload();
    const { store, put } = fakeMarkers();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });
    const after = vi.fn();
    client.setReportHandler({ after });
    await client.upload({
      summary: 's',
      description: 'd',
      labels: ['l'],
      attachments: [{ name: 'a', data: 'xyz' }],
    });
    expect(after).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('a binary attachment that changes size rewrites the marker', async () => {
    const { uploadPipeline } = fakeUpload();
    const { store, put } = fakeMarkers();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });
    client.setReportHandler({
      after: (request) => {
        if (request.report.userAttachments) {
          const old = request.report.userAttachments[0] as ReportAttachmentInput;
          request.report.userAttachments[0] = { ...old, data: new Uint8Array(8) }; // same name/type, only the size differs
        }
      },
    });
    await client.upload({ summary: 's', attachments: [{ name: 'a', data: new Uint8Array(3) }] });
    expect(put).toHaveBeenCalledTimes(2);
  });

  it('an unreadable report (signature throws) is treated as changed and rewritten', async () => {
    const { uploadPipeline } = fakeUpload();
    const { store, put } = fakeMarkers();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      onError: () => {},
      reportMarkers: { store, generation: 1 },
    });
    client.setReportHandler({
      before: (request) => {
        request.report.attributes.big = BigInt(1) as never; // JSON.stringify throws on a BigInt
        return request;
      },
      after: () => {},
    });
    await client.upload({ summary: 's' });
    expect(put).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'summary',
      (r: Report) => {
        r.summary = 'changed';
      },
    ],
    [
      'description',
      (r: Report) => {
        r.description = 'changed';
      },
    ],
    [
      'labels',
      (r: Report) => {
        r.labels.push('new');
      },
    ],
    [
      'attributes',
      (r: Report) => {
        r.attributes.extra = 1;
      },
    ],
    [
      'attachment count',
      (r: Report) => {
        addReportAttachment(r, { name: 'b', data: 'q' });
      },
    ],
    [
      'attachment size',
      (r: Report) => {
        if (r.userAttachments) r.userAttachments[0] = { name: 'a', data: 'longer-data' };
      },
    ],
    [
      'severity',
      (r: Report) => {
        r.severity = 'low';
      },
    ],
    [
      'email',
      (r: Report) => {
        r.email = 'x@y.z';
      },
    ],
    [
      'type',
      (r: Report) => {
        r.type = 'crash';
      },
    ],
    [
      'attachment name',
      (r: Report) => {
        if (r.userAttachments)
          r.userAttachments[0] = {
            ...(r.userAttachments[0] as ReportAttachmentInput),
            name: 'renamed',
          };
      },
    ],
    [
      'attachment mimeType',
      (r: Report) => {
        if (r.userAttachments)
          r.userAttachments[0] = {
            ...(r.userAttachments[0] as ReportAttachmentInput),
            mimeType: 'text/x',
          };
      },
    ],
    [
      'attachment fileName',
      (r: Report) => {
        if (r.userAttachments)
          r.userAttachments[0] = {
            ...(r.userAttachments[0] as ReportAttachmentInput),
            fileName: 'f.txt',
          };
      },
    ],
    [
      'signatures',
      (r: Report) => {
        r.signatures.push('sig');
      },
    ],
    [
      'crash frame count',
      (r: Report) => {
        const crash = r.crash as { exception: { frames: unknown[] } };
        crash.exception.frames.pop();
      },
    ],
    [
      'crash frame locals',
      (r: Report) => {
        const crash = r.crash as { exception: { frames: { variables?: unknown }[] } };
        for (const f of crash.exception.frames) f.variables = { scrubbed: '1' };
      },
    ],
    [
      'crash cause chain frame locals',
      (r: Report) => {
        const cause = (r.crash as { exception: { cause?: { frames: { variables?: unknown }[] } } })
          .exception.cause;
        for (const f of cause?.frames ?? []) delete f.variables;
      },
    ],
    [
      'crash cause reason',
      (r: Report) => {
        (r.crash as { exception: { cause: { reason: string } } }).exception.cause.reason =
          'scrubbed';
      },
    ],
    [
      'crash exception name',
      (r: Report) => {
        (r.crash as { exception: { name: string } }).exception.name = 'Scrubbed';
      },
    ],
    [
      'crash domain',
      (r: Report) => {
        (r.crash as unknown as { domain: string }).domain = 'scrubbed';
      },
    ],
    [
      'same-length string attachment (masked with *)',
      (r: Report) => {
        if (r.userAttachments)
          r.userAttachments[0] = {
            ...(r.userAttachments[0] as ReportAttachmentInput),
            data: '***',
          };
      },
    ],
    [
      'same-length binary attachment (fill(0))',
      (r: Report) => {
        const bin = r.userAttachments?.[1]?.data;
        if (bin instanceof Uint8Array) bin.fill(0);
      },
    ],
    [
      'SDK attachment removed',
      (r: Report) => {
        r.attachments = undefined;
      },
    ],
    [
      'SDK attachment bytes zeroed in place, same length',
      (r: Report) => {
        const dmp = r.attachments?.[0]?.data;
        if (dmp instanceof Uint8Array) dmp.fill(0);
      },
    ],
    [
      'crash exception message',
      (r: Report) => {
        (r.crash as { exception: { reason?: string } }).exception.reason = 'scrubbed';
      },
    ],
  ])('an `after` handler that changes the %s rewrites the marker', async (_name, mutate) => {
    const { uploadPipeline } = fakeUpload();
    const { store, put } = fakeMarkers();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });
    client.setReportHandler({
      before: (request) => {
        // Every row starts from a report that carries a crash (the crash rows edit it in place).
        request.report.crash = {
          exception_type: 'error',
          ndkCrash: false,
          handled: true,
          exception: {
            name: 'Error',
            reason: 'boom',
            frames: [{ trace: 'at a' }, { trace: 'at b' }],
            cause: {
              name: 'Error',
              reason: 'inner',
              frames: [{ trace: 'at c', variables: { password: 'hunter2' } }],
            },
          },
          domain: 'orig',
        } as unknown as Report['crash'];
        request.report.attachments = [{ name: 'crash.dmp', data: new Uint8Array([7, 8, 9]) }];
        return request;
      },
      after: (request) => mutate(request.report),
    });
    await client.upload({
      summary: 's',
      description: 'd',
      labels: ['l'],
      attachments: [
        { name: 'a', data: 'xyz' },
        { name: 'b', data: new Uint8Array([1, 2, 3]) },
      ],
    });
    expect(put).toHaveBeenCalledTimes(2);
  });

  it('a scrubbing `after` leaves the marker holding the SCRUBBED crash', async () => {
    const { uploadPipeline } = fakeUpload();
    const { store, put } = fakeMarkers();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      reportMarkers: { store, generation: 1 },
    });
    client.setReportHandler({
      before: (request) => {
        request.report.crash = {
          exception_type: 'error',
          ndkCrash: false,
          handled: true,
          exception: {
            name: 'Error',
            reason: 'boom',
            frames: [{ trace: 'at f', variables: { password: 'hunter2' } }],
          },
        } as unknown as Report['crash'];
        return request;
      },
      after: (request) => {
        const crash = request.report.crash as {
          exception: { frames: { variables?: unknown }[] };
        };
        for (const f of crash.exception.frames) delete f.variables;
      },
    });
    await client.upload({ summary: 's' });
    expect(put).toHaveBeenCalledTimes(2);
    const last = put.mock.calls[1]?.[0] as ReportMarker;
    expect(JSON.stringify(last.request.report.crash)).not.toContain('hunter2');
  });

  it('a hostile report (throwing Proxy) never loses the report at the marker limit step', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const { store } = fakeMarkers();
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      onError,
      reportMarkers: { store, generation: 1 },
    });
    client.setReportHandler({
      before: (request) => {
        // Frozen: normalisation cannot assign, so the marker falls back to limiting a COPY, which a
        // throwing ownKeys then breaks.
        Object.freeze(request.report);
        const hostile = new Proxy(request.report, {
          ownKeys: () => {
            throw new Error('hostile ownKeys');
          },
        });
        return { ...request, report: hostile };
      },
    });
    const result = await client.upload({
      summary: 'x',
      attachments: [{ name: 'a', data: 'x' }],
    });
    expect(result.ok).toBe(true);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'hostile ownKeys' }));
  });

  it('a limit step that throws persists NO user attachments in the marker (fail closed)', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const { store, put } = fakeMarkers();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      onError: () => {},
      reportMarkers: { store, generation: 1 },
    });
    client.setReportHandler({
      before: (request) => {
        Object.freeze(request.report);
        // Throws on the first TWO enumerations: the settling of its lists (round 17: it copies a report that refuses the write) and the
        // limit step; encodable afterwards.
        let calls = 0;
        const flaky = new Proxy(request.report, {
          ownKeys: (target) => {
            calls += 1;
            if (calls <= 2) throw new Error('flaky ownKeys');
            return Reflect.ownKeys(target);
          },
        });
        return { ...request, report: flaky };
      },
    });
    await client.upload({ summary: 'x', attachments: [{ name: 'a', data: 'secret-bytes' }] });
    const marker = put.mock.calls[0]?.[0] as ReportMarker;
    expect(marker.request.report.userAttachments).toEqual([]);
    expect(JSON.stringify(marker)).not.toContain('secret-bytes');
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('a report that cannot even be copied persists no marker, and is still uploaded', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const onError = vi.fn();
    const { store, put } = fakeMarkers();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      onError,
      reportMarkers: { store, generation: 1 },
    });
    client.setReportHandler({
      before: (request) => {
        Object.freeze(request.report);
        const hostile = new Proxy(request.report, {
          ownKeys: () => {
            throw new Error('hostile ownKeys');
          },
        });
        return { ...request, report: hostile };
      },
    });
    await client.upload({ summary: 'x', attachments: [{ name: 'a', data: 'secret-bytes' }] });
    expect(put).not.toHaveBeenCalled();
    // normalise, limit, copy: nothing was ever handed to the encoder (it would add a 4th report)
    expect(onError).toHaveBeenCalledTimes(3);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('a report that cannot be copied (no marker persisted) still raises the unrecoverable warning when the upload fails', async () => {
    const { store, put, remove } = fakeMarkers();
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline: {
        enqueue: vi.fn<UploadPipeline['enqueue']>(async () => ({ ok: false })), // retryable, nothing retained
        flush: vi.fn(async () => true),
        drop: vi.fn(),
      },
      appToken: 'tok',
      getEnvironment,
      onError,
      reportMarkers: { store, generation: 1 },
    });
    client.setReportHandler({
      before: (request) => {
        Object.freeze(request.report);
        const hostile = new Proxy(request.report, {
          ownKeys: () => {
            throw new Error('hostile ownKeys');
          },
        });
        return { ...request, report: hostile };
      },
    });
    await client.upload({ summary: 'x', attachments: [{ name: 'a', data: 'secret-bytes' }] });
    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('unrecoverable') }),
      ),
    );
    expect(put).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('a rejected asynchronous marker rewrite is reported, not unhandled', async () => {
    const { uploadPipeline } = fakeUpload();
    const { store, put } = fakeMarkers();
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      onError,
      reportMarkers: { store, generation: 1 },
    });
    client.setReportHandler({
      after: (request) => {
        request.report.summary = 'edited';
      },
    });
    put.mockResolvedValueOnce(undefined);
    put.mockRejectedValueOnce(new Error('idb quota'));
    const result = await client.upload({ summary: 'x' });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(result.ok).toBe(true);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'idb quota' }));
  });

  it('a FROZEN report still gets its attachments limited before the marker encodes them', async () => {
    const { uploadPipeline } = fakeUpload();
    const { store, put } = fakeMarkers();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      onError: () => {},
      reportMarkers: { store, generation: 1 },
    });
    client.setReportHandler({
      before: (request) => {
        Object.freeze(request.report);
        return request;
      },
    });

    await client.upload({
      attachments: [
        { name: 'a', data: new Uint8Array([1, 2, 3]) },
        { name: 'huge', data: new Uint8Array(3 * 1024 * 1024 + 1) },
        { name: 'b', data: 'two' },
        { name: 'c', data: 'three' },
        { name: 'd', data: 'four' },
      ],
    });

    const marker = put.mock.calls[0]?.[0] as ReportMarker;
    const wire = JSON.stringify(marker);
    expect(wire.length).toBeLessThan(2000); // 4 MB of base64 never reached the marker
    const back = decodeRequestFromMarker(JSON.parse(wire).request, vi.fn());
    expect(back.report.userAttachments?.map((a) => a.name)).toEqual(['a', 'b', 'c']);
  });

  it('lets ReportHandler.before add attachments with addReportAttachment', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    client.setReportHandler({
      before: (request) => {
        addReportAttachment(request.report, {
          name: 'state.json',
          data: '{"a":1}',
          mimeType: 'application/json',
        });
        return request;
      },
    });

    await client.upload();

    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    const files = unzipSync(bundle.body as Uint8Array) as Record<string, Uint8Array>;
    const manifest = JSON.parse(strFromU8(files['manifest.json'] as Uint8Array));
    const entry = manifest.files.find((f: { type: string }) => f.type === 'attachment');
    expect(entry.attrs.mimeType).toBe('application/json');
    expect(strFromU8(files[entry.filename] as Uint8Array)).toBe('{"a":1}');
  });

  it('defaults to a high-severity bug with nothing else set', async () => {
    const { client, sent } = upload();

    await client.upload();

    expect(sent().type).toBe('bug');
    expect(sent().severity).toBe(3); // high
    expect(sent().summary).toBe('Bug Report'); // the assembler's default title, not an empty one
  });

  it('marks a report from the dialog with the code_dialog trigger', async () => {
    const { client, sent } = upload();

    await asInternalClient(client).upload({ trigger: 'code_dialog', summary: 's' });

    expect(sent().source.type).toBe('code_dialog');
  });

  it('asInternalClient reaches the wire-level trigger through the public type', async () => {
    const { client, sent } = upload();
    const publicClient: BugseeClient = client;

    await asInternalClient(publicClient).upload({ trigger: 'code_dialog', summary: 's' });

    expect(sent().source.type).toBe('code_dialog');
  });

  it('is not instance-deduped or rate-limited: every explicit request is a report', async () => {
    const { client, enqueue } = upload();

    for (let i = 0; i < 25; i += 1) {
      await client.upload({ summary: `report ${i}` });
    }

    expect(enqueue).toHaveBeenCalledTimes(25);
  });

  it('runs the report handler: before can mutate the report or veto it', async () => {
    const { client, enqueue, sent } = upload();
    client.setReportHandler({
      before: (r) => {
        r.report.summary = 'masked';
        return r;
      },
    });
    await client.upload({ summary: 'private' });
    expect(sent().summary).toBe('masked');

    client.setReportHandler({ before: () => null });
    expect(await client.upload({ summary: 'vetoed' })).toEqual({ ok: false });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('is a silent no-op after stop()', async () => {
    const { client, enqueue } = upload();
    client.launch();
    await client.stop();

    expect(await client.upload({ summary: 'late' })).toEqual({ ok: false });
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('createClient — prepareUpload (capture frozen at preparation)', () => {
  const setup = () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      captureStore: store,
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
    });
    const log = (msg: string, at: number) =>
      client.captureAggregator.addEntry(new CaptureDataEntryBase('log', at, { msg }));
    const sentLogs = (): string[] => {
      const files = unzipSync((enqueue.mock.calls[0]?.[0] as Bundle).body as Uint8Array);
      const raw = files['logs.json'];
      return raw === undefined
        ? []
        : (JSON.parse(strFromU8(raw)) as Array<{ msg: string }>).map((e) => e.msg);
    };
    return { client, enqueue, log, sentLogs };
  };

  it('sends the capture as it was when prepared, not as it is when sent', async () => {
    const { client, log, sentLogs } = setup();
    log('before the dialog', 1);

    const prepared = client.prepareUpload();
    log('typed into the dialog', 2);
    await prepared?.send({ summary: 'bug', trigger: 'code_dialog' });

    expect(sentLogs()).toEqual(['before the dialog']);
  });

  it('builds the same report fields as upload()', async () => {
    const { client, enqueue } = setup();
    const prepared = asInternalClient(client).prepareUpload();

    await prepared?.send({
      summary: 's',
      description: 'd',
      severity: 'critical',
      labels: ['x'],
      email: 'a@b.co',
      trigger: 'code_dialog',
    });

    const request = JSON.parse(
      strFromU8(
        unzipSync((enqueue.mock.calls[0]?.[0] as Bundle).body as Uint8Array)[
          'request.json'
        ] as Uint8Array,
      ),
    ) as Record<string, unknown>;
    expect(request).toMatchObject({
      summary: 's',
      description: 'd',
      severity: 4,
      labels: ['x'],
      email: 'a@b.co',
    });
    expect((request.source as { type: string }).type).toBe('code_dialog');
  });

  // A `before` returning ONE fixed object makes the second submission a copy: the frozen capture must ride on the copy that is sent,
  // not on the object that was already sent once (whose capture the second report would otherwise never see: it drained live).
  it('two prepared uploads through a `before` returning one fixed object each send their own frozen window', async () => {
    const { client, enqueue, log } = setup();
    const fixed = createReportingRequest({ source: { type: 'code_dialog' }, summary: 'fixed' });
    client.setReportHandler({ before: () => fixed });
    const logsOf = (call: number): string[] => {
      const raw = unzipSync((enqueue.mock.calls[call]?.[0] as Bundle).body as Uint8Array)[
        'logs.json'
      ];
      return raw === undefined
        ? []
        : (JSON.parse(strFromU8(raw)) as Array<{ msg: string }>).map((e) => e.msg);
    };

    log('A-window', 1);
    const a = client.prepareUpload();
    await a?.send({ summary: 'a' });
    log('B-window', 2);
    const b = client.prepareUpload();
    log('live', 3);
    await b?.send({ summary: 'b' });

    expect(enqueue).toHaveBeenCalledTimes(2);
    expect([logsOf(0), logsOf(1)]).toEqual([['A-window'], ['A-window', 'B-window']]);
  });

  // Review on #346: the second submission of a fixed object is a copy that shares NO nested value with the first: an `after` that edits
  // the attributes (or a list, the crash) of one never reaches the other, whenever the first is assembled.
  it('two uploads through a `before` returning one fixed object: an `after` editing a nested value edits only its own submission', async () => {
    const { client, enqueue } = setup();
    const fixed = createReportingRequest({ source: { type: 'code_dialog' } });
    fixed.report.attributes = { k: 0 };
    let n = 0;
    client.setReportHandler({
      before: () => fixed,
      after: (r) => {
        (r.report.attributes as Record<string, unknown>).k = ++n;
      },
    });
    await client.prepareUpload()?.send();
    await client.prepareUpload()?.send();
    expect(enqueue).toHaveBeenCalledTimes(2);
    // The first submission IS the fixed object: the second one's edit never reached it.
    expect(fixed.report.attributes).toEqual({ k: 1 });
  });

  it('runs the report handler at send time, and a veto still vetoes', async () => {
    const { client, enqueue } = setup();
    client.setReportHandler({ before: () => null });
    const prepared = client.prepareUpload();

    expect(await prepared?.send({ summary: 'x' })).toEqual({ ok: false });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('sends at most once, and not after a discard', async () => {
    const { client, enqueue } = setup();
    const first = client.prepareUpload();
    await first?.send();
    expect(await first?.send()).toEqual({ ok: false });
    expect(enqueue).toHaveBeenCalledTimes(1);

    const second = client.prepareUpload();
    second?.discard();
    expect(await second?.send()).toEqual({ ok: false });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('is unavailable after stop()', async () => {
    const { client } = setup();
    client.launch();
    await client.stop();

    expect(client.prepareUpload()).toBeNull();
  });

  it('still prepares and reports ok:false on a client with no upload pipeline', async () => {
    const client = createClient();

    expect(await client.prepareUpload()?.send({ summary: 'nowhere to go' })).toEqual({ ok: false });
  });

  it('prepares even when the context provider throws (a broken binding never breaks reporting)', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      contextProvider: {
        getCurrent: () => {
          throw new Error('binding broke');
        },
      },
    });

    expect(await client.prepareUpload()?.send({ summary: 'ok' })).toEqual({ ok: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('falls back to a live drain when the frozen capture could not be read', async () => {
    const { client, enqueue } = setup();
    const store = client.getService(CaptureStoreToken);
    vi.spyOn(store, 'snapshot').mockImplementationOnce(() => {
      throw new Error('snapshot failed');
    });
    const prepared = client.prepareUpload();

    const result = await prepared?.send({ summary: 'still sent' });

    expect(result).toEqual({ ok: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});

describe('createClient — blackout', () => {
  it('starts not blacked out', () => {
    expect(createClient().isBlackout()).toBe(false);
  });

  it('startBlackout()/endBlackout() toggle isBlackout()', () => {
    const client = createClient();
    client.launch();
    client.startBlackout();
    expect(client.isBlackout()).toBe(true);
    client.endBlackout();
    expect(client.isBlackout()).toBe(false);
  });

  it('is idempotent and not counted (one end clears any number of starts)', () => {
    const client = createClient();
    client.launch();
    client.startBlackout();
    client.startBlackout();
    client.endBlackout();
    expect(client.isBlackout()).toBe(false);
  });

  it('publishes the state through the container so providers can subscribe (internal onBlackoutChange)', () => {
    const client = createClient();
    client.launch();
    const seen: boolean[] = [];
    client.getService(BlackoutToken).onChange((active) => seen.push(active));
    client.startBlackout();
    client.startBlackout();
    client.endBlackout();
    expect(seen).toEqual([true, false]);
  });

  it('routes a throwing subscriber to onError without breaking the toggle', () => {
    const onError = vi.fn();
    const client = createClient({ onError });
    client.launch();
    const boom = new Error('boom');
    client.getService(BlackoutToken).onChange(() => {
      throw boom;
    });
    client.startBlackout();
    expect(client.isBlackout()).toBe(true);
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('does not suppress non-visual capture (logs/events/traces continue)', async () => {
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const client = createClient({ captureStore: store });
    client.launch();
    client.startBlackout();
    client.log('still logged');
    client.event('still-evented');
    client.trace('still-traced', 1);
    const drained = await createCaptureExporter(store).drain();
    expect(drained.get('log')).toHaveLength(1);
    expect(drained.get('events.user')).toHaveLength(1);
    expect(drained.get('traces.user')).toHaveLength(1);
  });
});

describe('createClient — mobile-parity options', () => {
  const memStore = () => createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
  const drain = async (store: CaptureStore, type: FileType) =>
    (await createCaptureExporter(store).drain()).get(type);
  const noScheduler = { setInterval: () => 'h', clearInterval: () => {} };

  describe('captureBreadcrumbs', () => {
    it('drops addBreadcrumb when the option is switched off', async () => {
      const store = memStore();
      const client = createClient({
        captureStore: store,
        clock: fixedClock(1000),
        isEnabled: (key) => key !== 'com.bugsee.option.capture.breadcrumbs',
      });
      client.addBreadcrumb({ message: 'clicked' });
      expect(await drain(store, 'breadcrumbs')).toBeUndefined();
    });

    it('keeps capturing when the option is on (the JS default)', async () => {
      const store = memStore();
      const client = createClient({ captureStore: store, clock: fixedClock(1000) });
      client.addBreadcrumb({ message: 'clicked' });
      expect(await drain(store, 'breadcrumbs')).toHaveLength(1);
    });
  });

  describe('captureLogsLevel', () => {
    const levelled = (level: unknown, onError?: (e: unknown) => void) => {
      const store = memStore();
      const client = createClient({
        captureStore: store,
        clock: fixedClock(1000),
        launchOptions: createOptionsContainer({ 'com.bugsee.option.capture.logs.level': level }),
        ...(onError !== undefined ? { onError } : {}),
      });
      return { store, client };
    };

    it('drops client.log records below the level and keeps the rest', async () => {
      const { store, client } = levelled('warning');
      client.log('chatty', 'info');
      client.log('verbose-ish', 'debug');
      client.log('bad', 'error');
      client.log('careful', 'warning');
      const messages = (await drain(store, 'log'))?.map(
        (e) => (e.data as { message: string }).message,
      );
      expect(messages).toEqual(['bad', 'careful']);
    });

    it('also applies to a numeric wire level', async () => {
      const { store, client } = levelled('error');
      client.log('x', 3 as unknown as 'info');
      expect(await drain(store, 'log')).toBeUndefined();
    });

    it('captures everything by default (verbose)', async () => {
      const store = memStore();
      const client = createClient({ captureStore: store, clock: fixedClock(1000) });
      client.log('v', 'verbose');
      expect(await drain(store, 'log')).toHaveLength(1);
    });

    it('warns through onError and falls back to verbose on an unknown level', async () => {
      const onError = vi.fn();
      const { store, client } = levelled('chatty', onError);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(String((onError.mock.calls[0]?.[0] as Error).message)).toBe(
        'captureLogsLevel must be one of error | warning | info | debug | verbose (got chatty); using verbose',
      );
      client.log('v', 'verbose');
      expect(await drain(store, 'log')).toHaveLength(1);
    });
  });

  describe('reportDefaultCrashPriority / reportDefaultErrorPriority', () => {
    const configured = (values: Record<string, unknown>, onError?: (e: unknown) => void) => {
      const report = vi.fn<TriggerPipeline['report']>(async () => ({ ok: true }));
      const provider = detectionProvider('d');
      const client = createClient({
        triggerPipeline: { report } as TriggerPipeline,
        launchOptions: createOptionsContainer(values),
        scheduler: noScheduler,
        ...(onError !== undefined ? { onError } : {}),
      });
      client.addDetectionProvider(provider);
      client.launch();
      const sink = (provider.start as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as (
        r: ReportingRequest,
      ) => void;
      return { client, report, sink };
    };
    const CRASH = 'com.bugsee.option.reporting.defaults.crash-priority';
    const ERROR = 'com.bugsee.option.reporting.defaults.error-priority';
    const severities = (report: { mock: { calls: unknown[][] } }) =>
      report.mock.calls.map((c) => (c[0] as ReportingRequest).report.severity);

    it('applies the configured crash priority to a detected crash with no explicit severity', () => {
      const { report, sink } = configured({ [CRASH]: 'critical' });
      sink(createReportingRequest({ source: { type: 'crash', mechanism: 'uncaught' } }));
      expect(severities(report)).toEqual(['critical']);
    });

    it('applies the configured error priority to a detected error and to logException', async () => {
      const { client, report, sink } = configured({ [ERROR]: 'low' });
      sink(createReportingRequest({ source: { type: 'error' } }));
      await client.logException(new Error('x'));
      expect(severities(report)).toEqual(['low', 'low']);
    });

    it('lets an explicit per-call severity win over the configured default', async () => {
      const { client, report, sink } = configured({ [ERROR]: 'low', [CRASH]: 'low' });
      sink(createReportingRequest({ source: { type: 'crash' }, severity: 'blocker' }));
      await client.logException(new Error('x'), { severity: 'critical' });
      expect(severities(report)).toEqual(['blocker', 'critical']);
    });

    it('keeps the mobile defaults (crash blocker, error high) when unconfigured', async () => {
      const { client, report, sink } = configured({});
      sink(createReportingRequest({ source: { type: 'crash' } }));
      await client.logException(new Error('x'));
      expect(severities(report)).toEqual(['blocker', 'high']);
    });

    it('does not touch a bug-type report (that default is reportDefaultBugPriority)', async () => {
      const { client, report } = configured({ [CRASH]: 'low', [ERROR]: 'low' });
      await client.upload({});
      expect(severities(report)).toEqual(['high']);
    });

    // Android applies ReportingDefaultBugPriority to EVERY bug report, not only the browser dialog's.
    const BUG = 'com.bugsee.option.reporting.defaults.bug-priority';

    it('applies reportDefaultBugPriority to client.upload() and to a detected bug-type report', async () => {
      const { client, report, sink } = configured({ [BUG]: 'critical' });
      await client.upload({});
      sink(createReportingRequest({ source: { type: 'shake' } }));
      expect(severities(report)).toEqual(['critical', 'critical']);
    });

    it('does not apply the bug priority to crash / error reports', async () => {
      const { client, report, sink } = configured({ [BUG]: 'low' });
      sink(createReportingRequest({ source: { type: 'crash' } }));
      await client.logException(new Error('x'));
      expect(severities(report)).toEqual(['blocker', 'high']);
    });

    it('an explicit upload severity beats the bug priority; the handler still rewrites it', async () => {
      const { client, report } = configured({ [BUG]: 'low' });
      await client.upload({ severity: 'blocker' });
      client.setReportHandler({
        before: (request) => {
          request.report.severity = 'medium';
          return request;
        },
      });
      await client.upload({});
      expect(severities(report)).toEqual(['blocker', 'medium']);
    });

    it('an invalid bug priority reports once (naming verylow) and uses high', async () => {
      const onError = vi.fn();
      const { client, report } = configured({ [BUG]: 'urgent' }, onError);
      expect(onError.mock.calls.map((c) => String((c[0] as Error).message))).toEqual([
        'reportDefaultBugPriority must be one of verylow | low | medium | high | critical | blocker (got urgent); using high',
      ]);
      await client.upload({});
      expect(severities(report)).toEqual(['high']);
    });

    it('lets the report handler still rewrite the severity afterwards', () => {
      const { client, report, sink } = configured({ [CRASH]: 'low' });
      client.setReportHandler({
        before: (request) => {
          request.report.severity = 'medium';
          return request;
        },
      });
      sink(createReportingRequest({ source: { type: 'crash' } }));
      expect(severities(report)).toEqual(['medium']);
    });

    it('warns through onError and falls back to the mobile default for an invalid value', () => {
      const onError = vi.fn();
      const { report, sink } = configured({ [CRASH]: 'urgent', [ERROR]: 7 }, onError);
      const messages = onError.mock.calls.map((c) => String((c[0] as Error).message));
      expect(messages).toEqual([
        'reportDefaultCrashPriority must be one of verylow | low | medium | high | critical | blocker (got urgent); using blocker',
        'reportDefaultErrorPriority must be one of verylow | low | medium | high | critical | blocker (got 7); using high',
      ]);
      sink(createReportingRequest({ source: { type: 'crash' } }));
      expect(severities(report)).toEqual(['blocker']);
    });
  });
});

describe('createClient — wire-level options are not reachable from the public surface', () => {
  const setup = () => {
    // `upload` goes through the upload pipeline, `logException` through the trigger pipeline.
    const { uploadPipeline, enqueue } = fakeUpload();
    const report = vi.fn<TriggerPipeline['report']>(async () => ({ ok: true }));
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
    });
    const logClient = createClient({ triggerPipeline: { report } as TriggerPipeline });
    const sentSource = () => (enqueue.mock.calls[0]?.[0] as Bundle).request.source;
    const reportedSource = () => (report.mock.calls[0]?.[0] as ReportingRequest).source;
    return { client, logClient, sentSource, reportedSource };
  };
  // What plain JavaScript can do: the type system hides these options, the runtime must too.
  const forge = (value: unknown) => value as never;

  it('upload() ignores a forged `trigger` (plain JS cannot file a code_dialog report)', async () => {
    const { client, sentSource } = setup();
    await client.upload(forge({ trigger: 'code_dialog', summary: 's' }));
    expect(sentSource().type).toBe('code_upload');
  });

  it('upload() still honours every public field next to a forged trigger', async () => {
    const { client, enqueue } = (() => {
      const { uploadPipeline, enqueue: e } = fakeUpload();
      return {
        client: createClient({ uploadPipeline, appToken: 'tok', getEnvironment }),
        enqueue: e,
      };
    })();
    await client.upload(forge({ trigger: 'code_dialog', summary: 'kept', labels: ['a'] }));
    const request = (enqueue.mock.calls[0]?.[0] as Bundle).request;
    expect(request.summary).toBe('kept');
    expect(request.labels).toEqual(['a']);
  });

  it('logException() ignores a forged `mechanism`', async () => {
    const { logClient, reportedSource } = setup();
    await logClient.logException(new Error('x'), forge({ mechanism: 'uncaught' }));
    expect(reportedSource()).toEqual({ type: 'error', mechanism: 'programmatic' });
  });

  it('prepareUpload().send() ignores a forged `trigger`', async () => {
    const { client, sentSource } = setup();
    await client.prepareUpload()?.send(forge({ trigger: 'code_dialog' }));
    expect(sentSource().type).toBe('code_upload');
  });

  it('upload() / logException() tolerate a null or non-object options argument', async () => {
    const { client, logClient } = setup();
    await expect(client.upload(forge(null))).resolves.toBeDefined();
    await expect(logClient.logException(new Error('y'), forge('nope'))).resolves.toBeDefined();
  });

  it('asInternalClient keeps the wire-level options: trigger, mechanism and the dialog path', async () => {
    const { client, logClient, sentSource, reportedSource } = setup();
    await asInternalClient(client).upload({ trigger: 'code_dialog', summary: 's' });
    expect(sentSource().type).toBe('code_dialog');
    await asInternalClient(logClient).logException(new Error('z'), { mechanism: 'http-error' });
    expect(reportedSource()).toEqual({ type: 'error', mechanism: 'http-error' });
  });

  it('asInternalClient keeps prepareUpload().send({ trigger }) (the report dialog)', async () => {
    const { client, sentSource } = setup();
    await asInternalClient(client).prepareUpload()?.send({ trigger: 'code_dialog' });
    expect(sentSource().type).toBe('code_dialog');
  });

  it('prepareUpload() is null on a stopped client through both views', async () => {
    const { client } = setup();
    client.launch();
    await client.stop();
    expect(client.prepareUpload()).toBeNull();
    expect(asInternalClient(client).prepareUpload()).toBeNull();
  });

  it('the internal view survives a platform wrapper that spreads the public client', async () => {
    const { client, sentSource } = setup();
    const wrapped: BugseeClient = { ...client, stop: client.stop };
    await asInternalClient(wrapped).upload({ trigger: 'code_dialog', summary: 's' });
    expect(sentSource().type).toBe('code_dialog');
    // ...while the wrapper's own public methods stay stripped.
    await wrapped.upload(forge({ trigger: 'code_dialog' }));
  });

  it('a client that was not created by createClient is returned as is (no brand to unwrap)', () => {
    const plain = { upload: vi.fn() } as unknown as BugseeClient;
    expect(asInternalClient(plain)).toBe(plain);
  });

  it('the public methods do not mutate the caller options object', async () => {
    const { client } = setup();
    const options = { trigger: 'code_dialog', summary: 's' };
    await client.upload(forge(options));
    expect(options).toEqual({ trigger: 'code_dialog', summary: 's' });
  });
});

describe('createClient — URL-based report filtering (extension frames + ignoreScriptUrls)', () => {
  const EXT = 'chrome-extension://abc/executors/200.js';
  const APP = 'https://app.example/main.js';
  const detected = (
    sources: string[],
    mechanism: 'uncaught' | 'unhandledrejection' | 'programmatic' = 'unhandledrejection',
  ): ReportingRequest =>
    createReportingRequest({
      source: { type: 'crash', mechanism },
      summary: 'boom',
      crash: {
        exception_type: 'error',
        ndkCrash: false,
        handled: false,
        exception: {
          name: 'Error',
          reason: 'boom',
          frames: sources.map((source) => ({
            trace: `at f (${source})`,
            user: true,
            data: { source, line: 1 },
          })),
        },
      },
    });
  const make = (options: Record<string, unknown> = {}) => {
    const onError = vi.fn();
    const resolved = resolveLaunchOptions(options, COMMON_OPTION_DEFINITIONS, onError);
    const upload = fakeUpload();
    const markers = fakeMarkers();
    const client = createClient({
      uploadPipeline: upload.uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      launchOptions: resolved.options,
      reportMarkers: { store: markers.store, generation: 1 },
      onError,
    });
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    return { client, fire, onError, ...upload, ...markers };
  };

  const told = (): Promise<void> => flushMicrotasks();

  it('drops a detected error whose every frame is an extension: no marker, no upload, told ONCE (then at the 10th, 100th)', async () => {
    const { fire, enqueue, put, onError } = make();
    fire(detected([EXT, 'moz-extension://u/a.js']));
    await told(); // the notice is told a microtask after the drop (the detector has let go of the object)
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ message: expect.stringContaining('Dropped 1 detected') }),
    );
    for (let i = 0; i < 8; i++) fire(detected([EXT]));
    await told();
    expect(onError).toHaveBeenCalledTimes(1); // 2..9: counted, not repeated
    fire(detected([EXT]));
    await told();
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ message: expect.stringContaining('Dropped 10 detected') }),
    );
    for (let i = 0; i < 10; i++) fire(detected([EXT])); // 11..20: 20 is not a power of ten
    await told();
    expect(onError).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 80; i++) fire(detected([EXT])); // 21..100
    await told();
    expect(onError).toHaveBeenCalledTimes(3);
    expect(onError.mock.calls[2]?.[0]).toEqual(
      expect.objectContaining({ message: expect.stringContaining('Dropped 100 detected') }),
    );
    fire(detected([APP]));
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('still reports an app error that merely passes through an extension frame', async () => {
    const { fire, enqueue, onError } = make();
    fire(detected([EXT, APP]));
    fire(detected([APP, EXT], 'uncaught'));
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(2));
    expect(onError).not.toHaveBeenCalled();
  });

  it('never drops an explicit logException, even one thrown by an extension', async () => {
    const { client, enqueue } = make();
    const err = new Error('x');
    err.stack = `Error: x\n    at a (${EXT}:1:2)`;
    await client.logException(err);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('ignoreExtensionErrors: false reports them again', async () => {
    const { fire, enqueue } = make({ ignoreExtensionErrors: false });
    fire(detected([EXT]));
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
  });

  it('with no resolved options at all the built-in rule is ON (the client fallback is the default too)', async () => {
    const upload = fakeUpload();
    const client = createClient({
      uploadPipeline: upload.uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      launchOptions: createOptionsContainer(),
    });
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    fire(detected([EXT]));
    fire(detected([APP]));
    await vi.waitFor(() => expect(upload.enqueue).toHaveBeenCalledTimes(1));
  });

  it('a page that IS an extension keeps its own errors', async () => {
    vi.stubGlobal('location', { href: 'chrome-extension://me/popup.html' });
    try {
      const { fire, enqueue } = make();
      fire(detected([EXT]));
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a web page (location.href given) still drops them', async () => {
    vi.stubGlobal('location', { href: 'https://app.example/' });
    try {
      const { fire, enqueue, onError } = make();
      fire(detected([EXT]));
      expect(enqueue).not.toHaveBeenCalled();
      await told();
      expect(onError).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ignoreScriptUrls drops when ALL frames match, keeps when any frame (the top one included) does not', async () => {
    const { fire, enqueue, put } = make({
      ignoreScriptUrls: ['cdn.chat.example', /^https:\/\/w\./],
    });
    fire(detected(['https://cdn.chat.example/a.js', 'https://w.x/b.js']));
    expect(enqueue).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    fire(detected(['https://cdn.chat.example/a.js', APP]));
    fire(detected([APP, 'https://cdn.chat.example/a.js']));
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(2));
  });

  it('ignoreScriptUrls never drops an explicit logException; an invalid value ignores nothing and is told', async () => {
    const { client, enqueue, fire, onError } = make({ ignoreScriptUrls: 'chat' });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('ignoreScriptUrls') }),
    );
    fire(detected(['https://chat/a.js']));
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    const valid = make({ ignoreScriptUrls: ['chat'] });
    const err = new Error('x');
    err.stack = 'Error: x\n    at a (https://chat/a.js:1:2)';
    await valid.client.logException(err);
    expect(valid.enqueue).toHaveBeenCalledTimes(1);
    expect(client).toBeDefined();
  });

  it('a report whose frames cannot be read fails open, quietly (the URL filters reach it: no ignoreErrors in front)', async () => {
    const { fire, enqueue } = make({ ignoreScriptUrls: ['chat'] });
    const hostile = detected([EXT]);
    const { exception } = (hostile.report.crash ?? {}) as unknown as { exception: object };
    Object.defineProperty(exception, 'frames', {
      get() {
        throw new Error('revoked');
      },
    });
    fire(hostile);
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
  });

  it("a request a forwarding client already judged (markUrlFiltered): the built-in extension rule is not applied again, this client's own ignoreScriptUrls is", async () => {
    const { fire, enqueue } = make({ ignoreScriptUrls: ['cdn.widget'] });
    fire(markUrlFiltered(detected([EXT])));
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    fire(markUrlFiltered(detected(['https://cdn.widget/a.js'])));
    fire(detected([APP]));
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(2));
    expect(enqueue).toHaveBeenCalledTimes(2); // the widget one never arrives
  });
});

describe('createClient — report filtering (ignoreErrors + ReportHandler.ignore)', () => {
  const ignoring = (rules: unknown, onError: (error: unknown) => void = vi.fn()) => {
    const resolved = resolveLaunchOptions(
      { ignoreErrors: rules },
      COMMON_OPTION_DEFINITIONS,
      onError,
    );
    const upload = fakeUpload();
    const markers = fakeMarkers();
    const client = createClient({
      uploadPipeline: upload.uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      launchOptions: resolved.options,
      reportMarkers: { store: markers.store, generation: 1 },
      onError,
    });
    return { client, onError, ...upload, ...markers };
  };

  it('drops a handled error matching a string rule: no upload, no marker, no after()', async () => {
    const { client, enqueue, put } = ignoring(['Script error']);
    const after = vi.fn();
    client.setReportHandler({ after });
    expect(await client.logException(new Error('Script error.'))).toEqual({ ok: false });
    expect(enqueue).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
  });

  it('sends a handled error that matches no rule', async () => {
    const { client, enqueue } = ignoring(['Script error']);
    await client.logException(new Error('real problem'));
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('an anchored RegExp rule is an exact match', async () => {
    const { client, enqueue } = ignoring([/^Script error\.$/]);
    await client.logException(new Error('My Script error. here'));
    expect(enqueue).toHaveBeenCalledTimes(1);
    await client.logException(new Error('Script error.'));
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('drops a DETECTED crash (the window.onerror path) before the marker and upload', async () => {
    const { client, enqueue, put } = ignoring(['Script error']);
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    fire(createReportingRequest({ source: { type: 'crash' }, summary: 'Script error.' }));
    fire(createReportingRequest({ source: { type: 'crash' }, summary: 'kept' }));
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect((enqueue.mock.calls[0]?.[0] as Bundle).request.summary).toBe('kept');
    expect(put).toHaveBeenCalledTimes(1);
  });

  // A forwarded request (Electron's main sends a renderer's JSON as it is) can say "absent" with null. The matcher threw on it, the
  // filter failed open, and a report the application asked to drop was sent.
  it('drops a detected crash carrying JSON nulls (crash: null, summary: null) that a rule matches, without an error', async () => {
    const { client, enqueue, put, onError } = ignoring(['Script error']);
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    const bySummary = createReportingRequest({
      source: { type: 'crash' },
      summary: 'Script error.',
    });
    Object.assign(bySummary.report, { crash: null });
    const byReason = createReportingRequest({ source: { type: 'crash' } });
    Object.assign(byReason.report, {
      summary: null,
      crash: {
        exception_type: 'error',
        ndkCrash: false,
        handled: false,
        exception: { name: 'Error', reason: 'Script error.', frames: [] },
      },
    });
    fire(bySummary);
    fire(byReason);
    fire(createReportingRequest({ source: { type: 'crash' }, summary: 'kept' }));
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect((enqueue.mock.calls[0]?.[0] as Bundle).request.summary).toBe('kept');
    expect(put).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('never drops an explicit upload (a bug report) even when its summary matches', async () => {
    const { client, enqueue } = ignoring(['boom']);
    await client.upload({ summary: 'boom' });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('an invalid option ignores nothing and is reported', async () => {
    const { client, enqueue, onError } = ignoring('Script error.');
    await client.logException(new Error('Script error.'));
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('ignoreErrors') }),
    );
  });

  it('with no option at all nothing is ignored', async () => {
    const upload = fakeUpload();
    const client = createClient({
      uploadPipeline: upload.uploadPipeline,
      appToken: 'tok',
      getEnvironment,
    });
    await client.logException(new Error('Script error.'));
    expect(upload.enqueue).toHaveBeenCalledTimes(1);
    expect(IGNORE_ERRORS_OPTION_KEY).toBe('com.bugsee.option.js.ignore-errors');
  });

  it('ReportHandler.ignore returning true drops; false/other keeps', async () => {
    const { client, enqueue, put } = ignoring([]);
    client.setReportHandler({ ignore: (r) => r.report.summary === 'noisy' });
    expect(await client.logException(new Error('noisy'))).toEqual({ ok: false });
    expect(enqueue).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    await client.logException(new Error('signal'));
    expect(enqueue).toHaveBeenCalledTimes(1);
    client.setReportHandler({ ignore: (() => 'yes') as never }); // only `true` drops
    await client.logException(new Error('again'));
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it('FAILS OPEN: a throwing ignore is reported and the report is sent', async () => {
    const onError = vi.fn();
    const { client, enqueue } = ignoring([], onError);
    const boom = new Error('filter bug');
    client.setReportHandler({
      ignore: () => {
        throw boom;
      },
    });
    await client.logException(new Error('x'));
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('runs the filters before `before`: an ignored report never reaches the scrubber', async () => {
    const { client } = ignoring(['noisy']);
    const before = vi.fn((r: ReportingRequest) => r);
    client.setReportHandler({ before, ignore: () => false });
    await client.logException(new Error('noisy'));
    expect(before).not.toHaveBeenCalled();
    await client.logException(new Error('ok'));
    expect(before).toHaveBeenCalledTimes(1);
  });

  it('`before` FAILS OPEN: a throwing scrubber is told (the throw, then what was sent) and the report is SENT with its in-place edits', async () => {
    const onError = vi.fn();
    const { client, enqueue } = ignoring([], onError);
    client.setReportHandler({
      before: (r) => {
        r.report.summary = 'half scrubbed';
        throw new Error('scrubber bug');
      },
    });
    expect(await client.logException(new Error('x'))).toMatchObject({ ok: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect((enqueue.mock.calls[0]?.[0] as Bundle).request.summary).toBe('half scrubbed');
    expect(onError.mock.calls.map(([e]) => String(e))).toEqual([
      'Error: scrubber bug',
      'Error: ReportHandler.before threw: the report was sent as the request stood when it threw',
    ]);
  });

  // Round 13 (privacy): a repair put back, from the request as it was, fields a scrubber had replaced or removed. What is sent is built
  // from what the scrubber produced; a field that fails its check is left out or emptied. Real assembly: the whole bundle is searched.
  describe('a scrubbing `before` that returns something broken never sends what it scrubbed (REAL assembly)', () => {
    const R = '[R]';
    type Crash = { exception: Record<string, unknown> };
    const redact = (crash: unknown): unknown =>
      crash && {
        ...(crash as Crash),
        exception: { ...(crash as Crash).exception, reason: R, frames: [] },
      };
    const w = (r: ReportingRequest): Record<string, unknown> =>
      r.report as unknown as Record<string, unknown>;
    const cases: Array<[string, (r: ReportingRequest) => unknown]> = [
      [
        'a copy whose attributes are a list',
        (r) => ({
          ...r,
          report: { ...r.report, summary: R, crash: redact(r.report.crash), attributes: ['x'] },
        }),
      ],
      [
        'a copy whose labels are null',
        (r) => ({
          ...r,
          report: { ...r.report, summary: R, crash: redact(r.report.crash), labels: null },
        }),
      ],
      [
        'a copy without signatures',
        (r) => ({
          id: r.id,
          source: r.source,
          report: {
            id: r.report.id,
            type: r.report.type,
            severity: r.report.severity,
            labels: r.report.labels,
            attributes: {},
            summary: R,
          },
        }),
      ],
      [
        'a copy without its type',
        (r) => {
          const { type: _t, ...rest } = r.report;
          return { ...r, report: { ...rest, summary: R, crash: redact(rest.crash) } };
        },
      ],
      [
        'a copy whose labels are a Set',
        (r) => ({
          ...r,
          report: {
            ...r.report,
            summary: R,
            crash: redact(r.report.crash),
            labels: new Set(['a']),
          },
        }),
      ],
      [
        'in place, the crash set to a string',
        (r) => {
          w(r).summary = R;
          w(r).crash = '[REDACTED]';
          return r;
        },
      ],
      [
        'in place, the crash set to false',
        (r) => {
          w(r).summary = R;
          w(r).crash = false;
          return r;
        },
      ],
      [
        'in place, the summary set to 0',
        (r) => {
          w(r).summary = 0;
          w(r).crash = redact(r.report.crash);
          return r;
        },
      ],
      [
        'in place, the report replaced by a scrubbed one with broken labels',
        (r) => {
          (r as unknown as Record<string, unknown>).report = {
            ...r.report,
            summary: R,
            crash: redact(r.report.crash),
            labels: 1,
          };
          return r;
        },
      ],
      [
        'a frozen copy, scrubbed, with broken signatures',
        (r) =>
          Object.freeze({
            ...r,
            report: Object.freeze({
              ...r.report,
              summary: R,
              crash: redact(r.report.crash),
              signatures: 'x',
            }),
          }),
      ],
    ];
    it.each(
      cases,
    )('%s: sent, told once, and the secret is nowhere in the bundle', async (_name, before) => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const onError = vi.fn();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, onError });
      // `logException` writes the stack (with the message) into the description: every case scrubs it first, in place, so the copies
      // carry the scrubbed one. The oracle is what the scrubber REPLACED.
      client.setReportHandler({
        before: ((r: ReportingRequest) => {
          r.report.description = R;
          return before(r);
        }) as never,
      });
      await expect(client.logException(new Error('card 4111-SECRET-PII'))).resolves.toEqual({
        ok: true,
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
      const files = unzipSync((enqueue.mock.calls[0]?.[0] as Bundle).body as Uint8Array);
      for (const [name, bytes] of Object.entries(files)) {
        expect(strFromU8(bytes), name).not.toContain('SECRET');
      }
      // The wire types (the contract itself is checked by instrumentation-tests' before-leak fuzz, which can load the schema).
      const json = JSON.parse(strFromU8(files['request.json'] as Uint8Array));
      expect(typeof json.summary).toBe('string');
      expect(['crash', 'error', 'bug']).toContain(json.type);
      for (const key of ['labels', 'signatures']) {
        if (key in json) expect(Array.isArray(json[key])).toBe(true);
      }
      expect(
        onError.mock.calls.filter(([e]) => /ReportHandler\.before/.test(String(e))),
      ).toHaveLength(1);
    });
  });

  it('`before` that throws AFTER breaking a field in place: SENT, the field emptied (never restored), the throw told with what was sent', async () => {
    const onError = vi.fn();
    const { client, enqueue } = ignoring([], onError);
    client.setReportHandler({
      before: (r) => {
        r.report.summary = 'half scrubbed';
        (r.report as unknown as Record<string, unknown>).signatures = 5;
        throw new Error('scrubber bug');
      },
    });
    expect(await client.logException(new Error('x'))).toMatchObject({ ok: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect((enqueue.mock.calls[0]?.[0] as Bundle).request.summary).toBe('half scrubbed');
    expect(onError.mock.calls.map(([e]) => String(e))).toEqual([
      'Error: scrubber bug',
      'Error: ReportHandler.before threw: the report was sent as the request stood when it threw',
    ]);
  });

  it('a hostile report (throwing summary getter) is reported by the ignore step and still sent', async () => {
    const { client, enqueue, onError } = ignoring(['x']);
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    const request = createReportingRequest({ source: { type: 'crash' } });
    let reads = 0;
    Object.defineProperty(request.report, 'summary', {
      get() {
        reads += 1;
        if (reads === 1) {
          throw new Error('hostile getter'); // only the ignore step's read
        }
        return 'fine';
      },
    });
    fire(request);
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'hostile getter' }));
  });

  it('a custom options container that returns a non-list for the key ignores nothing', async () => {
    const upload = fakeUpload();
    const client = createClient({
      uploadPipeline: upload.uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      launchOptions: createOptionsContainer({ [IGNORE_ERRORS_OPTION_KEY]: 'junk' }),
    });
    await client.logException(new Error('junk'));
    expect(upload.enqueue).toHaveBeenCalledTimes(1);
  });

  it('ReportHandler.ignore never sees or drops a user-initiated report', async () => {
    const { client, enqueue } = ignoring([]);
    const ignore = vi.fn(() => true);
    client.setReportHandler({ ignore });
    await client.upload({ summary: 'user bug' });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(ignore).not.toHaveBeenCalled();
  });

  it('a rule that does not match leaves the decision to ignore(); a match skips ignore()', async () => {
    const { client, enqueue } = ignoring(['rule']);
    const ignore = vi.fn(() => true);
    client.setReportHandler({ ignore });
    await client.logException(new Error('rule hit'));
    expect(ignore).not.toHaveBeenCalled();
    await client.logException(new Error('other'));
    expect(ignore).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('a throwing option step still lets ignore() decide', async () => {
    const { client, enqueue } = ignoring(['x']);
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    client.setReportHandler({ ignore: () => true });
    const request = createReportingRequest({ source: { type: 'crash' } });
    let reads = 0;
    Object.defineProperty(request.report, 'summary', {
      get() {
        reads += 1;
        if (reads === 1) {
          throw new Error('hostile getter');
        }
        return 'fine';
      },
    });
    fire(request);
    await flushMicrotasks();
    expect(enqueue).not.toHaveBeenCalled(); // ignore() said true
  });

  it('FAILS OPEN even when the host onError itself throws', async () => {
    const { client, enqueue } = ignoring([], () => {
      throw new Error('sink broke');
    });
    client.setReportHandler({
      ignore: () => {
        throw new Error('filter bug');
      },
    });
    await expect(client.logException(new Error('x'))).resolves.toBeDefined();
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('an async ignore sends the report, swallows its rejection and says it must be synchronous', async () => {
    const onError = vi.fn();
    const { client, enqueue } = ignoring([], onError);
    client.setReportHandler({ ignore: (async () => Promise.reject(new Error('late'))) as never });
    await client.logException(new Error('x'));
    await flushMicrotasks();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('must be synchronous') }),
    );
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'late' }));
  });

  it('a request whose type cannot be read is not filtered and still sent (even with a throwing host sink)', async () => {
    const { client, enqueue } = ignoring(['x'], () => {
      throw new Error('sink broke');
    });
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    const request = createReportingRequest({ source: { type: 'crash' }, summary: 'x' });
    let reads = 0;
    Object.defineProperty(request.report, 'type', {
      get() {
        reads += 1;
        if (reads === 2) {
          // read 1 is the default-severity step; read 2 is the filter's classification
          throw new Error('hostile type');
        }
        return 'crash';
      },
    });
    fire(request);
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
  });

  it('a null ignore is tolerated silently, and a throwing ignore getter fails open', async () => {
    const onError = vi.fn();
    const { client, enqueue } = ignoring([], onError);
    client.setReportHandler({ ignore: null as never });
    await client.logException(new Error('a'));
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    const handler = {
      get ignore(): never {
        throw new Error('getter');
      },
    };
    client.setReportHandler(handler as never);
    await client.logException(new Error('b'));
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'ReportHandler cannot be read (getter): reports are sent without it',
      }),
    );
  });

  it('a request that cannot be classified is not handed to ignore() either', async () => {
    const { client, enqueue } = ignoring([]);
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    client.setReportHandler({ ignore: () => true });
    const request = createReportingRequest({ source: { type: 'crash' }, summary: 'x' });
    let reads = 0;
    Object.defineProperty(request.report, 'type', {
      get() {
        reads += 1;
        if (reads === 2) {
          // read 1 is the default-severity step; read 2 is the filter's classification
          throw new Error('hostile type');
        }
        return reads === 1 ? 'crash' : 'bug'; // after the classification fails it reads as a bug report
      },
    });
    fire(request);
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
  });

  it('a hostile summary with a throwing host sink still sends the report (option step fails open)', async () => {
    const { client, enqueue } = ignoring(['x'], () => {
      throw new Error('sink broke');
    });
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    const request = createReportingRequest({ source: { type: 'crash' } });
    let reads = 0;
    Object.defineProperty(request.report, 'summary', {
      get() {
        reads += 1;
        if (reads === 1) {
          throw new Error('hostile getter');
        }
        return 'fine';
      },
    });
    fire(request);
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
  });

  it('ignore() sees the configured default severity, like before()', async () => {
    const upload = fakeUpload();
    const client = createClient({
      uploadPipeline: upload.uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      launchOptions: createOptionsContainer({
        [BugseeOption.ReportingDefaultErrorPriority]: 'low',
      }),
    });
    const seen: string[] = [];
    client.setReportHandler({
      ignore: (r) => {
        seen.push(r.report.severity);
        return false;
      },
    });
    await client.logException(new Error('x'));
    expect(seen).toEqual(['low']);
  });
});

describe('createClient — flood control of DETECTED reports (limitDetectedReports)', () => {
  const identical = (summary = 'NS_ERROR_NOT_INITIALIZED') =>
    createReportingRequest({
      source: { type: 'crash', mechanism: 'uncaught' },
      summary,
      crash: {
        exception_type: 'error',
        ndkCrash: false,
        handled: false,
        exception: {
          name: 'NS_ERROR_NOT_INITIALIZED',
          frames: [{ trace: 'at <NS_ERROR_NOT_INITIALIZED>', user: true }],
        },
      },
    });

  /** A DETECTED error report (mechanism unhandledrejection) without crash.json: keyed by its summary. */
  const detected = (summary: string, description?: string) =>
    createReportingRequest({
      source: { type: 'error', mechanism: 'unhandledrejection' },
      summary,
      ...(description !== undefined ? { description } : {}),
    });

  const flooding = (
    host: Record<string, unknown> = {},
    extra: Partial<NonNullable<Parameters<typeof createClient>[0]>> = {},
  ) => {
    const onError = vi.fn();
    const resolved = resolveLaunchOptions(host, COMMON_OPTION_DEFINITIONS, onError);
    const upload = fakeUpload();
    const markers = fakeMarkers();
    const client = createClient({
      uploadPipeline: upload.uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      launchOptions: resolved.options,
      detectedReportLimit: host.limitDetectedReports,
      reportMarkers: { store: markers.store, generation: 1 },
      onError,
      ...extra,
    });
    const { provider, fire } = capturingDetector('flood');
    client.addDetectionProvider(provider);
    client.launch();
    return { client, fire, onError, ...upload, ...markers };
  };

  it('400 identical detected crashes build 5 reports, not 400; the drop is reported once', async () => {
    const flooded = flooding();
    const { fire, enqueue, put, onError } = flooded;
    const { client } = flooded;
    for (let i = 0; i < 400; i++) fire(identical());
    await client.flush(); // every admitted report has been assembled and handed to the pipeline
    expect(enqueue).toHaveBeenCalledTimes(5);
    expect(put).toHaveBeenCalledTimes(5); // no recovery marker for a dropped report either
    const flood = onError.mock.calls.filter(([e]) => /flood control/i.test(String(e)));
    expect(flood).toHaveLength(1);
  });

  it('the next report that gets through says how many were dropped before it', async () => {
    const { fire, enqueue } = flooding();
    for (let i = 0; i < 12; i++) fire(identical());
    fire(identical('other summary, same signature'));
    fire(detected('different'));
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(6));
    const last = (enqueue.mock.calls[5]?.[0] as Bundle).request;
    expect(last.summary).toBe('different');
    expect(last.description).toBe(
      'Not sent (flood control): 8 detected reports since the previous detected report sent.',
    );
  });

  it('the drop note is appended to an existing description, and `before` sees it', async () => {
    const { client, fire, enqueue } = flooding({ limitDetectedReports: { perSignature: 1 } });
    const seen: Array<string | undefined> = [];
    client.setReportHandler({
      before: (r) => {
        seen.push(r.report.description);
        return r;
      },
    });
    fire(identical());
    fire(identical());
    fire(detected('x', 'own text'));
    fire(identical()); // dropped again
    fire(detected('y', ''));
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(3));
    expect(seen).toEqual([
      undefined,
      'own text\nNot sent (flood control): 1 detected report since the previous detected report sent.',
      'Not sent (flood control): 1 detected report since the previous detected report sent.', // an empty one is replaced, no blank line
    ]);
  });

  // A forwarded renderer report is JSON: its absent description may arrive as null, which is absent, not the text "null".
  it('the drop note replaces a null description; a report sent with a null description has none on the wire', async () => {
    const { fire, enqueue } = flooding({ limitDetectedReports: { perSignature: 1 } });
    const nulled = (summary: string) => {
      const r = detected(summary);
      (r.report as unknown as Record<string, unknown>).description = null;
      return r;
    };
    fire(nulled('first'));
    fire(identical());
    fire(identical()); // dropped
    fire(nulled('carrier'));
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(3));
    const wire = enqueue.mock.calls.map((c) => (c[0] as Bundle).request);
    expect('description' in (wire[0] as object)).toBe(false);
    expect(wire[2]?.description).toBe(
      'Not sent (flood control): 1 detected report since the previous detected report sent.',
    );
  });

  it('a report that cannot take the note (a throwing description setter) is still sent; the failure is reported', async () => {
    const { fire, enqueue, onError } = flooding({ limitDetectedReports: { perSignature: 1 } });
    fire(identical());
    fire(identical());
    const locked = detected('locked');
    const refusal = new TypeError('read-only description');
    Object.defineProperty(locked.report, 'description', {
      get: () => undefined,
      set: () => {
        throw refusal;
      },
    });
    fire(locked);
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(2));
    expect((enqueue.mock.calls[1]?.[0] as Bundle).request.summary).toBe('locked');
    expect(onError).toHaveBeenCalledWith(refusal);
  });

  it('an IGNORED report (ignoreErrors) spends no budget', async () => {
    const { client, fire, enqueue } = flooding({
      ignoreErrors: ['noise'],
      limitDetectedReports: { maxReports: 2 },
    });
    for (let i = 0; i < 10; i++) fire(detected(`noise ${i}`));
    fire(detected('a'));
    fire(detected('b'));
    fire(detected('c'));
    await client.flush();
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect((enqueue.mock.calls[1]?.[0] as Bundle).request.summary).toBe('b');
  });

  it('limitDetectedReports: false turns the per-signature budget and the long-window cap off', async () => {
    const { fire, enqueue } = flooding({ limitDetectedReports: false });
    for (let i = 0; i < 30; i++) fire(identical());
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(30));
  });

  it('a detected report the FULL report queue refuses is not committed: no marker, counted, told once, noted on the next one sent', async () => {
    // Assembly is synchronous, but the first report holds the queue until its upload settles: 1 assembling + 100 queued, then full.
    const { client, fire, enqueue, put, onError } = flooding({
      limitDetectedReports: { maxReports: 1000 },
    });
    const verdicts = Array.from({ length: 150 }, (_, i) => fire(detected(`distinct ${i}`)));
    expect(verdicts.filter((v) => v === false)).toHaveLength(49); // the sink says "not taken" for each refused one
    expect(put).toHaveBeenCalledTimes(101); // no recovery marker for a report the queue refused
    await client.flush();
    expect(enqueue).toHaveBeenCalledTimes(101);
    const told = onError.mock.calls.filter(([e]) => /report queue is full/.test(String(e)));
    expect(told).toHaveLength(1);
    fire(detected('after the queue drained'));
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(102));
    expect((enqueue.mock.calls[101]?.[0] as Bundle).request.description).toBe(
      'Not sent (flood control): 49 detected reports since the previous detected report sent.',
    );
  });

  // Reports flood control does not limit keep the path they always had: the marker is written FIRST, and a full queue's overflow keeps
  // it for the next launch to recover. Only a LIMITED detected report is refused up front (and then counted as a drop).
  describe('a full queue and the reports flood control does not limit', () => {
    const fillQueue = (fire: (r: ReturnType<typeof detected>) => unknown) => {
      for (let i = 0; i < 101; i++) fire(detected(`fill ${i}`)); // 1 assembling + 100 queued: full
    };
    const hang = () =>
      createReportingRequest({ source: { type: 'error', mechanism: 'hang' }, summary: 'AppHang' });
    const bug = () =>
      createReportingRequest({
        source: { type: 'shake', mechanism: 'manual-dialog' },
        type: 'bug',
        summary: 'shake',
      });

    it.each([
      [
        'a MARKED detected report (the first process-fatal one)',
        () => exemptFromFloodControl(detected('fatal')),
      ],
      ['a hang', hang],
      ['a bug report', bug],
    ])('%s: its marker is written and kept, and it is not counted as a dropped detected report', async (_label, make) => {
      const { client, fire, put, remove, onError } = flooding({
        limitDetectedReports: { maxReports: 1000 },
      });
      fillQueue(fire);
      expect(put).toHaveBeenCalledTimes(101);
      const request = make();
      expect(fire(request)).toBe(true); // handed to the pipeline (which overflows it), not refused here
      expect(put).toHaveBeenCalledTimes(102);
      expect((put.mock.calls[101]?.[0] as ReportMarker).request.report.summary).toBe(
        request.report.summary,
      );
      expect(request.report.summary).toBeTruthy();
      await client.flush();
      // Not retired: the overflow left it for the next launch's recovery.
      expect(remove).not.toHaveBeenCalledWith(request.id);
      expect(
        onError.mock.calls.filter(([e]) => /report queue is full/.test(String(e))),
      ).toHaveLength(0);
      const verdict = fire(detected('after the queue drained'));
      await client.flush();
      expect(verdict).toBe(true);
      const last = put.mock.calls.at(-1)?.[0] as ReportMarker;
      expect(last.request.report.summary).toBe('after the queue drained');
      // Nothing owed: the overflowed report was not counted as a dropped detected report.
      expect(last.request.report.description ?? '').not.toContain('Not sent (flood control)');
    });

    it('with flood control OFF a detected report keeps that path too: written, then overflowed, never counted', async () => {
      const { client, fire, put, enqueue, onError } = flooding({ limitDetectedReports: false });
      const verdicts = Array.from({ length: 150 }, (_, i) => fire(detected(`distinct ${i}`)));
      expect(verdicts.every((v) => v === true)).toBe(true);
      expect(put).toHaveBeenCalledTimes(150); // every incident's marker, the overflowed ones included
      await client.flush();
      expect(enqueue).toHaveBeenCalledTimes(101);
      expect(
        onError.mock.calls.filter(([e]) => /report queue is full/.test(String(e))),
      ).toHaveLength(0);
    });
  });

  it('a refused report leaves the note it carried owed (it was never committed), and spends no budget', async () => {
    const { client, fire, enqueue } = flooding({
      limitDetectedReports: { perSignature: 1, maxReports: 1000 },
    });
    for (let i = 0; i < 101; i++) fire(detected(`fill ${i}`)); // 1 assembling + 100 queued: full
    fire(detected('fill 0')); // dropped by its signature budget: 1 owed
    const carrier = detected('carrier');
    expect(fire(carrier)).toBe(false); // refused by the full queue
    expect(carrier.report.description).toBe(
      'Not sent (flood control): 1 detected report since the previous detected report sent.',
    );
    await client.flush();
    fire(detected('carrier')); // its budget was never spent: admitted
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(102));
    // The drop the refused report carried, and the refused report itself.
    expect((enqueue.mock.calls[101]?.[0] as Bundle).request.description).toBe(
      'Not sent (flood control): 2 detected reports since the previous detected report sent.',
    );
  });

  it('a bag tunes it: perSignature 2', async () => {
    const { client, fire, enqueue } = flooding({ limitDetectedReports: { perSignature: 2 } });
    for (let i = 0; i < 30; i++) fire(identical());
    await client.flush();
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it('an invalid scalar keeps flood control ON (the safe side) and is reported', async () => {
    const { client, fire, enqueue, onError } = flooding({ limitDetectedReports: 'off' });
    for (let i = 0; i < 30; i++) fire(identical());
    await client.flush();
    expect(enqueue).toHaveBeenCalledTimes(5);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('limitDetectedReports') }),
    );
  });

  it.each([
    ['flood control on', {}],
    ['flood control off', { limitDetectedReports: false }],
  ])("detected reports do NOT share logException's capture-storm limiter (%s): neither starves the other", async (_label, host) => {
    const { client, fire, enqueue } = flooding(host, {
      captureRateLimit: { limit: 3, windowMs: 60_000 },
    });
    for (let i = 0; i < 10; i++) fire(detected(`distinct ${i}`));
    await client.flush();
    expect(enqueue).toHaveBeenCalledTimes(10); // beyond the storm limit of 3
    for (const m of ['one', 'two', 'three']) {
      expect(await client.logException(new Error(m))).toEqual({ ok: true }); // the app's own 3 still go
    }
    expect(await client.logException(new Error('four'))).toEqual({ ok: false }); // its own storm limit
    fire(detected('after the storm'));
    await client.flush();
    expect(enqueue).toHaveBeenCalledTimes(14);
  });

  it('logException of an Error with an empty message and name is summarised by its class, never as empty', async () => {
    const { client, enqueue } = flooding();
    const error = new TypeError('');
    error.name = '';
    await client.logException(error);
    expect((enqueue.mock.calls[0]?.[0] as Bundle).request.summary).toBe('TypeError');
  });

  it('logException is not flood-controlled by signature (its own dedupe + storm limiter only)', async () => {
    const { client, enqueue } = flooding();
    for (let i = 0; i < 8; i++) await client.logException(new Error('same'));
    expect(enqueue).toHaveBeenCalledTimes(8);
    expect(DETECTED_REPORT_LIMIT_OPTION_KEY).toBe('com.bugsee.option.js.limit-detected-reports');
  });

  it('without the option in launchOptions (a bare client) flood control is ON with the defaults', async () => {
    const upload = fakeUpload();
    const client = createClient({
      uploadPipeline: upload.uploadPipeline,
      appToken: 'tok',
      getEnvironment,
    });
    const { provider, fire } = capturingDetector('bare');
    client.addDetectionProvider(provider);
    client.launch();
    for (let i = 0; i < 20; i++) fire(identical());
    await client.flush();
    expect(upload.enqueue).toHaveBeenCalledTimes(5);
  });

  describe("admission is committed only when the report is really sent (after the app's `before`)", () => {
    it('a report the app VETOES spends no budget: the app dropping noise cannot exhaust the cap', async () => {
      const { client, fire, enqueue } = flooding({
        limitDetectedReports: { perSignature: 1, maxReports: 2 },
      });
      client.setReportHandler({
        before: (r) => (r.report.summary?.startsWith('noise') === true ? null : r),
      });
      for (let i = 0; i < 20; i++) fire(detected(`noise ${i}`));
      fire(detected('real a'));
      fire(detected('real b'));
      fire(detected('real c')); // the cap of 2 is spent by the two SENT
      await client.flush();
      expect(enqueue.mock.calls.map((c) => (c[0] as Bundle).request.summary)).toEqual([
        'real a',
        'real b',
      ]);
    });

    it('a THROWING `before` (a veto, reported) spends no budget either', async () => {
      const { client, fire, enqueue, onError } = flooding({
        limitDetectedReports: { perSignature: 1 },
      });
      let throwing = true;
      client.setReportHandler({
        before: (r) => {
          if (throwing) throw new Error('filter bug');
          return r;
        },
      });
      for (let i = 0; i < 3; i++) fire(identical());
      throwing = false;
      fire(identical()); // the signature budget of 1 was never spent
      await client.flush();
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'filter bug' }));
    });

    it('when the report carrying the drop note is vetoed, the count rides on the next report sent', async () => {
      const { client, fire, enqueue } = flooding({ limitDetectedReports: { perSignature: 1 } });
      client.setReportHandler({ before: (r) => (r.report.summary === 'vetoed' ? null : r) });
      fire(identical());
      fire(identical()); // dropped
      fire(identical()); // dropped
      fire(detected('vetoed')); // carries "2 dropped", never sent
      fire(detected('sent'));
      await client.flush();
      const sent = enqueue.mock.calls.map((c) => (c[0] as Bundle).request);
      expect(sent.map((r) => r.summary)).toEqual(['NS_ERROR_NOT_INITIALIZED', 'sent']);
      expect(sent[1]?.description).toBe(
        'Not sent (flood control): 2 detected reports since the previous detected report sent.',
      );
    });
  });

  describe('only DETECTED in-page errors are limited', () => {
    it('a request marked exempt (process-fatal, or limited where it was detected) is always sent', async () => {
      const { client, fire, enqueue } = flooding({ limitDetectedReports: { perSignature: 1 } });
      for (let i = 0; i < 8; i++) fire(exemptFromFloodControl(identical()));
      await client.flush();
      expect(enqueue).toHaveBeenCalledTimes(8);
    });

    it('a marked DETECTED report carries the drop note (a process-fatal crash is the last chance to say it)', async () => {
      const { client, fire, enqueue } = flooding({ limitDetectedReports: { perSignature: 1 } });
      fire(identical());
      fire(identical()); // dropped
      fire(exemptFromFloodControl(detected('fatal')));
      fire(detected('after'));
      await client.flush();
      const sent = enqueue.mock.calls.map((c) => (c[0] as Bundle).request);
      expect(sent.map((r) => [r.summary, r.description])).toEqual([
        ['NS_ERROR_NOT_INITIALIZED', undefined],
        [
          'fatal',
          'Not sent (flood control): 1 detected report since the previous detected report sent.',
        ],
        ['after', undefined], // the fatal report's commit cleared it
      ]);
    });

    it('a bug report and a non-detected mechanism through the sink are never limited', async () => {
      const { client, fire, enqueue } = flooding({ limitDetectedReports: { perSignature: 1 } });
      for (let i = 0; i < 4; i++) {
        fire(createReportingRequest({ source: { type: 'shake' }, summary: 'user bug' }));
        fire(
          createReportingRequest({ source: { type: 'error', mechanism: 'hang' }, summary: 'hang' }),
        );
        fire(
          createReportingRequest({
            source: { type: 'error', mechanism: 'programmatic' },
            summary: 'forwarded logException',
          }),
        );
      }
      await client.flush();
      expect(enqueue).toHaveBeenCalledTimes(12);
    });
  });

  // `false` also when a full queue refused a limited report: covered with the full-queue tests ("a full queue ...").
  describe("the sink's answer: `false` only when flood control refused the report, by its budget or a full queue (a detector may report that failure again later)", () => {
    it('sent, vetoed by `before`, ignored, or exempt: not false; dropped by flood control: false', () => {
      const { client, fire } = flooding({
        ignoreErrors: ['noise'],
        limitDetectedReports: { perSignature: 1 },
      });
      client.setReportHandler({ before: (r) => (r.report.summary === 'vetoed' ? null : r) });
      expect(fire(identical())).toBe(true);
      expect(fire(identical())).toBe(false); // flood control
      expect(fire(detected('vetoed'))).toBe(true); // the application decided: final
      expect(fire(detected('noise 1'))).toBe(true); // ignored: final
      expect(fire(exemptFromFloodControl(identical()))).toBe(true);
    });
  });

  describe('a committed report whose submission throws gives its drop note back', () => {
    it('the next detected report carries the counts the lost one would have reported', () => {
      const descriptions: Array<string | undefined> = [];
      let calls = 0;
      const report = vi.fn((r: ReportingRequest) => {
        calls++;
        if (calls === 2) throw new Error('pipeline down');
        descriptions.push(r.report.description);
        return Promise.resolve({ ok: true });
      });
      const { fire } = flooding(
        { limitDetectedReports: { perSignature: 1 } },
        { triggerPipeline: { report } as unknown as TriggerPipeline },
      );
      fire(identical());
      fire(identical()); // dropped
      expect(() => fire(detected('lost'))).toThrow('pipeline down'); // unchanged: the throw still reaches the detector
      fire(detected('next'));
      expect(descriptions).toEqual([
        undefined,
        'Not sent (flood control): 1 detected report since the previous detected report sent.',
      ]);
    });
  });

  // A report forwarded by another client (an Electron renderer) may carry a note that client counted noted (`carryFloodNote`). Whatever
  // keeps it from being sent from here, those drops are owed here again, once: nobody else will ever say them.
  describe('a note CARRIED by a forwarded report is owed again whenever the report is not sent from here', () => {
    const NOTE = (n: number) =>
      `Not sent (flood control): ${n} detected report${n === 1 ? '' : 's'} since the previous detected report sent.`;

    it('refused by the full queue: the refused report AND the drops it carried', async () => {
      const { client, fire, enqueue } = flooding({ limitDetectedReports: { maxReports: 1000 } });
      for (let i = 0; i < 101; i++) fire(detected(`fill ${i}`)); // 1 assembling + 100 queued: full
      expect(fire(carryFloodNote(detected('carrier'), 4))).toBe(false);
      await client.flush();
      fire(detected('after'));
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(102));
      expect((enqueue.mock.calls[101]?.[0] as Bundle).request.description).toBe(NOTE(5));
    });

    it("vetoed by the application's `before`: the drops it carried (the veto is the application's; the report itself is not a drop)", async () => {
      const { client, fire, enqueue, onError } = flooding();
      client.setReportHandler({ before: (r) => (r.report.summary === 'vetoed' ? null : r) });
      expect(fire(carryFloodNote(detected('vetoed'), 3))).toBe(true); // the application decided: final
      fire(detected('sent'));
      await client.flush();
      expect((enqueue.mock.calls[0]?.[0] as Bundle).request.description).toBe(NOTE(3));
      expect(onError.mock.calls.filter(([e]) => /flood control/.test(String(e)))).toHaveLength(0);
    });

    it('ignored by the ignore filters: the drops it carried', async () => {
      const { client, fire, enqueue } = flooding({ ignoreErrors: ['noise'] });
      fire(carryFloodNote(detected('noise 1'), 2));
      fire(detected('sent'));
      await client.flush();
      expect((enqueue.mock.calls[0]?.[0] as Bundle).request.description).toBe(NOTE(2));
    });

    it('a submission that throws: the drops it carried, with the note it took from here', () => {
      const descriptions: Array<string | undefined> = [];
      let calls = 0;
      const report = vi.fn((r: ReportingRequest) => {
        calls++;
        if (calls === 1) throw new Error('pipeline down');
        descriptions.push(r.report.description);
        return Promise.resolve({ ok: true });
      });
      const { fire } = flooding({}, { triggerPipeline: { report } as unknown as TriggerPipeline });
      expect(() => fire(carryFloodNote(detected('lost'), 6))).toThrow('pipeline down');
      fire(detected('next'));
      expect(descriptions).toEqual([NOTE(6)]);
    });

    it('sent: nothing more (its own description already says them)', async () => {
      const { client, fire, enqueue } = flooding();
      fire(carryFloodNote(detected('carrier', 'its note'), 3));
      fire(detected('next'));
      await client.flush();
      expect((enqueue.mock.calls[1]?.[0] as Bundle).request.description).toBeUndefined();
    });
  });

  it("a `before` that returns a COPY keeps the note count: a forwarding client still sends it along (Electron's `fn`)", async () => {
    const seen: number[] = [];
    const report = vi.fn((r: ReportingRequest) => {
      seen.push(floodNoteCount(r));
      return Promise.resolve({ ok: true });
    });
    const { client, fire } = flooding(
      { limitDetectedReports: { perSignature: 1 } },
      { triggerPipeline: { report } as unknown as TriggerPipeline },
    );
    client.setReportHandler({ before: (r) => ({ ...r, report: { ...r.report } }) });
    fire(identical());
    fire(identical()); // dropped
    fire(identical()); // dropped
    fire(detected('carrier'));
    await client.flush();
    expect(seen).toEqual([0, 2]);
    expect(report.mock.calls[1]?.[0].report.description).toBe(
      'Not sent (flood control): 2 detected reports since the previous detected report sent.',
    );
  });

  it('a `before` returning ONE object still in flight: the second submission is a copy that keeps the note count', async () => {
    const seen: Array<[ReportingRequest, number]> = [];
    const report = vi.fn((r: ReportingRequest) => {
      seen.push([r, floodNoteCount(r)]);
      return new Promise<UploadResult>(() => {}); // never settles: both stay in flight
    });
    const { client, fire } = flooding(
      { limitDetectedReports: { perSignature: 1 } },
      { triggerPipeline: { report } as unknown as TriggerPipeline },
    );
    const shared = createReportingRequest({ source: { type: 'crash' }, summary: 'fixed' });
    client.setReportHandler({ before: () => shared });
    fire(identical());
    fire(identical()); // dropped
    fire(identical()); // dropped
    fire(detected('carrier'));
    expect(seen.map(([, count]) => count)).toEqual([0, 2]);
    expect(seen[0]?.[0]).toBe(shared);
    expect(seen[1]?.[0]).not.toBe(shared);
    expect(seen[1]?.[0]).toEqual(shared);
    // Read LATE, as a forwarder that queues them does (an Electron renderer before its handshake): each keeps its own count.
    expect(seen.map(([r]) => floodNoteCount(r))).toEqual([0, 2]);
  });

  // A detector firing ONE object twice (both still queued): the second admission writes its note and its count into a copy of its own,
  // never into the object (and report) the first submission is still waiting to send.
  it('a detector firing one object twice: each submission keeps its own note and count, read late', async () => {
    const queued: ReportingRequest[] = [];
    const report = vi.fn((r: ReportingRequest) => {
      queued.push(r);
      return new Promise<UploadResult>(() => {}); // never settles: a queue that has not sent anything yet
    });
    const { fire } = flooding(
      { limitDetectedReports: { perSignature: 2 } },
      { triggerPipeline: { report } as unknown as TriggerPipeline },
    );
    const same = detected('twice', 'own text');
    fire(identical());
    fire(identical());
    fire(identical()); // dropped: 1 owed
    fire(same);
    fire(identical()); // dropped
    fire(identical()); // dropped: 2 owed
    fire(same);
    const mine = queued.filter((r) => r.report.summary === 'twice');
    expect(mine).toHaveLength(2);
    expect(mine[0]).toBe(same);
    expect(mine[1]).not.toBe(same);
    expect(mine[1]?.report).not.toBe(same.report);
    expect(mine.map((r) => floodNoteCount(r))).toEqual([1, 2]);
    expect(mine.map((r) => r.report.description)).toEqual([
      'own text\nNot sent (flood control): 1 detected report since the previous detected report sent.',
      'own text\nNot sent (flood control): 2 detected reports since the previous detected report sent.',
    ]);
  });

  // `before` is typed `ReportingRequest | null`, but JavaScript callers return anything. It FAILS OPEN (owner decision 2026-12-06,
  // Android-canonical): what is not a request (or is not one YET, a thenable) is told to onError ONCE and what the handler PRODUCED is
  // sent (the copy it returned, else the request as its in-place edits left it), a field that fails its check left out or emptied and
  // NEVER restored (round 13), and the admission commits. Only null vetoes; nothing throws.
  describe('every return type of `before`: a request is sent as returned; anything else sends what it produced, told once; only null vetoes', () => {
    const NOTE1 =
      'Not sent (flood control): 1 detected report since the previous detected report sent.';
    const frozenCopy = (r: ReportingRequest) => Object.freeze({ ...r, report: { ...r.report } });
    const inPlace = (r: ReportingRequest, edit: (writable: Record<string, unknown>) => void) => {
      edit(r as unknown as Record<string, unknown>);
      return r;
    };
    const variants: Array<[string, (r: ReportingRequest) => unknown, boolean]> = [
      ['undefined', () => undefined, false],
      ['null', () => null, false],
      ['false', () => false, false],
      ['a number', () => 0, false],
      ['a string', () => 'scrubbed', false],
      ['a function', () => () => undefined, false],
      ['a thenable', (r) => Promise.resolve(r), false],
      // Objects that are not a request: nothing could be uploaded, and the drop must be told plainly and spend nothing.
      ['an empty object', () => ({}), false],
      ['an array', () => [], false],
      ['the report alone', (r) => r.report, false],
      ['a request whose report is null', (r) => ({ ...r, report: null }), false],
      [
        'a request with a wrong-typed field',
        (r) => ({ ...r, report: { ...r.report, labels: 'x' } }),
        false,
      ],
      [
        'a request with a wrong-typed summary',
        (r) => ({ ...r, report: { ...r.report, summary: 5 } }),
        false,
      ],
      ['a request without its source', (r) => ({ id: r.id, report: r.report }), false],
      // The same object, edited in place: judged like a copy (the shape it ARRIVED with is what `before` must not break).
      [
        'the same object, its report set to null',
        (r) =>
          inPlace(r, (w) => {
            w.report = null;
          }),
        false,
      ],
      [
        'the same object, a wrong-typed field',
        (r) =>
          inPlace(r, (w) => {
            (w.report as Record<string, unknown>).labels = 'x';
          }),
        false,
      ],
      [
        'the same object, a required field deleted',
        (r) =>
          inPlace(r, (w) => {
            delete (w.report as Record<string, unknown>).id;
          }),
        false,
      ],
      [
        'the same object, its signatures set to undefined',
        (r) =>
          inPlace(r, (w) => {
            (w.report as Record<string, unknown>).signatures = undefined;
          }),
        false,
      ],
      // null is absent for every optional field (JSON's absent), and every reader treats it so: the note replaces a null description
      ['a copy with a null email', (r) => ({ ...r, report: { ...r.report, email: null } }), true],
      [
        'a copy with null attachments',
        (r) => ({ ...r, report: { ...r.report, attachments: null } }),
        true,
      ],
      [
        'a copy with a null description',
        (r) => ({ ...r, report: { ...r.report, description: null } }),
        true,
      ],
      ['a copy with a null crash', (r) => ({ ...r, report: { ...r.report, crash: null } }), true],
      [
        'a copy with null userAttachments',
        (r) => ({ ...r, report: { ...r.report, userAttachments: null } }),
        true,
      ],
      // The recovery marker is JSON: what is not the request's own field would upload live and vanish on recovery.
      ['an object that inherits the request', (r) => Object.create(r), false],
      [
        'a class instance whose report is a getter',
        (r) =>
          new (class {
            id = r.id;
            source = r.source;
            get report() {
              return r.report;
            }
          })(),
        false,
      ],
      ['a frozen copy', frozenCopy, true],
      ['a copy', (r) => ({ ...r, report: { ...r.report } }), true],
      ['the same object', (r) => r, true],
    ];
    const sentWith = (before: (r: ReportingRequest) => unknown) => {
      const sent: Array<[string | undefined, string | undefined, number]> = [];
      const report = vi.fn((r: ReportingRequest) => {
        sent.push([r.report.summary, r.report.description, floodNoteCount(r)]);
        return Promise.resolve({ ok: true });
      });
      const flooded = flooding(
        { limitDetectedReports: { perSignature: 1 } },
        { triggerPipeline: { report } as unknown as TriggerPipeline },
      );
      flooded.client.setReportHandler({
        before: (r) =>
          (r.report.summary === 'carrier' ? before(r) : r) as ReturnType<
            NonNullable<ReportHandler['before']>
          >,
      });
      return { ...flooded, sent };
    };

    // What the carrier is sent with, when not its summary and the note: a COPY, or the same object, that lost its report (or holds none of
    // its own) gets a minimal one from the skeleton; a summary that is not a string is left out. Never the original's content.
    const BARE: Array<string | undefined> = [undefined, undefined];
    const carrierOf = (name: string): Array<string | undefined | null> =>
      ({
        'an empty object': BARE,
        'a request whose report is null': BARE,
        'the same object, its report set to null': BARE,
        'an object that inherits the request': BARE,
        'a class instance whose report is a getter': BARE,
        'a request with a wrong-typed summary': [undefined, NOTE1],
        // `before` cleared the description the note was written into: its own choice (the count still rides)
        'a copy with a null description': ['carrier', null],
      })[name] ?? ['carrier', NOTE1];
    for (const [name, before, kept] of variants) {
      const vetoed = name === 'null';
      const [carrierSummary] = carrierOf(name);
      const outcome = vetoed
        ? 'vetoed, the note rides on the next report'
        : kept
          ? 'sent as returned, with the note and its count'
          : 'what it produced is sent with the note count, told once';
      it(`detected, \`before\` returns ${name}: ${outcome}`, async () => {
        const { client, fire, sent, onError } = sentWith(before);
        fire(identical());
        fire(identical()); // dropped: 1 owed
        expect(() => fire(detected('carrier'))).not.toThrow();
        fire(detected('next'));
        await client.flush();
        expect(sent).toEqual(
          vetoed
            ? [
                ['NS_ERROR_NOT_INITIALIZED', undefined, 0],
                ['next', NOTE1, 1],
              ]
            : [
                ['NS_ERROR_NOT_INITIALIZED', undefined, 0],
                [...carrierOf(name), 1],
                ['next', undefined, 0], // the commit ran: nothing more owed
              ],
        );
        const told = onError.mock.calls.filter(([e]) => /ReportHandler\.before/.test(String(e)));
        expect(told).toHaveLength(kept || vetoed ? 0 : 1);
        if (told.length === 1) {
          expect(String(told[0]?.[0])).toMatch(
            name === 'a thenable'
              ? /^Error: ReportHandler\.before returned a promise: the report was sent without waiting for it/
              : /: (the request was sent as it stands|the copy it returned was sent, what fails the check left out or emptied)/,
          );
        }
        // Nothing else: no TypeError from code that met a value that is not a request.
        const other = onError.mock.calls.filter(
          ([e]) => !/ReportHandler\.before|flood control/.test(String(e)),
        );
        expect(other.map(([e]) => String(e))).toEqual([]);
      });

      it(`upload, \`before\` returns ${name}: never throws; ${vetoed ? 'resolves not ok' : 'sent'}`, async () => {
        const { client, sent, onError } = sentWith(before);
        client.setReportHandler({
          before: (r) => before(r) as ReturnType<NonNullable<ReportHandler['before']>>,
        });
        let result: Promise<unknown> | undefined;
        expect(() => {
          result = client.upload({ summary: 'carrier' });
        }).not.toThrow();
        const settled = await result;
        expect(sent.map(([summary]) => summary)).toEqual(vetoed ? [] : [carrierSummary]);
        expect(settled).toEqual({ ok: !vetoed });
        const told = onError.mock.calls.filter(([e]) => /ReportHandler\.before/.test(String(e)));
        expect(told).toHaveLength(kept || vetoed ? 0 : 1);
        const other = onError.mock.calls.filter(([e]) => !/ReportHandler\.before/.test(String(e)));
        expect(other.map(([e]) => String(e))).toEqual([]);
      });

      it(`logException, \`before\` returns ${name}: never throws; ${vetoed ? 'resolves not ok' : 'sent'}`, async () => {
        const { client, sent } = sentWith(before);
        let result: Promise<unknown> | undefined;
        expect(() => {
          result = client.logException(new Error('carrier'));
        }).not.toThrow();
        const settled = await result;
        expect(sent.map(([summary]) => summary)).toEqual(vetoed ? [] : [carrierSummary]);
        expect(settled).toEqual({ ok: !vetoed });
      });
    }

    it('a thenable is told ONCE, the request is sent without waiting, and its rejection is swallowed, never unhandled', async () => {
      const { client, fire, onError, sent } = sentWith(() =>
        Promise.reject(new Error('async before')),
      );
      fire(detected('carrier'));
      await client.flush();
      await later(10);
      expect(sent.map(([summary]) => summary)).toEqual(['carrier']);
      expect(onError.mock.calls.map(([e]) => String(e))).toEqual([
        'Error: ReportHandler.before returned a promise: the report was sent without waiting for it, as the request stood when before returned',
      ]);
    });

    // An async `before` keeps editing the request after its first await. What was sent is a DETACHED copy taken when it returned: a late
    // edit can neither break the report (labels = 5 lost it: assembly threw) nor change what was sent.
    it('an async `before` that edits the request AFTER its first await: sent as it stood, detached; a broken field left out', async () => {
      const sent: ReportingRequest[] = [];
      const report = vi.fn((r: ReportingRequest) => {
        sent.push(r);
        return Promise.resolve({ ok: true });
      });
      const { client, fire, onError } = flooding(
        {},
        { triggerPipeline: { report } as unknown as TriggerPipeline },
      );
      let lateEdit: Promise<void> | undefined;
      client.setReportHandler({
        before: ((r: ReportingRequest) => {
          const w = r.report as unknown as Record<string, unknown>;
          w.summary = '[R]'; // before the first await: in what is sent
          w.crash = 'x'; // broken before it returned: left out, never restored
          lateEdit = (async () => {
            await Promise.resolve();
            w.labels = 5;
            w.signatures = null;
            w.summary = { secret: 'late' };
            (w.attributes as Record<string, unknown>).late = 'SECRET';
          })();
          return lateEdit.then(() => r);
        }) as never,
      });
      const request = detected('carrier');
      request.report.labels = ['kept'];
      fire(request);
      await lateEdit;
      await client.flush();
      expect(sent).toHaveLength(1);
      const [r] = sent as [ReportingRequest];
      expect(r).not.toBe(request);
      expect(r.report.summary).toBe('[R]');
      expect(r.report.labels).toEqual(['kept']);
      expect(r.report.signatures).toEqual([]);
      expect('crash' in r.report).toBe(false);
      expect(r.report.attributes).toEqual({});
      expect(onError.mock.calls.map(([e]) => String(e))).toEqual([
        "Error: ReportHandler.before returned a promise: the report was sent without waiting for it, as the request stood when before returned, what fails the check left out or emptied (its report's crash is not an object)",
      ]);
    });

    it('an async `before` that broke nothing before it returned: still a DETACHED copy, so its late edits never reach what is sent', async () => {
      const sent: ReportingRequest[] = [];
      const report = vi.fn((r: ReportingRequest) => {
        sent.push(r);
        return Promise.resolve({ ok: true });
      });
      const { client, fire } = flooding(
        {},
        { triggerPipeline: { report } as unknown as TriggerPipeline },
      );
      let lateEdit: Promise<void> | undefined;
      client.setReportHandler({
        before: ((r: ReportingRequest) => {
          r.report.summary = '[R]';
          lateEdit = (async () => {
            await Promise.resolve();
            (r.report as unknown as Record<string, unknown>).labels = 5;
            r.report.summary = 'late';
          })();
          return lateEdit.then(() => r);
        }) as never,
      });
      const request = detected('carrier');
      fire(request);
      await lateEdit;
      await client.flush();
      const [r] = sent as [ReportingRequest];
      expect(r).not.toBe(request);
      expect(r.report.summary).toBe('[R]');
      expect(r.report.labels).toEqual([]);
    });

    // A request that ARRIVED with a problem (a forwarded renderer report): a `before` that returns a scrubbed COPY keeping that problem
    // adds none, so the copy is sent as returned (assembly leaves the problem out), never the request it was made from.
    it('a scrubbed copy of a request that arrived malformed is sent as returned, not the original: what it scrubbed stays scrubbed', async () => {
      const sent: ReportingRequest[] = [];
      const report = vi.fn((r: ReportingRequest) => {
        sent.push(r);
        return Promise.resolve({ ok: true });
      });
      const { client, fire, onError } = flooding(
        {},
        { triggerPipeline: { report } as unknown as TriggerPipeline },
      );
      client.setReportHandler({
        before: (r) => ({ ...r, report: { ...r.report, summary: '[R]' } }),
      });
      const request = detected('SECRET');
      (request.report as unknown as Record<string, unknown>).labels = null; // as it arrived
      fire(request);
      await client.flush();
      const [r] = sent as [ReportingRequest];
      expect(r).not.toBe(request);
      expect(r.report.summary).toBe('[R]');
      expect(r.report.labels).toBeNull();
      expect(onError).not.toHaveBeenCalled();
    });

    // A structural field the handler broke is the one the request had (no user content): its severity, not the type's default.
    it('a copy without the severity is sent with the severity the request had, never the default', async () => {
      const sent: ReportingRequest[] = [];
      const report = vi.fn((r: ReportingRequest) => {
        sent.push(r);
        return Promise.resolve({ ok: true });
      });
      const { client, fire } = flooding(
        {},
        { triggerPipeline: { report } as unknown as TriggerPipeline },
      );
      client.setReportHandler({
        before: (r) => {
          const { severity: _s, ...rest } = r.report;
          return { ...r, report: rest } as never;
        },
      });
      fire(
        createReportingRequest({
          source: { type: 'error', mechanism: 'unhandledrejection' },
          summary: 'carrier',
          severity: 'low', // explicit: the configured default never replaces it
        }),
      );
      await client.flush();
      expect((sent[0] as ReportingRequest).report.severity).toBe('low');
    });

    it('upload, `before` returns undefined: never throws, sent, and says why once', async () => {
      const { client, sent, onError } = sentWith(() => undefined);
      client.setReportHandler({ before: () => undefined as unknown as null });
      await expect(client.upload({ summary: 'bug' })).resolves.toEqual({ ok: true });
      expect(sent.map(([summary]) => summary)).toEqual(['bug']);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringMatching(/it returned undefined/) }),
      );
    });

    it('the in-place edits that stay valid are SENT (scrubbed), the field they broke is emptied, NEVER restored, told once naming it', async () => {
      const sent: ReportingRequest[] = [];
      const report = vi.fn((r: ReportingRequest) => {
        sent.push(r);
        return Promise.resolve({ ok: true });
      });
      const { client, fire, onError } = flooding(
        {},
        { triggerPipeline: { report } as unknown as TriggerPipeline },
      );
      const labels = ['kept'];
      client.setReportHandler({
        before: (r) => {
          const w = r.report as unknown as Record<string, unknown>;
          w.summary = 'scrubbed';
          w.labels = 'x'; // broken: emptied, never put back (the scrubber may have meant to remove them)
          return undefined as unknown as null;
        },
      });
      const request = detected('carrier');
      request.report.labels = labels;
      fire(request);
      await client.flush();
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toBe(request); // a new object: the edited one may be frozen
      expect(sent[0]?.report.summary).toBe('scrubbed');
      expect(sent[0]?.report.labels).toEqual([]);
      expect(sent[0]?.id).toBe(request.id);
      expect(onError.mock.calls.map(([e]) => String(e))).toEqual([
        "Error: ReportHandler.before must return the request (or a copy of it) or null, synchronously; it returned undefined: the request was sent as it stands, what fails the check left out or emptied (its report's labels is not an array)",
      ]);
    });

    // The application's onError throws too: its throw must not skip the bookkeeping, nor reach the application.
    describe('a throwing `before` with a throwing onError', () => {
      const throwing = () => {
        const onError = vi.fn(() => {
          throw new Error('sink');
        });
        const report = vi.fn((r: ReportingRequest) => Promise.resolve({ ok: true, r }));
        const flooded = flooding(
          {},
          {
            onError,
            triggerPipeline: { report } as unknown as TriggerPipeline,
          },
        );
        flooded.client.setReportHandler({
          before: (r) => {
            if (r.report.summary === 'carrier') throw new Error('before');
            return r;
          },
        });
        return { ...flooded, onError, report };
      };

      it('detected: the report is SENT with the carried count (committed), and nothing throws into the detector', () => {
        const { fire, report, onError } = throwing();
        const carrier = carryFloodNote(detected('carrier'), 3);
        expect(() => fire(carrier)).not.toThrow();
        fire(detected('next'));
        expect(report.mock.calls[0]?.[0]).toBe(carrier); // nothing broken: the request itself, not a copy
        // sent: the drops it carried are its own (its sender's description says them), so nothing is owed to the next one
        expect(report.mock.calls.map(([r]) => [r.report.summary, r.report.description])).toEqual([
          ['carrier', undefined],
          ['next', undefined],
        ]);
        expect(onError).toHaveBeenCalledTimes(2); // the throw, and what was sent
        expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'before' }));
      });

      it('logException and upload: SENT, never throw into the application', async () => {
        const { client, report } = throwing();
        let logged: Promise<unknown> | undefined;
        let uploaded: Promise<unknown> | undefined;
        expect(() => {
          logged = client.logException(new Error('carrier'));
          uploaded = client.upload({ summary: 'carrier' });
        }).not.toThrow();
        await expect(logged).resolves.toMatchObject({ ok: true });
        await expect(uploaded).resolves.toMatchObject({ ok: true });
        expect(report).toHaveBeenCalledTimes(2);
      });

      it("every other diagnostic on the application's path is contained: logException's invalid options, notify", () => {
        const { client, onError } = throwing();
        expect(() =>
          client.logException(new Error('x'), { domain: '' as string, skipFrames: -1 }),
        ).not.toThrow();
        expect(() =>
          client.notify('t', 'b', undefined, {
            get hostile(): string {
              throw new Error('fields');
            },
          } as unknown as Record<string, string>),
        ).not.toThrow();
        expect(onError.mock.calls.length).toBeGreaterThanOrEqual(2);
      });
    });

    // An `async` onError (or one returning any thenable) that rejects: the rejection is absorbed, never unhandled in the host.
    it('an onError that REJECTS: every diagnostic is told, and no rejection is left unhandled', async () => {
      const unhandled: unknown[] = [];
      const listen = (reason: unknown): void => void unhandled.push(reason);
      const proc = (globalThis as unknown as { process: UnhandledHost }).process;
      proc.on('unhandledRejection', listen);
      try {
        // A plain function, not `vi.fn`: a mock attaches its own handlers to the promise it returns (`settledResults`).
        const told: unknown[] = [];
        const onError = async (e: unknown): Promise<void> => {
          told.push(e);
          throw new Error('async sink');
        };
        const client = createClient({ onError });
        client.setReportHandler({ before: () => undefined as unknown as null });
        await client.upload({ summary: 'x' }); // told: `before` returned undefined
        client.logException(new Error('x'), { domain: '' as string });
        expect(told.length).toBeGreaterThanOrEqual(2);
        await later(20);
        expect(unhandled).toEqual([]);
      } finally {
        proc.off('unhandledRejection', listen);
      }
    });

    // A request the SDK hands a detector need not be one `createReportingRequest` built: before round 10 Electron's main forwarded a
    // renderer's report as `{ source, report }`, with no top-level id (it now carries the report's id; a detector of an older shape, or
    // a custom one, still may not). The check judges what a `before` RETURNED, never the SDK's own request.
    describe('a request without a top-level id (as a forwarded renderer report once was)', () => {
      const forwarded = (): ReportingRequest => {
        const { source, report } = detected('carrier');
        return { source, report } as unknown as ReportingRequest;
      };

      it('is sent with no `before`, and nothing is told', async () => {
        const { client, fire, enqueue, onError } = flooding();
        fire(forwarded());
        await client.flush();
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(onError).not.toHaveBeenCalled();
      });

      it("the SDK's own request is never judged: a forwarded report with an odd field (renderer JSON) is sent; assembly leaves the field out, told once", async () => {
        const { client, fire, enqueue, onError } = flooding();
        const { source, report } = forwarded();
        // the client does not judge it; assembly (round 13) leaves out a content field of the wrong type and says so, once
        fire({ source, report: { ...report, email: 5 } } as unknown as ReportingRequest);
        await client.flush();
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(enqueue.mock.calls[0]?.[0].request.email).toBeUndefined();
        expect(onError).toHaveBeenCalledTimes(1);
        expect(String(onError.mock.calls[0]?.[0])).toBe(
          'Error: Report email is not a string: not sent',
        );
      });

      // A report that ARRIVED malformed is sent as it arrived; `before` is held only to not breaking it further. The same object and a
      // copy are judged alike, and a `before` that mends it sends it too.
      describe('one that arrived malformed: `before` may keep or mend its problem, never add one', () => {
        const malformed = () => {
          const { source, report } = forwarded();
          return { source, report: { ...report, email: 5 } } as unknown as ReportingRequest;
        };
        const edit =
          (change: Record<string, unknown>, copy: boolean) =>
          (r: ReportingRequest): ReportingRequest => {
            if (!copy) {
              Object.assign(r.report, change);
              return r;
            }
            return { ...r, report: { ...r.report, ...change } } as ReportingRequest;
          };
        for (const copy of [false, true]) {
          const how = copy ? 'a copy' : 'the same object';
          it.each([
            ['keeps it', {}, true],
            ['mends it', { email: 'a@b' }, true],
            ['adds a problem before it in order', { labels: 'x' }, false],
            ['adds a problem after it in order', { crash: 'x' }, false],
          ])(`%s (${how})`, async (_, change, clean) => {
            const { fire, sent, onError } = sentWith(edit(change, copy));
            fire(malformed());
            await Promise.resolve();
            expect(sent.map(([summary]) => summary)).toEqual(['carrier']); // fails open: always sent
            const told = onError.mock.calls.map(([e]) => String(e));
            const problem = "\\(its report's (labels is not an array|crash is not an object)\\)";
            expect(told).toEqual(
              clean
                ? []
                : [
                    expect.stringMatching(
                      new RegExp(
                        copy
                          ? `it returned an object that is not a request ${problem}: the copy it returned was sent, what fails the check left out or emptied$`
                          : `it returned an object that is not a request ${problem}: the request was sent as it stands, what fails the check left out or emptied ${problem}$`,
                      ),
                    ),
                  ],
            );
          });
        }
      });

      it('is sent when `before` returns it, or a copy of it, and nothing is told', async () => {
        for (const before of [(r: ReportingRequest) => r, (r: ReportingRequest) => ({ ...r })]) {
          const { fire, sent, onError } = sentWith(before);
          fire(forwarded());
          await Promise.resolve();
          expect(sent.map(([summary]) => summary)).toEqual(['carrier']);
          expect(onError).not.toHaveBeenCalled();
        }
      });
    });

    it('REAL assembly: an in-place edit that breaks the request is repaired, told and assembled; one that keeps its shape is assembled as edited', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const onError = vi.fn();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, onError });
      client.setReportHandler({
        before: (r) => {
          const report = r.report as unknown as Record<string, unknown>;
          if (r.report.summary === 'break') report.signatures = undefined;
          else report.summary = 'edited in place';
          report.email = null; // removed (round 14): the user identifier is NOT put back
          return r;
        },
      });
      client.setUserIdentifier('u@e.com');
      await expect(client.logException(new Error('break'))).resolves.toMatchObject({ ok: true });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls.map(([e]) => String(e))).toEqual([
        "Error: ReportHandler.before must return the request (or a copy of it) or null, synchronously; it returned an object that is not a request (its report's signatures is not an array): the request was sent as it stands, what fails the check left out or emptied (its report's signatures is not an array)",
      ]);
      const broken = unzipSync((enqueue.mock.calls[0]?.[0] as Bundle).body as Uint8Array);
      const brokenJson = JSON.parse(strFromU8(broken['request.json'] as Uint8Array));
      expect(brokenJson).toMatchObject({ summary: 'break' });
      expect(brokenJson).not.toHaveProperty('email');
      await client.logException(new Error('keep'));
      const files = unzipSync((enqueue.mock.calls[1]?.[0] as Bundle).body as Uint8Array);
      const keptJson = JSON.parse(strFromU8(files['request.json'] as Uint8Array));
      expect(keptJson).toMatchObject({ summary: 'edited in place' });
      expect(keptJson).not.toHaveProperty('email');
      expect(onError).toHaveBeenCalledTimes(1); // no TypeError from assembly
    });

    it('names what it got: undefined, a primitive type, a function', () => {
      const told = (before: (r: ReportingRequest) => unknown): string => {
        const { fire, onError } = sentWith(before);
        fire(detected('carrier'));
        return String(
          onError.mock.calls.find(([e]) => /ReportHandler\.before/.test(String(e)))?.[0],
        );
      };
      expect(told(() => undefined)).toMatch(
        /; it returned undefined: the request was sent as it stands$/,
      );
      expect(told(() => false)).toMatch(
        /; it returned a boolean: the request was sent as it stands$/,
      );
      expect(told(() => 'x')).toMatch(/; it returned a string: the request was sent as it stands$/);
      expect(told(() => () => 1)).toMatch(
        /; it returned a function: the request was sent as it stands$/,
      );
      expect(told(() => [])).toMatch(/; it returned an array: the request was sent as it stands$/);
      expect(told(() => ({}))).toMatch(
        /; it returned an object that is not a request \(its source is not an object\): the copy it returned was sent, what fails the check left out or emptied$/,
      );
      expect(told((r) => ({ ...r, id: 7 }))).toMatch(
        /; it returned an object that is not a request \(its id is not a string\): the copy it returned was sent, what fails the check left out or emptied$/,
      );
      expect(told((r) => ({ ...r, report: { ...r.report, labels: 'x' } }))).toMatch(
        /; it returned an object that is not a request \(its report's labels is not an array\): the copy it returned was sent, what fails the check left out or emptied$/,
      );
    });
  });

  describe('noteDroppedUpstream (internal): reports a platform dropped before they reached the client', () => {
    it('are counted, noted on the next detected report sent, and told once per reason', async () => {
      const { client, fire, enqueue, onError } = flooding();
      asInternalClient(client).noteDroppedUpstream(
        3,
        'dropping what a window forwards beyond 10 a minute',
      );
      asInternalClient(client).noteDroppedUpstream(
        1,
        'dropping what a window forwards beyond 10 a minute',
      );
      fire(detected('sent'));
      await client.flush();
      expect((enqueue.mock.calls[0]?.[0] as Bundle).request.description).toBe(
        'Not sent (flood control): 4 detected reports since the previous detected report sent.',
      );
      expect(onError.mock.calls.filter(([e]) => /beyond 10 a minute/.test(String(e)))).toHaveLength(
        1,
      );
    });

    it('is internal: not on the public client', () => {
      const { client } = flooding();
      expect((client as unknown as Record<string, unknown>).noteDroppedUpstream).toBeUndefined();
    });
  });

  describe('the ON/OFF gate: the resolved launch option OR the raw value, either one false turns it off', () => {
    it('the resolved option alone (a canonical-key launch, no raw value forwarded) turns it off', async () => {
      const upload = fakeUpload();
      const client = createClient({
        uploadPipeline: upload.uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        launchOptions: createOptionsContainer({ [DETECTED_REPORT_LIMIT_OPTION_KEY]: false }),
      });
      const { provider, fire } = capturingDetector('gate-resolved');
      client.addDetectionProvider(provider);
      client.launch();
      for (let i = 0; i < 12; i++) fire(identical());
      await client.flush();
      expect(upload.enqueue).toHaveBeenCalledTimes(12);
    });

    it('the raw value alone (a host that forwards it without resolving launch options) turns it off', async () => {
      const upload = fakeUpload();
      const client = createClient({
        uploadPipeline: upload.uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        detectedReportLimit: false,
      });
      const { provider, fire } = capturingDetector('gate-raw');
      client.addDetectionProvider(provider);
      client.launch();
      for (let i = 0; i < 12; i++) fire(identical());
      await client.flush();
      expect(upload.enqueue).toHaveBeenCalledTimes(12);
    });

    it('off: nothing a platform or a forwarded report says is counted, noted or told (noteDroppedUpstream, a carried note, a veto)', async () => {
      const { client, fire, enqueue, onError } = flooding({ limitDetectedReports: false });
      client.setReportHandler({ before: (r) => (r.report.summary === 'vetoed' ? null : r) });
      asInternalClient(client).noteDroppedUpstream(
        3,
        'dropping what a window forwards beyond 10 a minute',
      );
      fire(carryFloodNote(detected('vetoed'), 2));
      fire(carryFloodNote(detected('ignored by nothing', 'its own note'), 4));
      fire(detected('sent'));
      await client.flush();
      expect(enqueue.mock.calls.map((c) => (c[0] as Bundle).request.description)).toEqual([
        'its own note',
        undefined,
      ]);
      expect(onError.mock.calls.filter(([e]) => /flood control/i.test(String(e)))).toEqual([]);
    });
  });
});

// Round 14: a handler that misbehaves never loses the report, and nothing it scrubbed reaches the collector, live OR on the next launch.
describe('createClient — round 14: handlers never lose a report nor bring back what they scrubbed', () => {
  const SECRET = 'SECRET-4111';
  /** A store that keeps the markers as JSON, the way every platform store does. */
  const jsonMarkers = () => {
    const kept = new Map<string, ReportMarker>();
    const store: ReportMarkerStore = {
      put: (marker) => {
        kept.set(marker.request.id, JSON.parse(JSON.stringify(marker)) as ReportMarker);
      },
      list: () => [...kept.values()],
      remove: (id) => {
        kept.delete(id);
      },
    };
    return { store, kept };
  };
  /** Every member of every enqueued bundle, as text. */
  const sentTexts = (enqueue: ReturnType<typeof fakeUpload>['enqueue']): string[] =>
    enqueue.mock.calls.flatMap(([bundle]) =>
      Object.values(unzipSync((bundle as Bundle).body as Uint8Array)).map((bytes) =>
        strFromU8(bytes),
      ),
    );
  const crashJsonOf = (bundle: Bundle): Record<string, unknown> | undefined => {
    const member = unzipSync(bundle.body as Uint8Array)['crash.json'];
    return member === undefined
      ? undefined
      : (JSON.parse(strFromU8(member)) as Record<string, unknown>);
  };
  const requestJsonOf = (bundle: Bundle): Record<string, unknown> =>
    JSON.parse(
      strFromU8(unzipSync(bundle.body as Uint8Array)['request.json'] as Uint8Array),
    ) as Record<string, unknown>;
  /** A next launch whose marker store holds what a previous one left: recovers each marker into the returned `enqueue`. */
  const recoverFrom = async (markers: ReportMarker[]) => {
    const { uploadPipeline, enqueue } = fakeUpload();
    await recoverReports({
      backend: createMemoryChunkBackend(),
      currentGeneration: 2,
      markers: { list: () => markers, remove: () => {} },
      context: () => ({
        appToken: 'tok',
        environment: getEnvironment(),
        clock: { wallNow: () => 1_700_000_000_000, monotonicNow: () => 0 },
      }),
      uploadPipeline,
      onError: () => {},
    });
    return enqueue;
  };
  /** An upload that never settles, so the marker stays as the report left it (a process that dies before the upload completes). */
  const hanging = (enqueue: ReturnType<typeof fakeUpload>['enqueue']): void => {
    enqueue.mockImplementation(() => new Promise(() => {}));
  };
  const messages = (onError: ReturnType<typeof vi.fn>): string[] =>
    onError.mock.calls.map(([e]) => String((e as Error).message));

  describe('A: an `after` that leaves a value JSON cannot hold', () => {
    it('the report is sent with its crash stripped, and the marker holds what `after` scrubbed, never the pre-`after` one', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const markers = jsonMarkers();
      const onError = vi.fn();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        onError,
        reportMarkers: { store: markers.store, generation: 1 },
      });
      hanging(enqueue);
      client.setReportHandler({
        after: (r) => {
          r.report.summary = '[R]';
          r.report.description = '[R]';
          const fiber: Record<string, unknown> = { note: 'component tree' };
          fiber.self = fiber;
          (r.report.crash as unknown as Record<string, unknown>).fiber = fiber;
        },
      });
      void client.logException(new Error(SECRET));
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
      const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
      expect(requestJsonOf(bundle).summary).toBe('[R]');
      const crash = crashJsonOf(bundle) as { exception: { name: string; frames: unknown[] } };
      expect(crash.exception.name).toBe('Error');
      expect(crash.exception.frames.length).toBeGreaterThan(0);
      expect(sentTexts(enqueue).some((text) => text.includes(SECRET))).toBe(false);
      // One marker on "disk", the rewritten one: no secret.
      expect(markers.kept.size).toBe(1);
      expect(JSON.stringify([...markers.kept.values()])).not.toContain(SECRET);
      // The next launch recovers it: no secret reaches the collector there either.
      const recovered = await recoverFrom([...markers.kept.values()]);
      expect(recovered).toHaveBeenCalledTimes(1);
      expect(sentTexts(recovered).some((text) => text.includes(SECRET))).toBe(false);
      expect(messages(onError)).toEqual([
        expect.stringMatching(
          /^Report crash cannot be serialised \(.+\): sent stripped to its exception names and frames$/,
        ),
      ]);
    });

    it('a rewrite that still fails REMOVES the marker at once: a stale one never outlives what `after` scrubbed', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const { store, put, remove } = fakeMarkers();
      const onError = vi.fn();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        onError,
        reportMarkers: { store, generation: 1 },
      });
      hanging(enqueue);
      client.setReportHandler({
        after: (r) => {
          r.report.summary = '[R]';
        },
      });
      put.mockImplementationOnce(() => {});
      put.mockImplementationOnce(() => {
        throw new Error('disk full');
      });
      void client.upload({ summary: SECRET });
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
      const id = (put.mock.calls[0]?.[0] as ReportMarker).request.id;
      expect(messages(onError)).toEqual(['disk full']);
      expect(remove.mock.calls).toEqual([[id]]); // the upload never settled: this removal is the failed rewrite's
    });

    it('an asynchronous rewrite that rejects removes the marker too, and a removal that throws is told', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const { store, put, remove } = fakeMarkers();
      const onError = vi.fn();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        onError,
        reportMarkers: { store, generation: 1 },
      });
      hanging(enqueue);
      client.setReportHandler({
        after: (r) => {
          r.report.summary = '[R]';
        },
      });
      put.mockImplementationOnce(() => {});
      put.mockImplementationOnce(() => Promise.reject(new Error('quota')));
      remove.mockImplementationOnce(() => {
        throw new Error('locked');
      });
      void client.upload({ summary: SECRET });
      await vi.waitFor(() => expect(messages(onError)).toEqual(['quota', 'locked']));
      expect(remove.mock.calls).toEqual([[(put.mock.calls[0]?.[0] as ReportMarker).request.id]]);
    });
  });

  describe('B: an `after` that breaks what assembly needs', () => {
    const sendWithAfter = async (after: (r: ReportingRequest) => void) => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const markers = jsonMarkers();
      const onError = vi.fn();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        onError,
        reportMarkers: { store: markers.store, generation: 1 },
      });
      client.setReportHandler({ after });
      const result = await client.logException(new Error(SECRET));
      return { result, enqueue, told: messages(onError) };
    };

    it('deleting the report sends a minimal one with a minimal crash (only the marker frame: never the original), told once', async () => {
      const { result, enqueue, told } = await sendWithAfter((r) => {
        delete (r as unknown as Record<string, unknown>).report;
      });
      expect(result.ok).toBe(true);
      expect(enqueue).toHaveBeenCalledTimes(1);
      const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
      expect(requestJsonOf(bundle)).toMatchObject({ type: 'error', summary: 'Error' });
      const crash = crashJsonOf(bundle) as {
        exception: { name: string; frames: unknown[] };
      };
      expect(crash.exception.name).toBe('Error');
      expect(crash.exception.frames).toEqual([
        {
          trace: 'at <unusable crash> (<unknown>)',
          user: true,
          data: { member: '<unusable crash>' },
        },
      ]);
      expect(crash.exception).not.toHaveProperty('reason');
      expect(sentTexts(enqueue).some((text) => text.includes(SECRET))).toBe(false);
      expect(told).toEqual([
        'ReportHandler.after left the request unsendable (its report is not an object): it was sent with what fails the check left out or emptied',
      ]);
    });

    it('deleting the source sends the report with the source it had (its type and mechanism), told once', async () => {
      const { result, enqueue, told } = await sendWithAfter((r) => {
        delete (r as unknown as Record<string, unknown>).source;
        r.report.summary = '[R]';
      });
      expect(result.ok).toBe(true);
      const json = requestJsonOf(enqueue.mock.calls[0]?.[0] as Bundle);
      expect(json.summary).toBe('[R]');
      expect(json.source).toEqual({ type: 'error', mechanism: 'programmatic' });
      expect(told).toEqual([
        'ReportHandler.after left the request unsendable (its source is not an object): it was sent with what fails the check left out or emptied',
      ]);
    });

    it.each<unknown>([
      5,
      '',
      'x',
    ])('a source type %j is sent as a declared trigger, told once', async (type) => {
      const { enqueue, told } = await sendWithAfter((r) => {
        (r.source as unknown as Record<string, unknown>).type = type;
      });
      const json = requestJsonOf(enqueue.mock.calls[0]?.[0] as Bundle);
      expect((json.source as { type: string }).type).toBe('error');
      expect(told).toHaveLength(1);
    });

    it('a crash it makes unserialisable (a BigInt) is sent stripped, told once', async () => {
      const { enqueue, told } = await sendWithAfter((r) => {
        (r.report.crash as unknown as Record<string, unknown>).big = BigInt(1);
      });
      const crash = crashJsonOf(enqueue.mock.calls[0]?.[0] as Bundle) as {
        exception: Record<string, unknown>;
      };
      expect(crash.exception).not.toHaveProperty('reason');
      expect(told).toEqual([expect.stringMatching(/^Report crash cannot be serialised/)]);
    });

    it('an injected pipeline (renderer, WebView) gets the neutralized request too, told once', async () => {
      const report = vi.fn(async (_r: ReportingRequest) => ({ ok: true }));
      const onError = vi.fn();
      const client = createClient({ triggerPipeline: { report } as TriggerPipeline, onError });
      client.setReportHandler({
        after: (r) => {
          delete (r as unknown as Record<string, unknown>).report;
        },
      });
      const { provider, fire } = capturingDetector('crash');
      client.addDetectionProvider(provider);
      client.launch();
      fire(
        createReportingRequest({
          source: { type: 'crash', mechanism: 'uncaught' },
          id: 'r1',
          summary: SECRET,
        }),
      );
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
      const sent = report.mock.calls[0]?.[0] as ReportingRequest;
      expect(typeof sent.report).toBe('object');
      expect(sent.source).toMatchObject({ type: 'crash', mechanism: 'uncaught' });
      expect(JSON.stringify(sent)).not.toContain(SECRET);
      expect(messages(onError)).toEqual([
        'ReportHandler.after left the request unsendable (its report is not an object): it was sent with what fails the check left out or emptied',
      ]);
    });

    // Review on #346: an async `after` keeps editing the request after it returned. Like an async `before`, it is told once, its settling
    // ignored, and what is sent is DETACHED from the object it keeps editing (nested values included).
    const sentWithAsyncAfter = async (after: (r: ReportingRequest) => unknown) => {
      const report = vi.fn(async (_r: ReportingRequest) => ({ ok: true }));
      const onError = vi.fn();
      const client = createClient({ triggerPipeline: { report } as TriggerPipeline, onError });
      client.setReportHandler({ after: after as (r: ReportingRequest) => void });
      const { provider, fire } = capturingDetector('crash');
      client.addDetectionProvider(provider);
      client.launch();
      fire(createReportingRequest({ source: { type: 'crash', mechanism: 'uncaught' }, id: 'r3' }));
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
      for (let i = 0; i < 20; i++) await Promise.resolve(); // the async after's later edits have run
      return { sent: report.mock.calls[0]?.[0] as ReportingRequest, told: messages(onError) };
    };

    it('an async after: sent as the request stood when it returned, detached from its later edits, told once', async () => {
      const { sent, told } = await sentWithAsyncAfter(async (r) => {
        r.report.summary = 'kept';
        r.report.attributes = { level: 1 };
        await Promise.resolve();
        r.report.summary = 'late';
        (r.report.attributes as Record<string, unknown>).level = 2;
      });
      expect(sent.report.summary).toBe('kept');
      expect(sent.report.attributes).toEqual({ level: 1 });
      expect(told).toEqual([
        'ReportHandler.after returned a promise: the report was sent without waiting for it, as the request stood when after returned',
      ]);
    });

    it('an async after that also broke the request: sent neutralized, the problem in the one message', async () => {
      const { sent, told } = await sentWithAsyncAfter(async (r) => {
        delete (r as unknown as Record<string, unknown>).report;
        await Promise.resolve();
      });
      expect(typeof sent.report).toBe('object');
      expect(sent.source).toMatchObject({ type: 'crash', mechanism: 'uncaught' });
      expect(told).toEqual([
        'ReportHandler.after returned a promise: the report was sent without waiting for it, as the request stood when after returned, what fails the check left out or emptied (its report is not an object)',
      ]);
    });

    it('an async after that rejects: its rejection is told after the note, never unhandled', async () => {
      const { sent, told } = await sentWithAsyncAfter(async (r) => {
        r.report.summary = 'kept';
        await Promise.resolve();
        throw new Error('late');
      });
      expect(sent.report.summary).toBe('kept');
      expect(told).toEqual([
        'ReportHandler.after returned a promise: the report was sent without waiting for it, as the request stood when after returned',
        'late',
      ]);
    });

    it('a request that ARRIVES with a problem `after` did not make is sent as it is, not told', async () => {
      const report = vi.fn(async (_r: ReportingRequest) => ({ ok: true }));
      const onError = vi.fn();
      const client = createClient({ triggerPipeline: { report } as TriggerPipeline, onError });
      const after = vi.fn();
      client.setReportHandler({ after });
      const { provider, fire } = capturingDetector('crash');
      client.addDetectionProvider(provider);
      client.launch();
      const request = createReportingRequest({ source: { type: 'crash' }, id: 'r2' });
      (request.source as unknown as Record<string, unknown>).type = 5; // forwarded as it is (Electron's main)
      fire(request);
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
      expect(after).toHaveBeenCalledTimes(1);
      expect(report.mock.calls[0]?.[0]).toBe(request);
      expect(messages(onError).filter((m) => m.startsWith('ReportHandler.after'))).toEqual([]);
    });

    it('an `after` that changes only the source rewrites the marker', async () => {
      const { uploadPipeline } = fakeUpload();
      const { store, put } = fakeMarkers();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        reportMarkers: { store, generation: 1 },
      });
      client.setReportHandler({
        after: (r) => {
          (r.source as unknown as Record<string, unknown>).origin = '[R]';
        },
      });
      await client.upload({ summary: 's' });
      expect(put).toHaveBeenCalledTimes(2);
      expect((put.mock.calls[1]?.[0] as ReportMarker).request.source.origin).toBe('[R]');
    });
  });

  describe('C: the user identifier is the report email BEFORE `before` runs', () => {
    const sendWith = async (before: NonNullable<ReportHandler['before']>, user?: string) => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const markers = jsonMarkers();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        onError: () => {},
        reportMarkers: { store: markers.store, generation: 1 },
        ...(user !== undefined
          ? {
              contextProvider: {
                getCurrent: () => ({ contextId: 'c1', user }) as RequestContext,
                run: <T>(_c: RequestContext, fn: () => T): T => fn(),
              } as never,
            }
          : {}),
      });
      client.setUserIdentifier('u@e.com');
      let seen: string | undefined;
      client.setReportHandler({
        before: (r) => {
          seen = r.report.email;
          return before(r);
        },
      });
      hanging(enqueue);
      void client.logException(new Error('boom'));
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
      const email = requestJsonOf(enqueue.mock.calls[0]?.[0] as Bundle).email;
      const marker = [...markers.kept.values()][0] as ReportMarker;
      const recovered = await recoverFrom([marker]);
      const recoveredEmail = requestJsonOf(recovered.mock.calls[0]?.[0] as Bundle).email;
      return { seen, email, marker, recoveredEmail };
    };

    it('`before` sees it, and a report it leaves alone sends it, live and recovered', async () => {
      const { seen, email, marker, recoveredEmail } = await sendWith((r) => r);
      expect(seen).toBe('u@e.com');
      expect(email).toBe('u@e.com');
      expect(recoveredEmail).toBe('u@e.com');
      expect(marker.userIdentifier).toBeNull(); // the report carries it; the marker never adds it back
      expect(marker.request.report.email).toBe('u@e.com');
    });

    it.each<[string, NonNullable<ReportHandler['before']>]>([
      [
        'deleted',
        (r) => {
          delete (r.report as { email?: string }).email;
          return r;
        },
      ],
      [
        'set to undefined',
        (r) => {
          r.report.email = undefined;
          return r;
        },
      ],
      [
        'set to null',
        (r) => {
          (r.report as unknown as Record<string, unknown>).email = null;
          return r;
        },
      ],
      [
        'set to an empty string',
        (r) => {
          r.report.email = '';
          return r;
        },
      ],
      [
        'left out of a copy',
        (r) => {
          const { email: _email, ...report } = r.report;
          return { ...r, report: report as never };
        },
      ],
      [
        'left out of a structuredClone',
        (r) => {
          const copy = (
            globalThis as unknown as { structuredClone: <T>(value: T) => T }
          ).structuredClone({
            id: r.id,
            source: r.source,
            report: { ...r.report },
          });
          delete (copy.report as { email?: string }).email;
          return copy as never;
        },
      ],
    ])('an email %s sends none, live or recovered', async (_name, before) => {
      const { email, recoveredEmail } = await sendWith(before);
      expect(email).toBeUndefined();
      expect(recoveredEmail).toBeUndefined();
    });

    it('a replaced email is the one sent', async () => {
      const { email, recoveredEmail } = await sendWith((r) => {
        r.report.email = 'other@e.com';
        return r;
      });
      expect(email).toBe('other@e.com');
      expect(recoveredEmail).toBe('other@e.com');
    });

    it('the request-context user wins over the global identifier, and deleting it sends none either', async () => {
      const kept = await sendWith((r) => r, 'ctx@e.com');
      expect(kept.seen).toBe('ctx@e.com');
      expect(kept.email).toBe('ctx@e.com');
      const deleted = await sendWith((r) => {
        delete (r.report as { email?: string }).email;
        return r;
      }, 'ctx@e.com');
      expect(deleted.email).toBeUndefined();
      const empty = await sendWith((r) => r, '');
      expect(empty.email).toBe('u@e.com'); // an empty request user is no request user
    });

    it('a report that carries its own email keeps it; with no identifier set none is added', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
      await client.upload({ summary: 's', email: 'own@e.com' });
      client.setUserIdentifier('u@e.com');
      await client.upload({ summary: 's', email: 'own@e.com' });
      await client.upload({ summary: 's', email: null as never }); // null is no email of its own: the identifier
      client.clearUserIdentifier();
      await client.upload({ summary: 's' });
      client.setUserIdentifier(''); // an empty identifier is none: never sent as an empty email
      await client.upload({ summary: 's' });
      expect(enqueue.mock.calls.map(([b]) => requestJsonOf(b as Bundle).email)).toEqual([
        'own@e.com',
        'own@e.com',
        'u@e.com',
        undefined,
        undefined,
      ]);
      expect(
        enqueue.mock.calls.map(([b]) => 'email' in (requestJsonOf(b as Bundle) as object)),
      ).toEqual([true, true, true, false, false]);
    });

    it('an empty identifier is none: `before` sees no email field at all', async () => {
      const { uploadPipeline } = fakeUpload();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
      const seen: boolean[] = [];
      client.setReportHandler({
        before: (r) => {
          seen.push('email' in r.report);
          return r;
        },
      });
      client.setUserIdentifier('');
      await client.upload({ summary: 's' });
      client.setUserIdentifier('u@e.com');
      await client.upload({ summary: 's' });
      expect(seen).toEqual([false, true]);
    });

    it('a report that cannot take the email (not extensible) is still sent, the failure told', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const onError = vi.fn();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, onError });
      const { provider, fire } = capturingDetector('d');
      client.addDetectionProvider(provider);
      client.setUserIdentifier('u@e.com');
      client.launch();
      const request = createReportingRequest({ source: { type: 'error', mechanism: 'uncaught' } });
      Object.preventExtensions(request.report); // its fields can be set, no field added
      fire(request);
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
      expect(requestJsonOf(enqueue.mock.calls[0]?.[0] as Bundle).email).toBeUndefined();
      expect(onError).toHaveBeenCalledWith(expect.any(TypeError));
    });

    it('a request-context provider that throws: the global identifier is used', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        onError: () => {},
        contextProvider: {
          getCurrent: () => {
            throw new Error('broken binding');
          },
          run: <T>(_c: RequestContext, fn: () => T): T => fn(),
        } as never,
      });
      client.setUserIdentifier('u@e.com');
      await client.upload({ summary: 's' });
      expect(requestJsonOf(enqueue.mock.calls[0]?.[0] as Bundle).email).toBe('u@e.com');
    });
  });

  // Round 17: a minimal report NO LONGER groups with the full one. Its crash was the content-stripped original (names and frames), and a
  // handler that scrubbed the frames in place before it broke the crash got them back; the rule is now: nothing of the original.
  // Round 18 (owner decision): its one frame is a CONSTANT marker, so the worker signs it, and every minimal report of an app is ONE issue.
  describe('F: a minimal report carries nothing of the original crash', () => {
    const MARKER = [['at <unusable crash> (<unknown>)', true, undefined]];
    it('two unrelated crashes left unusable send the SAME minimal crash: one signature, one issue', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        onError: () => {},
      });
      client.setReportHandler({ before: () => ({}) as never });
      const fromHere = (): Error => new TypeError('one site');
      await client.logException(fromHere());
      await client.logException(new RangeError('another site', { cause: new Error('x') }));
      const [a, b] = [0, 1].map(
        (i) => crashJsonOf(enqueue.mock.calls[i]?.[0] as Bundle) as unknown as CrashJson,
      );
      expect(a?.exception).toEqual(b?.exception);
      expect(a?.exception).toEqual({
        name: 'Error',
        frames: [
          {
            trace: 'at <unusable crash> (<unknown>)',
            user: true,
            data: { member: '<unusable crash>' },
          },
        ],
      });
    });

    it('`before` returning {} sends a minimal crash: `Error`, the marker frame, none of the original', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        onError: () => {},
      });
      // Two instances from one site (one instance is reported once): the same frames.
      const [first, second] = [0, 1].map(
        () => new Error(SECRET, { cause: new TypeError(`${SECRET}-cause`) }),
      );
      await client.logException(first);
      client.setReportHandler({ before: () => ({}) as never });
      await client.logException(second);
      const full = crashJsonOf(enqueue.mock.calls[0]?.[0] as Bundle) as unknown as CrashJson;
      const minimal = crashJsonOf(enqueue.mock.calls[1]?.[0] as Bundle) as unknown as CrashJson;
      const structure = (crash: CrashJson) => {
        const links: unknown[] = [];
        for (
          let link: CrashJson['exception'] | undefined = crash.exception;
          link !== undefined;
          link = link.cause
        ) {
          links.push([
            link.name,
            link.frames.map(({ trace, user, hidden }) => [trace, user, hidden]),
          ]);
        }
        return links;
      };
      expect(structure(minimal)).toEqual([['Error', MARKER]]);
      expect(structure(full)).toHaveLength(2);
      expect(JSON.stringify(full)).toContain(SECRET);
      expect(JSON.stringify(minimal)).not.toContain(SECRET);
      expect(JSON.stringify(requestJsonOf(enqueue.mock.calls[1]?.[0] as Bundle))).not.toContain(
        SECRET,
      );
    });

    it('`before` that THROWS is told twice: its error, and what the SDK sent', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const onError = vi.fn();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, onError });
      client.setReportHandler({
        before: () => {
          throw new Error('scrubber bug');
        },
      });
      await client.logException(new Error('boom'));
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(messages(onError)).toEqual([
        'scrubber bug',
        'ReportHandler.before threw: the report was sent as the request stood when it threw',
      ]);
    });
  });

  describe('report.attributes reach the manifest (owner, 2026-12-06): report < handlers, over the global and request-context ones', () => {
    /** Fires `request` through a detector of the launched `client`. */
    const fireOn = (client: ReturnType<typeof createClient>, request: ReportingRequest): void => {
      const { provider, fire } = capturingDetector('crash');
      client.addDetectionProvider(provider);
      client.launch();
      fire(request);
    };
    const attrsOf = (bundle: Bundle): Record<string, unknown> =>
      (
        JSON.parse(
          strFromU8(unzipSync(bundle.body as Uint8Array)['manifest.json'] as Uint8Array),
        ) as { attrs: Record<string, unknown> }
      ).attrs;

    it('what `before` sets is sent, over a global attribute of the same name', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
      client.setAttribute('plan', 'free');
      client.setAttribute('app', 'a');
      client.setReportHandler({
        before: (r) => {
          r.report.attributes.plan = 'pro';
          r.report.attributes.http_status_code = 503;
          return r;
        },
      });
      await client.upload({ summary: 's' });
      expect(attrsOf(enqueue.mock.calls[0]?.[0] as Bundle)).toEqual({
        app: 'a',
        plan: 'pro',
        http_status_code: 503,
      });
    });

    it.each([
      [
        'deletes them',
        (r: ReportingRequest) => void delete (r.report as Partial<Report>).attributes,
      ],
      [
        'nulls them',
        (r: ReportingRequest) => {
          (r.report as unknown as Record<string, unknown>).attributes = null;
        },
      ],
    ])('a `before` that %s sends none of them, the global ones included, untold, never restored', async (_n, scrub) => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const onError = vi.fn();
      const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment, onError });
      client.setAttribute('app', 'a');
      client.setReportHandler({
        before: (r) => {
          scrub(r);
          return r;
        },
      });
      const request = createReportingRequest({ source: { type: 'crash' }, summary: 's' });
      request.report.attributes.token = SECRET;
      fireOn(client, request);
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
      const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
      expect(attrsOf(bundle)).toEqual({});
      expect(sentTexts(enqueue).some((text) => text.includes(SECRET))).toBe(false);
      expect(messages(onError)).toEqual([]);
    });

    it('what `after` scrubs is what the marker holds and what recovery sends', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const markers = jsonMarkers();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        reportMarkers: { store: markers.store, generation: 1 },
      });
      hanging(enqueue);
      client.setReportHandler({
        after: (r) => {
          r.report.attributes.token = '[R]';
          r.report.attributes.added = true;
        },
      });
      const request = createReportingRequest({ source: { type: 'crash' }, summary: 's' });
      request.report.attributes.token = SECRET;
      request.report.attributes.http_method = 'GET';
      fireOn(client, request);
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
      const live = attrsOf(enqueue.mock.calls[0]?.[0] as Bundle);
      expect(live).toEqual({ token: '[R]', http_method: 'GET', added: true });
      expect(JSON.stringify([...markers.kept.values()])).not.toContain(SECRET);
      const recovered = await recoverFrom([...markers.kept.values()]);
      expect(attrsOf(recovered.mock.calls[0]?.[0] as Bundle)).toEqual(live);
      expect(sentTexts(recovered).some((text) => text.includes(SECRET))).toBe(false);
    });

    it('an attribute JSON cannot hold is left out of the live report and of the marker alike, told once', async () => {
      const { uploadPipeline, enqueue } = fakeUpload();
      const markers = jsonMarkers();
      const onError = vi.fn();
      const client = createClient({
        uploadPipeline,
        appToken: 'tok',
        getEnvironment,
        onError,
        reportMarkers: { store: markers.store, generation: 1 },
      });
      hanging(enqueue);
      const request = createReportingRequest({ source: { type: 'crash' }, summary: 's' });
      (request.report.attributes as Record<string, unknown>).big = 10n;
      request.report.attributes.kept = 'v';
      fireOn(client, request);
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
      expect(attrsOf(enqueue.mock.calls[0]?.[0] as Bundle)).toEqual({ kept: 'v' });
      expect(messages(onError)).toEqual([
        'Report attributes left out (not a string, a finite number, a boolean or a list of strings): 1 of 2',
      ]);
      const recovered = await recoverFrom([...markers.kept.values()]);
      expect(attrsOf(recovered.mock.calls[0]?.[0] as Bundle)).toEqual({ kept: 'v' });
    });
  });
});

describe('createClient — round 14 D: the description is scrubbed like the crash frames', () => {
  afterEach(() => setStackAppRoot(undefined));
  const withStack = (stack: string): Error => {
    const error = new Error('boom');
    error.stack = stack;
    return error;
  };

  it('a Chromium stack: the token in a frame URL query reaches neither the description nor crash.json', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    await client.logException(
      withStack(
        'Error: boom\n    at load (https://cdn.example.com/app.js?access_token=SECRET-TOKEN:10:5)',
      ),
    );
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    expect(bundle.request.description).toContain('    at load (https://cdn.example.com/app.js?');
    expect(bundle.request.description).toContain(':10:5)');
    const texts = Object.values(unzipSync(bundle.body as Uint8Array)).map((b) => strFromU8(b));
    expect(texts.some((text) => text.includes('SECRET-TOKEN'))).toBe(false);
  });

  it('a Firefox stack in the cause chain is scrubbed too', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    const cause = withStack('load@https://cdn.example.com/app.js?token=SECRET-TOKEN:1:2');
    const error = withStack('Error: outer\n    at f (https://cdn.example.com/x.js:1:1)');
    (error as Error & { cause?: unknown }).cause = cause;
    await client.logException(error);
    const { description } = (enqueue.mock.calls[0]?.[0] as Bundle).request;
    expect(description).toContain('Caused by: Error: boom');
    expect(description).toContain('load@https://cdn.example.com/app.js?');
    expect(description).not.toContain('SECRET-TOKEN');
  });

  it('a Node stack: the home directory is gone from the description, as from the frames', async () => {
    setStackAppRoot('/Users/jane/work/acme-secret');
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    await client.logException(
      withStack('Error: boom\n    at pay (/Users/jane/work/acme-secret/src/pay.js:3:9)'),
    );
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    expect(bundle.request.description).toBe('Error: boom\n    at pay (./src/pay.js:3:9)');
    const texts = Object.values(unzipSync(bundle.body as Uint8Array)).map((b) => strFromU8(b));
    expect(texts.some((text) => text.includes('/Users/jane'))).toBe(false);
  });

  it('a description a handler or a forwarder wrote is scrubbed at assembly too', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const client = createClient({ uploadPipeline, appToken: 'tok', getEnvironment });
    client.setReportHandler({
      before: (r) => {
        r.report.description = 'see\n    at f (https://h.example.com/a.js?token=SECRET-TOKEN:1:2)';
        return r;
      },
    });
    await client.upload({ summary: 's' });
    expect((enqueue.mock.calls[0]?.[0] as Bundle).request.description).not.toContain(
      'SECRET-TOKEN',
    );
  });
});

describe('defaultScheduler.yield (#738: a Node/Bun/Electron-main report must not block the loop)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resolves in a LATER task through setImmediate when the runtime has it', async () => {
    const immediates: Array<() => void> = [];
    const timers = vi.fn();
    vi.stubGlobal('setImmediate', (callback: () => void) => immediates.push(callback));
    vi.stubGlobal('setTimeout', timers);
    let settled = false;
    const turn = defaultScheduler.yield?.().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false); // not in this task
    expect(immediates).toHaveLength(1);
    expect(timers).not.toHaveBeenCalled();
    immediates[0]?.();
    await turn;
    expect(settled).toBe(true);
  });

  it('is a no-op where there is no setImmediate (a hidden page would throttle a timer to a second per slice)', async () => {
    vi.stubGlobal('setImmediate', undefined);
    const timers = vi.fn();
    vi.stubGlobal('setTimeout', timers);
    await defaultScheduler.yield?.();
    expect(timers).not.toHaveBeenCalled();
  });
});

describe('createClient — the DEFAULT scheduler paces a report (#738)', () => {
  it('a handled error read in slices yields to the loop through the default scheduler, and is still sent whole', async () => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    let now = 0;
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      captureStore: store,
      clock: { wallNow: () => 1000, monotonicNow: () => (now += 20) }, // every reading is a whole slice
      onError: vi.fn(),
    });
    for (let i = 0; i < 6; i += 1) {
      client.captureAggregator.addEntry(new CaptureDataEntryBase('log', i, { msg: `m${i}` }));
    }
    const yielded = vi.spyOn(defaultScheduler, 'yield');
    try {
      await client.logException(new Error('boom'));
      expect(yielded).toHaveBeenCalled();
    } finally {
      yielded.mockRestore();
    }
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    const files = unzipSync(bundle.body as Uint8Array);
    const logs = JSON.parse(strFromU8(files['logs.json'] as Uint8Array)) as Array<{
      msg?: string;
    }>;
    expect(logs.map((l) => l.msg)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5']); // every entry, in order, across the yields
  });
});

describe('createClient — report assembly gives the page its turn (#519)', () => {
  const slowClock = (): Clock => {
    let now = 0;
    return { wallNow: () => 1000, monotonicNow: () => (now += 20) }; // every reading is a whole slice
  };
  const build = (yieldFn: () => Promise<void>) => {
    const { uploadPipeline, enqueue } = fakeUpload();
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const onError = vi.fn();
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      captureStore: store,
      clock: slowClock(),
      scheduler: { setInterval: () => 'h', clearInterval: () => {}, yield: yieldFn },
      onError,
    });
    for (let i = 0; i < 6; i += 1) {
      client.captureAggregator.addEntry(new CaptureDataEntryBase('log', i, { msg: `m${i}` }));
    }
    return { client, enqueue, onError };
  };

  it('a handled error yields between slices of its capture read, and is still sent whole', async () => {
    const yieldFn = vi.fn(async () => undefined);
    const { client, enqueue } = build(yieldFn);
    await client.logException(new Error('boom'));
    expect(yieldFn).toHaveBeenCalled();
    const bundle = enqueue.mock.calls[0]?.[0] as Bundle;
    expect(Object.keys(unzipSync(bundle.body as Uint8Array))).toContain('logs.json');
  });

  it('a scheduler whose yield throws costs the report nothing', async () => {
    const { client, enqueue, onError } = build(() => {
      throw new Error('blocked');
    });
    await client.logException(new Error('boom'));
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('a CRASH never yields: its assembly runs straight through', async () => {
    const yieldFn = vi.fn(async () => undefined);
    const { client, enqueue } = build(yieldFn);
    const { provider, fire } = capturingDetector('crash');
    client.addDetectionProvider(provider);
    client.launch();
    fire(createReportingRequest({ source: { type: 'crash' }, summary: 'crashed' }));
    await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(yieldFn).not.toHaveBeenCalled();
  });
});
