import {
  type Bugsee,
  createEdgeRequestContextStore,
  EdgeContextStoreToken,
} from '@bugsee/vercel-edge';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ExecutionContext,
  ExportedHandler,
  MessageBatch,
  ScheduledController,
} from './cloudflare-types';
import * as cfLaunch from './launch';
import { withBugsee } from './with-bugsee';

// A fake launched edge client: a real edge context store (single-slot in node), spied logException + flush.
function fakeClient() {
  const store = createEdgeRequestContextStore();
  const logException = vi.fn((_e: unknown, _o?: unknown) => Promise.resolve({ ok: true }));
  const flush = vi.fn(() => Promise.resolve(true));
  const client = {
    logException,
    flush,
    getService: (token: unknown) => (token === EdgeContextStoreToken ? store : undefined),
  } as unknown as Bugsee;
  return { client, store, logException, flush };
}

// A fake ExecutionContext whose waitUntil is a spy (a Mock is assignable to the (promise) => void slot).
const ctxStub = () => ({ waitUntil: vi.fn() });

afterEach(() => vi.restoreAllMocks());

describe('withBugsee', () => {
  it('wraps fetch: runs the original in a context with http + request.cf attrs + flushes via waitUntil', async () => {
    const { client, store, flush } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    let attrs: Record<string, unknown> | undefined;
    const handler = withBugsee('tok', {
      fetch: async (_req: Request, _env: unknown, _ctx: ExecutionContext) => {
        attrs = store.getCurrent()?.attributes;
        return new Response('ok');
      },
    });
    const request = new Request('https://x.test/p/1');
    Object.defineProperty(request, 'cf', {
      value: { colo: 'SJC', country: 'US' },
      configurable: true,
    });
    const ctx = ctxStub();
    const res = await handler.fetch?.(request, {}, ctx);
    expect(await res?.text()).toBe('ok');
    expect(attrs?.['http.url']).toBe('/p/1'); // shared route attrs
    expect(attrs?.['cf.colo']).toBe('SJC'); // request.cf enrichment flows through withBugsee
    expect(attrs?.['cf.country']).toBe('US');
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('wraps scheduled (cron): stamps faas timer + cron, runs the original, flushes', async () => {
    const { client, store, flush } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    let attrs: Record<string, unknown> | undefined;
    const ran = vi.fn();
    const handler = withBugsee('tok', {
      scheduled: async (_c, _env: unknown, _ctx: ExecutionContext) => {
        attrs = store.getCurrent()?.attributes;
        ran();
      },
    });
    const ctx = ctxStub();
    await handler.scheduled?.({ cron: '*/5 * * * *', scheduledTime: 1 }, {}, ctx);
    expect(ran).toHaveBeenCalledTimes(1);
    expect(attrs).toMatchObject({ 'faas.trigger': 'timer', 'faas.cron': '*/5 * * * *' });
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('wraps queue: stamps the batch size + queue name + flushes via ctx.waitUntil', async () => {
    const { client, store, flush } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    let attrs: Record<string, unknown> | undefined;
    const handler = withBugsee('tok', {
      queue: async (_b, _env: unknown, _ctx: ExecutionContext) => {
        attrs = store.getCurrent()?.attributes;
      },
    });
    const ctx = ctxStub();
    await handler.queue?.({ queue: 'jobs', messages: [{}, {}] }, {}, ctx);
    expect(attrs).toMatchObject({
      'faas.trigger': 'pubsub',
      'messaging.destination.name': 'jobs',
      'messaging.batch.message_count': 2,
    });
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1); // upload survives the freeze on the non-fetch path too
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('wraps email: stamps the email marker (NO addresses, PII-safe) + flushes via ctx.waitUntil', async () => {
    const { client, store, flush } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    let attrs: Record<string, unknown> | undefined;
    const handler = withBugsee('tok', {
      email: async (_m, _env: unknown, _ctx: ExecutionContext) => {
        attrs = store.getCurrent()?.attributes;
      },
    });
    const ctx = ctxStub();
    await handler.email?.({ from: 'a@b.co', to: 'd@e.fo' }, {}, ctx);
    expect(attrs).toEqual({ 'faas.trigger': 'other', 'cloudflare.handler': 'email' });
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('wraps tail: stamps the forwarded-event count + flushes via ctx.waitUntil', async () => {
    const { client, store, flush } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    let attrs: Record<string, unknown> | undefined;
    const handler = withBugsee('tok', {
      tail: async (_e, _env: unknown, _ctx: ExecutionContext) => {
        attrs = store.getCurrent()?.attributes;
      },
    });
    const ctx = ctxStub();
    await handler.tail?.([{}, {}, {}], {}, ctx);
    expect(attrs).toMatchObject({ 'cloudflare.handler': 'tail', 'cloudflare.tail.event_count': 3 });
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('captures + RETHROWS a thrown handler error (mechanism uncaught)', async () => {
    const { client, logException } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const boom = new Error('cron boom');
    const handler = withBugsee('tok', {
      scheduled: (_c: ScheduledController, _env: unknown, _ctx: ExecutionContext) => {
        throw boom;
      },
    });
    await expect(
      handler.scheduled?.({ cron: '* * * * *', scheduledTime: 1 }, {}, ctxStub()),
    ).rejects.toBe(boom);
    expect(logException).toHaveBeenCalledWith(boom, {
      mechanism: 'uncaught',
      detected: true,
      unhandled: true,
      callSiteStack: expect.any(String),
    });
  });

  it('launches the client LAZILY and ONCE (per-isolate) across multiple invocations', async () => {
    const { client } = fakeClient();
    const launchSpy = vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const handler = withBugsee('tok', {
      fetch: async (_req: Request, _env: unknown, _ctx: ExecutionContext) => new Response('ok'),
    });
    expect(launchSpy).not.toHaveBeenCalled(); // not launched until the first invocation
    await handler.fetch?.(new Request('https://x.test/'), {}, ctxStub());
    await handler.fetch?.(new Request('https://x.test/'), {}, ctxStub());
    expect(launchSpy).toHaveBeenCalledTimes(1); // launched once, cached
  });

  it('resolves the app token from the env CALLBACK (token is a Worker secret)', async () => {
    const { client } = fakeClient();
    const launchSpy = vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const handler = withBugsee((env: unknown) => (env as { TOKEN: string }).TOKEN, {
      fetch: async (_req: Request, _env: unknown, _ctx: ExecutionContext) => new Response('ok'),
    });
    await handler.fetch?.(new Request('https://x.test/'), { TOKEN: 'secret-from-env' }, ctxStub());
    expect(launchSpy).toHaveBeenCalledWith('secret-from-env', {});
  });

  it('passes an options object through to launch (appToken split out)', async () => {
    const { client } = fakeClient();
    const launchSpy = vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const handler = withBugsee(
      { appToken: 'tok', endpoint: 'https://collector.test', captureNetwork: false },
      { fetch: async (_req: Request, _env: unknown, _ctx: ExecutionContext) => new Response('ok') },
    );
    await handler.fetch?.(new Request('https://x.test/'), {}, ctxStub());
    expect(launchSpy).toHaveBeenCalledWith('tok', {
      endpoint: 'https://collector.test',
      captureNetwork: false,
    });
  });

  it('instruments a WorkerEntrypoint CLASS: wraps fetch (http+cf) via the constructor ctx', async () => {
    const { client, store, flush } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    let attrs: Record<string, unknown> | undefined;
    class MyEntrypoint {
      constructor(
        public ctx: unknown,
        public env: unknown,
      ) {}
      async fetch(_request: Request): Promise<Response> {
        attrs = store.getCurrent()?.attributes;
        return new Response('entry-ok');
      }
    }
    const Instrumented = withBugsee('tok', MyEntrypoint);
    const request = new Request('https://x.test/rpc');
    Object.defineProperty(request, 'cf', { value: { country: 'GB' }, configurable: true });
    const ctx = ctxStub();
    const res = await new Instrumented(ctx, {}).fetch(request);
    expect(await res.text()).toBe('entry-ok');
    expect(attrs).toMatchObject({ 'http.url': '/rpc', 'cf.country': 'GB' });
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('instruments all WorkerEntrypoint handler methods (scheduled/queue/email/tail) with their faas attrs', async () => {
    const { client, store } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const seen: Record<string, Record<string, unknown> | undefined> = {};
    class MyEntrypoint {
      constructor(
        public ctx: unknown,
        public env: unknown,
      ) {}
      async scheduled(_c: ScheduledController): Promise<void> {
        seen.scheduled = store.getCurrent()?.attributes;
      }
      async queue(_b: MessageBatch): Promise<void> {
        seen.queue = store.getCurrent()?.attributes;
      }
      async email(_m: { from: string; to: string }): Promise<void> {
        seen.email = store.getCurrent()?.attributes;
      }
      async tail(_e: ReadonlyArray<unknown>): Promise<void> {
        seen.tail = store.getCurrent()?.attributes;
      }
    }
    const Instrumented = withBugsee('tok', MyEntrypoint);
    const entry = new Instrumented(ctxStub(), {});
    await entry.scheduled({ cron: '* * * * *', scheduledTime: 1 });
    await entry.queue({ queue: 'q', messages: [{}] });
    await entry.email({ from: 'a@b.co', to: 'c@d.eo' });
    await entry.tail([{}, {}]);
    expect(seen.scheduled).toMatchObject({ 'faas.trigger': 'timer', 'faas.cron': '* * * * *' });
    expect(seen.queue).toMatchObject({
      'faas.trigger': 'pubsub',
      'messaging.batch.message_count': 1,
    });
    expect(seen.email).toEqual({ 'faas.trigger': 'other', 'cloudflare.handler': 'email' });
    expect(seen.tail).toMatchObject({
      'cloudflare.handler': 'tail',
      'cloudflare.tail.event_count': 2,
    });
  });

  it('instruments a WorkerEntrypoint RPC method when opted in (rpc.method attr)', async () => {
    const { client, store } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    let attrs: Record<string, unknown> | undefined;
    class MyEntrypoint {
      constructor(
        public ctx: unknown,
        public env: unknown,
      ) {}
      async add(a: number, b: number): Promise<number> {
        attrs = store.getCurrent()?.attributes;
        return a + b;
      }
    }
    const Instrumented = withBugsee('tok', MyEntrypoint, { instrumentRpcMethods: true });
    expect(await new Instrumented(ctxStub(), {}).add(2, 3)).toBe(5); // non-Response RPC return preserved
    expect(attrs).toEqual({ 'cloudflare.handler': 'rpc', 'rpc.method': 'add' });
  });

  it('leaves an absent FETCH absent — a cron-only Worker must not gain a fetch handler', async () => {
    // `export default { scheduled }` is a real, common Worker shape. Adding a `fetch` key would both
    // advertise a fetch handler the Worker does not have and blow up with a TypeError when workerd calls it.
    const { client } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const ran = vi.fn();
    const wrapped = withBugsee('tok', {
      scheduled: async (_c: ScheduledController, _env: unknown, _ctx: ExecutionContext) => {
        ran();
      },
    });
    expect('fetch' in wrapped).toBe(false); // the key is ABSENT, not present-as-undefined
    expect(Object.keys(wrapped)).toEqual(['scheduled']);
    await wrapped.scheduled?.({ cron: '* * * * *', scheduledTime: 1 }, {}, ctxStub());
    expect(ran).toHaveBeenCalledTimes(1); // …and the handler it DOES export still works
  });

  it('carries every OTHER property of the handler object through untouched', async () => {
    // A module Worker's default export is not limited to the five methods we wrap: Cloudflare keeps adding
    // handler types (and users hang their own helpers off it). Rebuilding the object from scratch instead of
    // spreading it would silently DELETE them from the deployed Worker.
    const { client } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    const passthrough = async (): Promise<string> => 'kept';
    const original = {
      fetch: async (_req: Request, _env: unknown, _ctx: ExecutionContext) => new Response('ok'),
      tailStream: passthrough, // a handler type this SDK does not know about
      helper: 42,
    } as unknown as ExportedHandler;
    const wrapped = withBugsee('tok', original) as unknown as {
      tailStream?: () => Promise<string>;
      helper?: number;
    };
    expect(wrapped.tailStream).toBe(passthrough); // same reference — forwarded, not re-created
    expect(await wrapped.tailStream?.()).toBe('kept');
    expect(wrapped.helper).toBe(42);
  });

  it('does NOT instrument arbitrary RPC methods of an entrypoint class when no options are passed', async () => {
    // The 3rd argument defaults to `{}`, so `instrumentRpcMethods` resolves through `?? false`. Defaulting
    // the other way would wrap every method of every WorkerEntrypoint without the documented opt-in.
    const { client, store } = fakeClient();
    vi.spyOn(cfLaunch, 'launch').mockReturnValue(client);
    let sawContext = true;
    class MyEntrypoint {
      constructor(
        public ctx: unknown,
        public env: unknown,
      ) {}
      async fetch(_request: Request): Promise<Response> {
        return new Response('ok');
      }
      async add(a: number, b: number): Promise<number> {
        sawContext = store.getCurrent() !== undefined;
        return a + b;
      }
    }
    const Instrumented = withBugsee('tok', MyEntrypoint); // no options argument at all
    expect(await new Instrumented(ctxStub(), {}).add(2, 3)).toBe(5);
    expect(sawContext).toBe(false); // ran raw — no Bugsee context was opened around it
    expect(Object.hasOwn(Instrumented.prototype as object, 'add')).toBe(false);
  });

  it('leaves absent handler methods absent and does not mutate the original handler', () => {
    const original: ExportedHandler = {
      fetch: async (_req: Request, _env: unknown, _ctx: ExecutionContext) => new Response('ok'),
    };
    const wrapped = withBugsee('tok', original);
    expect(wrapped.scheduled).toBeUndefined(); // not added
    expect(wrapped.queue).toBeUndefined();
    expect(wrapped.email).toBeUndefined();
    expect(wrapped.tail).toBeUndefined();
    expect(wrapped).not.toBe(original); // a new object
    expect(wrapped.fetch).not.toBe(original.fetch); // fetch was wrapped, original untouched
  });
});
