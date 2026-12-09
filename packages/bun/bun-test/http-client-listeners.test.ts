// Runs under the REAL Bun runtime (`bun test`, the package's `test:e2e`). Round 23: the node:http client interceptor decided "does
// the application listen?" from a listener count read INSIDE its own listener. An application listener added with
// `prependOnceListener` had already run and removed itself, so the SDK DRAINED a response the application was reading (100,000 bytes
// arrived as 0 on Bun as on Node) and RE-RAISED an error the application had handled. It now observes the request's own `emit` and
// adds no listener, so Bun's node:http decides both exactly as it does uninstrumented.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import http, { type ClientRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { createNodeHttpInterceptor } from '@bugsee/node';

const BODY = Buffer.from(Array.from({ length: 100_000 }, (_, i) => (i * 31 + 7) % 256));
let server: Server;
let origin: string;
const interceptor = createNodeHttpInterceptor();
const events: Array<{ type?: string; override?: boolean; customError?: string }> = [];

beforeAll(async () => {
  server = http.createServer((_req, res) => res.end(BODY));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  interceptor.onAny((_stage, event) => events.push(event as (typeof events)[number]));
});
afterAll(async () => {
  interceptor.removeAllListeners();
  interceptor.stop();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const readAll = (res: IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
  });

type Subscribe = (req: ClientRequest, listener: (res: IncomingMessage) => void) => void;
const subscriptions: Array<[string, Subscribe]> = [
  ['prependOnceListener', (req, l) => req.prependOnceListener('response', l)],
  ['prependListener', (req, l) => req.prependListener('response', l)],
  ['on', (req, l) => req.on('response', l)],
  ['once', (req, l) => req.once('response', l)],
];
for (const [label, subscribe] of subscriptions) {
  test(`a response listener added with ${label} gets the body byte-identical`, async () => {
    const req = http.request(`${origin}/x`);
    const body = new Promise<Buffer>((resolve, reject) => {
      subscribe(req, (res) => readAll(res).then(resolve, reject));
      req.on('error', reject);
    });
    req.end();
    expect((await body).equals(BODY)).toBe(true);
  });
}

test('a consumer that starts reading later still gets the whole body', async () => {
  const body = await new Promise<Buffer>((resolve, reject) => {
    http.get(`${origin}/x`, (res) => setTimeout(() => readAll(res).then(resolve, reject), 50));
  });
  expect(body.equals(BODY)).toBe(true);
});

test('fire-and-forget responses are still drained: a one-socket agent is not starved', async () => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const port = new URL(origin).port;
  try {
    for (let i = 0; i < 3; i++) http.get({ host: '127.0.0.1', port, path: '/x', agent });
    const body = await new Promise<Buffer | 'starved'>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/x', agent }, (res) =>
        readAll(res).then(resolve, reject),
      );
      setTimeout(() => resolve('starved'), 3000);
    });
    expect(body).not.toBe('starved');
    expect((body as Buffer).equals(BODY)).toBe(true);
  } finally {
    agent.destroy();
  }
});

test("emit('response') returns false with no application listener (as uninstrumented), true with one", async () => {
  const observe = (req: ClientRequest): Promise<boolean> =>
    new Promise((resolve) => {
      const own = req.emit.bind(req);
      req.emit = ((event: string, ...args: unknown[]) => {
        const returned = own(event, ...args);
        if (event === 'response') resolve(returned);
        return returned;
      }) as typeof req.emit;
    });
  const alone = http.request(`${origin}/x`);
  const aloneReturned = observe(alone);
  alone.end();
  expect(await aloneReturned).toBe(false);
  const listened = http.request(`${origin}/x`);
  const listenedReturned = observe(listened);
  listened.on('response', (res) => res.resume());
  listened.end();
  expect(await listenedReturned).toBe(true);
});

const errorSubscriptions: Array<[string, (req: ClientRequest, l: (e: unknown) => void) => void]> = [
  ['prependOnceListener', (req, l) => req.prependOnceListener('error', l)],
  ['prependListener', (req, l) => req.prependListener('error', l)],
  ['on', (req, l) => req.on('error', l)],
  ['once', (req, l) => req.once('error', l)],
];
for (const [label, subscribe] of errorSubscriptions) {
  test(`an error the application handles with ${label} is never re-raised, and is still captured`, () => {
    const req = http.request(`${origin}/x`);
    const appSaw: unknown[] = [];
    subscribe(req, (e) => appSaw.push(e));
    const err = new Error(`handled-${label}`);
    expect(() => req.emit('error', err)).not.toThrow();
    expect(appSaw).toEqual([err]);
    expect(events.some((e) => e.type === 'error' && e.customError === `handled-${label}`)).toBe(
      true,
    );
    req.on('error', () => {});
    req.destroy();
  });
}

test('an error nobody handles still throws the same object', () => {
  const req = http.request(`${origin}/x`);
  const err = new Error('unhandled');
  let threw: unknown;
  try {
    req.emit('error', err);
  } catch (error) {
    threw = error;
  }
  expect(threw).toBe(err);
  req.on('error', () => {});
  req.destroy();
});

// Round 24: the SDK's own `emit` (and, with body capture, `write` / `end` and the response's `push`) were own ENUMERABLE
// properties, listed by `Object.keys` and `util.inspect` where an uninstrumented request lists none.
test('Object.keys and util.inspect of a real request and its response equal an uninstrumented one', async () => {
  interceptor.stop();
  interceptor.removeAllListeners();
  const plain = http.request(`${origin}/x`, { agent: false }); // the SDK is off: node:http is unpatched
  interceptor.onAny((_stage, event) => events.push(event as (typeof events)[number]));
  interceptor.start();
  const traced = http.request(`${origin}/x`, { agent: false });
  expect(Object.hasOwn(traced, 'emit')).toBe(true); // instrumented: the comparison is not vacuous
  expect(Object.hasOwn(traced, 'write')).toBe(true);
  expect(Object.hasOwn(plain, 'emit')).toBe(false);
  expect(Object.keys(traced)).toEqual(Object.keys(plain));
  expect(inspect(traced, { depth: 2 })).toBe(inspect(plain, { depth: 2 }));
  const responseOf = (req: ClientRequest) =>
    new Promise<IncomingMessage>((resolve, reject) => {
      req.on('response', resolve);
      req.on('error', reject);
      req.end();
    });
  const [tracedRes, plainRes] = await Promise.all([responseOf(traced), responseOf(plain)]);
  expect(Object.hasOwn(tracedRes, 'push')).toBe(true);
  expect(Object.keys(tracedRes)).toEqual(Object.keys(plainRes));
  const [a, b] = await Promise.all([readAll(tracedRes), readAll(plainRes)]);
  expect(a.equals(BODY) && b.equals(BODY)).toBe(true);
});

test('the emit wrapper passes on the receiver it is called with', () => {
  const req = http.request(`${origin}/x`);
  const other = new EventEmitter();
  const seen: unknown[] = [];
  other.on('custom', function (this: unknown) {
    seen.push(this);
  });
  expect(req.emit.call(other, 'custom')).toBe(true);
  expect(seen).toEqual([other]);
  req.on('error', () => {});
  req.destroy();
});

test('a REAL connection error handled with prependOnceListener is handled, not thrown', async () => {
  const handled = await new Promise<unknown>((resolve) => {
    const req = http.get('http://127.0.0.1:1/');
    req.prependOnceListener('error', resolve);
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect((handled as { code?: unknown }).code).toBe('ECONNREFUSED');
});
