import 'fake-indexeddb/auto';
import type { WindowEvents } from '@bugsee/browser';
import type { HttpRequestOptions, HttpTransport, Scheduler } from '@bugsee/core';
import { strFromU8, unzipSync } from '@bugsee/util';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withBugseeEvent } from './event';
import { launch } from './launch';

// One error thrown inside a `withBugseeEvent` handler is ONE report. The wrapper captures it with
// `logException` and rethrows it so the platform still sees the failure; the rethrow then reaches the
// worker scope's global `error` detector with the SAME object. Before the fix that detector filed it again
// as a crash, and since the report type is part of the grouping signature, one failure became two issues.

beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));

const jsonBody = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));

function uploadTransport() {
  return vi.fn<HttpTransport>(async (url: string) => {
    if (url.endsWith('/v2/sessions')) {
      return { status: 200, headers: {}, body: jsonBody({ access_token: 'access' }) };
    }
    if (url.endsWith('/v2/issues')) {
      return {
        status: 200,
        headers: {},
        body: jsonBody({ endpoint: 'https://s3.test/put', issueId: 'i1', recordingId: 'r1' }),
      };
    }
    return { status: 200, headers: {}, body: new Uint8Array() };
  });
}

const inertScheduler: Scheduler = {
  setInterval: () => 0 as unknown as ReturnType<Scheduler['setInterval']>,
  clearInterval: () => {},
};

function fakeScope() {
  const listeners = new Map<string, (event: Event) => void>();
  const scope: WindowEvents = {
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type) => listeners.delete(type),
  };
  return { scope, emit: (type: string, event: unknown) => listeners.get(type)?.(event as Event) };
}

/** The `crash.json` `handled` flag of every uploaded bundle. */
const handledFlags = (transport: ReturnType<typeof uploadTransport>): boolean[] =>
  transport.mock.calls
    .filter(([url]) => url === 'https://s3.test/put')
    .map(([, options]) => {
      const files = unzipSync((options as HttpRequestOptions).body as Uint8Array);
      return (JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as { handled: boolean })
        .handled;
    });

const issues = (transport: ReturnType<typeof uploadTransport>) =>
  transport.mock.calls
    .filter(([url]) => url.endsWith('/v2/issues'))
    .map(
      ([, options]) =>
        JSON.parse((options as HttpRequestOptions).body as string) as {
          summary?: string;
          source?: { type?: string; mechanism?: string };
        },
    );

const clients: ReturnType<typeof launch>[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  vi.unstubAllGlobals();
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

function setup(extra: { detectCrashes?: boolean } = {}) {
  const transport = uploadTransport();
  const s = fakeScope();
  const client = launch('tok', {
    transport,
    scheduler: inertScheduler,
    captureNetwork: false,
    globalScope: s.scope,
    ...extra,
  });
  clients.push(client);
  const waited: Promise<unknown>[] = [];
  const event = { waitUntil: (p: Promise<unknown>) => void waited.push(p) };
  return { client, transport, s, event, settle: () => Promise.all(waited) };
}

describe('withBugseeEvent + the worker global error detector', () => {
  it('a throwing handler is reported once, not again by the rethrow', async () => {
    const { client, transport, s, event, settle } = setup();
    const boom = new Error('sw fetch handler boom');
    expect(() =>
      withBugseeEvent(client, () => {
        throw boom;
      })(event),
    ).toThrow(boom);
    s.emit('error', { error: boom, message: `Uncaught Error: ${boom.message}`, filename: 'sw.js' });
    await settle();
    await client.flush();
    expect(issues(transport).map((issue) => [issue.summary, issue.source])).toEqual([
      ['sw fetch handler boom', { type: 'error', mechanism: 'uncaught' }],
    ]);
    expect(handledFlags(transport)).toEqual([false]); // the wrapper's report, unhandled; the detector adds none
  });

  it('with detectCrashes: false the wrapper still files the unhandled error (the worker survives: it was never a crash)', async () => {
    const { client, transport, s, event, settle } = setup({ detectCrashes: false });
    const boom = new Error('crash detection is off');
    expect(() =>
      withBugseeEvent(client, () => {
        throw boom;
      })(event),
    ).toThrow(boom);
    s.emit('error', { error: boom, message: `Uncaught Error: ${boom.message}`, filename: 'sw.js' });
    await settle();
    await client.flush();
    expect(issues(transport).map((issue) => [issue.summary, issue.source])).toEqual([
      ['crash detection is off', { type: 'error', mechanism: 'uncaught' }],
    ]);
    expect(handledFlags(transport)).toEqual([false]); // not recovered from: unhandled, though the detector is off
  });

  it('a different error the detector meets afterwards is still its own report', async () => {
    const { client, transport, s, event, settle } = setup();
    expect(() =>
      withBugseeEvent(client, () => {
        throw new Error('handled by the wrapper');
      })(event),
    ).toThrow();
    s.emit('error', { error: new Error('an unrelated crash'), message: 'x', filename: 'sw.js' });
    await settle();
    await client.flush();
    expect(issues(transport).map((issue) => issue.summary)).toEqual([
      'handled by the wrapper',
      'an unrelated crash',
    ]);
  });
});
