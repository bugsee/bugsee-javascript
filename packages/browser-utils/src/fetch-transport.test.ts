import { createBlobSink, createMemoryBody } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createFetchTransport,
  type FetchLike,
  fetchTransport,
  realmDeparted,
} from './fetch-transport';

// Injection-first: every edge is reached through a fake `fetch` (no network, no DOM env). A fake
// returns a real `Response` (available as a Node global) so header/body decoding runs for real.
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('createFetchTransport', () => {
  it('performs a GET (default method) and returns status, headers and the body bytes', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fake: FetchLike = (url, init) => {
      seenUrl = url;
      seenInit = init;
      return Promise.resolve(new Response('hello', { status: 200, headers: { 'X-Demo': 'yes' } }));
    };
    const out = await createFetchTransport(fake)('https://x.test/path');
    expect(seenUrl).toBe('https://x.test/path');
    expect(seenInit?.method).toBe('GET');
    expect(out.status).toBe(200);
    expect(out.headers['x-demo']).toBe('yes'); // Headers lowercases keys.
    expect(text(out.body)).toBe('hello');
  });

  it('sends the method and a string request body', async () => {
    let seenInit: RequestInit | undefined;
    const fake: FetchLike = (_url, init) => {
      seenInit = init;
      return Promise.resolve(new Response('ok'));
    };
    await createFetchTransport(fake)('https://x.test', { method: 'POST', body: '{"a":1}' });
    expect(seenInit?.method).toBe('POST');
    expect(seenInit?.body).toBe('{"a":1}');
  });

  it('passes a Uint8Array body verbatim', async () => {
    let seenBody: BodyInit | null | undefined;
    const bytes = new Uint8Array([1, 2, 3]);
    const fake: FetchLike = (_url, init) => {
      seenBody = init?.body;
      return Promise.resolve(new Response());
    };
    await createFetchTransport(fake)('https://x.test', { method: 'PUT', body: bytes });
    expect(seenBody).toBe(bytes); // the exact reference, not a copy
  });

  it('forwards caller headers', async () => {
    let seenHeaders: HeadersInit | undefined;
    const fake: FetchLike = (_url, init) => {
      seenHeaders = init?.headers;
      return Promise.resolve(new Response());
    };
    await createFetchTransport(fake)('https://x.test', { headers: { 'X-App-Token': 'tok123' } });
    expect(seenHeaders).toEqual({ 'X-App-Token': 'tok123' });
  });

  it('never sends Content-Length (any casing): the runtime derives it from the body', async () => {
    // A forbidden request header in the fetch spec. Browsers silently drop it, but a host that enforces
    // the body/header agreement (Next.js edge sandbox over undici) rejects the request outright
    // ("invalid content-length header"), which lost every edge signed-PUT bundle upload (#258).
    let seenHeaders: HeadersInit | undefined;
    const fake: FetchLike = (_url, init) => {
      seenHeaders = init?.headers;
      return Promise.resolve(new Response());
    };
    await createFetchTransport(fake)('https://x.test', {
      method: 'PUT',
      headers: {
        'Content-Length': '3',
        'content-length': '3',
        fileName: 'a.zip',
        'X-Keep': '1',
        'Content-Type': 'application/zip',
      },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(seenHeaders).toEqual({
      fileName: 'a.zip',
      'X-Keep': '1',
      'Content-Type': 'application/zip',
    });
  });

  it('lowercases response header keys', async () => {
    const fake: FetchLike = () =>
      Promise.resolve(new Response('', { headers: { 'Content-Type': 'application/json' } }));
    const out = await createFetchTransport(fake)('https://x.test');
    expect(out.headers['content-type']).toBe('application/json');
  });

  it('returns a non-2xx status without rejecting', async () => {
    const fake: FetchLike = () => Promise.resolve(new Response('nope', { status: 404 }));
    const out = await createFetchTransport(fake)('https://x.test');
    expect(out.status).toBe(404);
    expect(text(out.body)).toBe('nope');
  });

  it('returns an empty Uint8Array for an empty body', async () => {
    const fake: FetchLike = () => Promise.resolve(new Response(null, { status: 204 }));
    const out = await createFetchTransport(fake)('https://x.test');
    expect(out.body).toBeInstanceOf(Uint8Array);
    expect(out.body.length).toBe(0);
  });

  it('rejects (without rewriting the error) when the network fails', async () => {
    const boom = new Error('network down');
    const fake: FetchLike = () => Promise.reject(boom);
    await expect(createFetchTransport(fake)('https://x.test')).rejects.toThrow('network down');
  });

  it('rejects with a timed-out error when the request exceeds timeoutMs', async () => {
    vi.useFakeTimers();
    // A fetch that never resolves on its own; it only rejects when the abort signal fires.
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const promise = createFetchTransport(hanging)('https://slow.test', { timeoutMs: 50 });
    const assertion = expect(promise).rejects.toThrow(/timed out after 50ms/);
    await vi.advanceTimersByTimeAsync(50);
    await assertion;
  });

  it('does not fire the timeout for a request that completes in time', async () => {
    vi.useFakeTimers();
    const fake: FetchLike = () => Promise.resolve(new Response('done'));
    const out = await createFetchTransport(fake)('https://x.test', { timeoutMs: 1000 });
    expect(text(out.body)).toBe('done');
    // The deadline timer was cleared on success (no leaked pending timer).
    expect(vi.getTimerCount()).toBe(0);
    // Advancing past the deadline must NOT produce a late rejection.
    await vi.advanceTimersByTimeAsync(2000);
    expect(out.status).toBe(200);
  });
});

describe('createFetchTransport — BundleBody', () => {
  const capture = () => {
    let seenInit: RequestInit | undefined;
    const fake: FetchLike = (_url, init) => {
      seenInit = init;
      return Promise.resolve(new Response('ok'));
    };
    return { fake, init: () => seenInit };
  };

  it('declares that it accepts a BundleBody', () => {
    expect(createFetchTransport(capture().fake).acceptsBundleBody).toBe(true);
  });

  it('sends a Blob-backed body as its Blob, without reading it into memory', async () => {
    const { fake, init } = capture();
    const sink = createBlobSink();
    const writer = await (sink as NonNullable<typeof sink>).open();
    writer.write(new Uint8Array([1, 2, 3]));
    const body = await writer.finish();
    const bytes = vi.spyOn(body, 'bytes');
    await createFetchTransport(fake)('https://x.test', { method: 'PUT', body });
    expect(init()?.body).toBeInstanceOf(Blob);
    expect((init()?.body as Blob).size).toBe(3);
    expect(bytes).not.toHaveBeenCalled();
  });

  it('sends an in-memory body as its bytes', async () => {
    const { fake, init } = capture();
    const body = createMemoryBody([new Uint8Array([1]), new Uint8Array([2, 3])]);
    await createFetchTransport(fake)('https://x.test', { method: 'PUT', body });
    expect(Array.from(init()?.body as Uint8Array)).toEqual([1, 2, 3]);
  });

  it('materializes any other body once, as bytes', async () => {
    const { fake, init } = capture();
    const base = createMemoryBody([new Uint8Array([7, 8])]);
    const body = { ...base, peek: () => undefined };
    await createFetchTransport(fake)('https://x.test', { method: 'PUT', body });
    expect(Array.from(init()?.body as Uint8Array)).toEqual([7, 8]);
  });
});

describe('fetchTransport (default, over globalThis.fetch)', () => {
  it('delegates to globalThis.fetch when no fetch is injected', async () => {
    const globalFetch = vi.fn(() => Promise.resolve(new Response('global')));
    vi.stubGlobal('fetch', globalFetch);
    const out = await fetchTransport('https://x.test');
    expect(globalFetch).toHaveBeenCalledTimes(1);
    expect(text(out.body)).toBe('global');
  });
});

// Round 20, item 7 (WebKit, measured): a page that left with an upload in flight does not stop. WebKit runs the departed realm's
// pending continuations, and through the WindowProxy its `globalThis.setTimeout` and `globalThis.fetch` are the NEXT page's: the
// pipeline's retry fired ~9 s later inside the next page and uploaded the incident that page had already recovered (2 uploads in up
// to 12 of 16 runs). In the departed realm its own `document` is no longer the one `globalThis` shows; such a realm sends nothing.
//
// Round 22, item 3: only a REAL window realm can depart. A server / edge app that assigns or replaces `globalThis.document` (a linkedom /
// domino / happy-dom shim, per render) had every upload refused, silently. A window realm's own document is a `Document` of that realm
// whose `defaultView` IS its global (the WindowProxy): a shim's `defaultView` is the shim's own window object, never the host global.

/** A window realm as a browser builds it: a `Document` constructor, and a document whose `defaultView` is the global itself. */
function windowRealm() {
  class Document {}
  const scope: { Document?: unknown; document?: unknown } = { Document };
  const own = Object.assign(new Document(), { defaultView: scope });
  scope.document = own;
  return { scope, own, Document };
}

describe('realmDeparted', () => {
  it('a window realm: false while the window shows its document, true once it shows another (the departed page)', () => {
    const { scope, own, Document } = windowRealm();
    const departed = realmDeparted(own, scope);
    expect(departed()).toBe(false);
    scope.document = Object.assign(new Document(), { defaultView: scope }); // the next page
    expect(departed()).toBe(true);
    expect(departed()).toBe(true); // asked every time, not once
    scope.document = own;
    expect(departed()).toBe(false);
  });

  // Round 23, item 4: a page that has left answers `defaultView === null` (a real browser does). The window-document decision is
  // therefore taken ONCE, when `realmDeparted` is called (while the page shows): taken per request, or late (at the first request), it
  // reads the departed document's null `defaultView` and the refusal never engages.
  it('decides ONCE, at the call: a document whose `defaultView` turns null when the page leaves still departs', () => {
    class Document {}
    const scope: { Document?: unknown; document?: unknown } = { Document };
    let showing = true;
    const own = Object.defineProperty(new Document(), 'defaultView', {
      get: () => (showing ? scope : null),
    });
    scope.document = own;
    const departed = realmDeparted(own, scope);
    // The page leaves BEFORE the first request: the first ask already answers true.
    showing = false;
    scope.document = Object.assign(new Document(), { defaultView: scope });
    expect(departed()).toBe(true);
    expect(departed()).toBe(true);
  });

  it('reads `defaultView` BEFORE `instanceof`: a document that is not the global’s own never reaches `Symbol.hasInstance`', () => {
    const hasInstance = vi.fn(() => true);
    const Document = Object.defineProperty(function Document() {}, Symbol.hasInstance, {
      value: hasInstance,
    });
    const scope: { Document?: unknown; document?: unknown } = { Document };
    scope.document = { defaultView: {} }; // a shim's window, not the global
    const departed = realmDeparted(scope.document, scope);
    scope.document = {};
    expect(departed()).toBe(false);
    expect(hasInstance).not.toHaveBeenCalled();
    // ...and it IS consulted for a document whose `defaultView` is the global (the spy is live)
    const own = { defaultView: scope };
    scope.document = own;
    const real = realmDeparted(own, scope);
    expect(hasInstance).toHaveBeenCalledTimes(1);
    scope.document = {};
    expect(real()).toBe(true);
  });

  it('a realm without a document at load (a worker, node, an edge isolate) never departs, even when one is assigned later', () => {
    const { scope } = windowRealm();
    expect(realmDeparted(undefined, scope)()).toBe(false);
    expect(realmDeparted()()).toBe(false); // the defaults: no document here
  });

  it('a DOM shim assigned before load and replaced per render (linkedom / domino style) never departs', () => {
    const scope: { document?: unknown } = { document: { shim: 1 } };
    const departed = realmDeparted(scope.document, scope);
    scope.document = { shim: 2 };
    expect(departed()).toBe(false);
    scope.document = undefined;
    expect(departed()).toBe(false);
  });

  it('a jsdom-style shim (its `Document` registered globally, `instanceof` passes) never departs: its `defaultView` is its own window', () => {
    class Document {}
    const shimWindow = {};
    const scope: { Document?: unknown; document?: unknown } = { Document };
    scope.document = Object.assign(new Document(), { defaultView: shimWindow });
    const departed = realmDeparted(scope.document, scope);
    scope.document = Object.assign(new Document(), { defaultView: shimWindow });
    expect(departed()).toBe(false);
  });

  // Measured (happy-dom 21.0.4, Node and Bun): after GlobalRegistrator.register(), `document.defaultView === globalThis` is TRUE and
  // only `instanceof` rejects it (its document's `Document` is the shim window's own class). Dropping the `instanceof` fails this.
  it('a happy-dom shim (`defaultView` IS the global, its document of the shim window’s own `Document` class) never departs', () => {
    class Document {}
    class ShimDocument {}
    const scope: { Document?: unknown; document?: unknown } = { Document };
    scope.document = Object.assign(new ShimDocument(), { defaultView: scope });
    const departed = realmDeparted(scope.document, scope);
    scope.document = {};
    expect(departed()).toBe(false);
    // ...nor one without a `Document` constructor at all
    const bare: { document?: unknown } = {};
    bare.document = { defaultView: bare };
    const bareDeparted = realmDeparted(bare.document, bare);
    bare.document = {};
    expect(bareDeparted()).toBe(false);
  });

  it('a document that cannot be read (a throwing getter, a hostile `instanceof`) never departs, and does not throw', () => {
    const { scope, Document } = windowRealm();
    const throwing = Object.defineProperty(new Document(), 'defaultView', {
      get() {
        throw new Error('revoked');
      },
    });
    expect(() => realmDeparted(throwing, scope)).not.toThrow();
    const departed = realmDeparted(throwing, scope);
    scope.document = {};
    expect(departed()).toBe(false);
    const hostile = {
      Document: {
        [Symbol.hasInstance]: () => {
          throw new Error('hostile');
        },
      },
      document: {},
    };
    expect(realmDeparted(hostile.document, hostile)()).toBe(false);
  });

  it('by default: this realm’s document at the call, against `globalThis.document`, only when it is the global’s own', () => {
    class Document {}
    vi.stubGlobal('Document', Document);
    vi.stubGlobal('document', Object.assign(new Document(), { defaultView: globalThis }));
    try {
      const departed = realmDeparted();
      expect(departed()).toBe(false);
      vi.stubGlobal('document', Object.assign(new Document(), { defaultView: globalThis }));
      expect(departed()).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('by default: a shim document present at the call never departs', () => {
    vi.stubGlobal('document', { shim: 1 });
    try {
      const departed = realmDeparted();
      vi.stubGlobal('document', { shim: 2 });
      expect(departed()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('by default: a `document` global whose getter throws is read as none (never departs, never throws)', () => {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      get() {
        throw new Error('no document here');
      },
    });
    try {
      expect(realmDeparted()()).toBe(false);
    } finally {
      delete (globalThis as { document?: unknown }).document;
    }
  });
});

describe('createFetchTransport — a page that has left', () => {
  it('refuses every request of a departed realm, without calling fetch (a retryable failure: the next page recovers it)', async () => {
    const fake = vi.fn<FetchLike>(() => Promise.resolve(new Response('ok')));
    let left = false;
    const transport = createFetchTransport(fake, { departed: () => left });
    expect((await transport('https://x.test/a')).status).toBe(200);
    left = true;
    await expect(transport('https://x.test/v2/issues', { method: 'POST' })).rejects.toThrow(
      'Bugsee: the page that made this request has left; it is not sent (the next page recovers its report)',
    );
    expect(fake).toHaveBeenCalledTimes(1);
  });

  it('by default it watches this realm’s document', async () => {
    const fake = vi.fn<FetchLike>(() => Promise.resolve(new Response('ok')));
    class Document {}
    vi.stubGlobal('Document', Document);
    vi.stubGlobal('document', Object.assign(new Document(), { defaultView: globalThis }));
    try {
      const transport = createFetchTransport(fake);
      expect((await transport('https://x.test')).status).toBe(200);
      vi.stubGlobal('document', Object.assign(new Document(), { defaultView: globalThis }));
      await expect(transport('https://x.test')).rejects.toThrow('has left');
      expect(fake).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('by default a server / edge DOM shim, assigned before the transport and replaced per render, never stops a request', async () => {
    const fake = vi.fn<FetchLike>(() => Promise.resolve(new Response('ok')));
    const onError = vi.fn();
    vi.stubGlobal('document', { shim: 1 });
    try {
      const transport = createFetchTransport(fake, { onError });
      vi.stubGlobal('document', { shim: 2 });
      expect((await transport('https://x.test/1')).status).toBe(200);
      vi.stubGlobal('document', undefined);
      expect((await transport('https://x.test/2')).status).toBe(200);
      expect(fake).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('by default a shim assigned only AFTER the transport was built never stops a request', async () => {
    const fake = vi.fn<FetchLike>(() => Promise.resolve(new Response('ok')));
    const transport = createFetchTransport(fake);
    vi.stubGlobal('document', { shim: 1 });
    try {
      expect((await transport('https://x.test')).status).toBe(200);
      expect(fake).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('the shared default `fetchTransport` (built at module load, no document then) never refuses: a shim swapped in later', async () => {
    const globalFetch = vi.fn(() => Promise.resolve(new Response('global')));
    vi.stubGlobal('fetch', globalFetch);
    vi.stubGlobal('document', { shim: 1 });
    try {
      vi.stubGlobal('document', { shim: 2 });
      expect((await fetchTransport('https://x.test')).status).toBe(200);
      expect(globalFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a refusal is never silent: `onError` is told ONCE per transport, with the refusal itself', async () => {
    const fake = vi.fn<FetchLike>(() => Promise.resolve(new Response('ok')));
    const onError = vi.fn();
    let left = false;
    const transport = createFetchTransport(fake, { departed: () => left, onError });
    await transport('https://x.test');
    expect(onError).not.toHaveBeenCalled(); // a request that is sent tells nothing
    left = true;
    const first = await transport('https://x.test').catch((error: unknown) => error);
    const second = await transport('https://x.test').catch((error: unknown) => error);
    expect(first).toBeInstanceOf(Error);
    expect((first as Error).message).toContain('has left');
    expect((second as Error).message).toContain('has left');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(first);
    // another transport tells its own
    const other = vi.fn();
    const transport2 = createFetchTransport(fake, { departed: () => true, onError: other });
    await expect(transport2('https://x.test')).rejects.toThrow('has left');
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('a throwing or rejecting `onError` changes nothing: the request is still refused with the refusal', async () => {
    const fake = vi.fn<FetchLike>(() => Promise.resolve(new Response('ok')));
    const throwing = createFetchTransport(fake, {
      departed: () => true,
      onError: () => {
        throw new Error('sink threw');
      },
    });
    await expect(throwing('https://x.test')).rejects.toThrow('has left');
    // A rejection it leaves unhandled would fail this run (vitest reports unhandled rejections as errors).
    const rejecting = createFetchTransport(fake, {
      departed: () => true,
      onError: () => Promise.reject(new Error('sink rejected')),
    });
    await expect(rejecting('https://x.test')).rejects.toThrow('has left');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake).not.toHaveBeenCalled();
  });
});
