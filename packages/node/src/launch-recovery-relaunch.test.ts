import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Bundle,
  createMemoryCaptureStore,
  createReportingRequest,
  type HttpRequestOptions,
  type HttpResponse,
  type HttpTransport,
  serializeBundle,
} from '@bugsee/core';
import { createNodeBundleStore, createNodeReportMarkerStore } from '@bugsee/node-utils';
import { strFromU8, strToU8, unzipSync, zipSync } from '@bugsee/util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SystemProbe } from './environment';
import { launch, type NodeRuntime } from './launch';

// One incident, several launches that are STILL offline, then one online — with the REAL fs stores, the
// REAL durable queue and the REAL dead-sibling scan, wired exactly as `launch()` wires them.
//
// The defect this pins: each offline launch's scan replayed the dead sibling's staged bundle through the
// launch's DURABLE queue, which staged a fresh copy in the recoverer's own subtree BEFORE attempting the
// upload, while the dead sibling's original stayed put because that upload never settled. Every offline
// launch therefore added one more owner of the same incident, and the first online launch delivered it once
// per copy (measured end to end: 4 deliveries for 1 incident + 3 offline relaunches).
//
// "Offline" here is an endpoint that never answers — the upload is still in flight when the process ends,
// which is what a real unreachable collector looks like to a short-lived process. Nothing a later result
// could do (retire the original on a `retained` verdict, say) is reachable from inside that window.

const probe: SystemProbe = {
  platformType: () => 'node',
  runtimeVersion: () => '20.1.2',
  osType: () => 'Linux',
  osPlatform: () => 'darwin',
  osRelease: () => '6.0',
  osArch: () => 'arm64',
  machine: () => 'x86_64',
  cpuCount: () => 8,
  totalMemory: () => 16_000,
  freeMemory: () => 4_000,
  utcOffsetMinutes: () => 0,
  locale: () => 'en-US',
};

const fakeProcess = (): NodeRuntime =>
  ({
    on() {
      return this;
    },
    off() {
      return this;
    },
    listeners: () => [],
    stderr: { write: () => {} },
    exit: () => {},
    kill: () => {},
    pid: process.pid,
  }) as unknown as NodeRuntime;

// `vi.waitFor` gives up after 1 s by default: on a heavily loaded machine a real launch (fs stores, durable queue, recovery scan) takes longer than that
// to reach these points, and the wait then failed with no defect in sight (#795). The condition is the verdict; the bound is only a hang guard.
const WAIT = { timeout: 25_000, interval: 25 };

const jsonBody = (obj: unknown): Uint8Array => new Uint8Array(Buffer.from(JSON.stringify(obj)));

/** A collector that never answers until `online` is set, then records every delivered bundle's summary. */
function switchableCollector() {
  const state = { online: false, calls: 0, delivered: [] as string[] };
  const transport: HttpTransport = async (url: string, options: HttpRequestOptions = {}) => {
    state.calls += 1;
    if (!state.online) {
      return new Promise<HttpResponse>(() => {}); // unreachable: the request never completes
    }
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
    if (url === 'https://s3.test/put') {
      const files = unzipSync(options.body as Uint8Array);
      const request = JSON.parse(strFromU8(files['request.json'] as Uint8Array)) as {
        summary: string;
      };
      state.delivered.push(request.summary);
    }
    return { status: 200, headers: {}, body: new Uint8Array() };
  };
  return { state, transport };
}

afterEach(() => {
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

/** Every staged blob under every instance subtree of `dataDir`. */
const stagedBlobs = (dataDir: string): number =>
  readdirSync(dataDir)
    .filter((name) => /^\d+-\d+-/.test(name) && existsSync(join(dataDir, name, 'pending')))
    .reduce(
      (sum, name) =>
        // published blobs only: a `.tmp` sibling is a write still in progress
        sum +
        readdirSync(join(dataDir, name, 'pending')).filter((f) => f.endsWith('.bundle')).length,
      0,
    );

/** A pid no process holds right now (`kill(pid, 0)` answers ESRCH), at or above `from`. */
const deadPid = (from: number): number => {
  for (let pid = from; ; pid += 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        return pid;
      }
    }
  }
};

describe('launch — dead-sibling recovery across offline relaunches', () => {
  it('keeps ONE owner of a recovered incident per offline relaunch, and delivers it ONCE when online', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bugsee-relaunch-'));
    const { state, transport } = switchableCollector();
    let launches = 0;
    let lastPid = 999_900;
    const start = () => {
      launches += 1;
      lastPid = deadPid(lastPid + 1);
      return launch('tok', {
        process: fakeProcess(),
        transport,
        systemProbe: probe,
        systemMetricsSampler: () => [],
        captureNetwork: false,
        captureRejectionOrigins: false,
        dataDir,
        // A DEAD pid per lifetime, so the next launch's liveness gate treats this subtree as a dead sibling.
        instanceIdentity: { pid: lastPid, threadId: 0, nonce: () => `n${launches}` },
      });
    };
    /** End a lifetime the way a process exit does: nothing in flight is awaited. */
    const die = async (client: ReturnType<typeof launch>) => {
      await client.stop(0);
      delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
    };

    // The incident: staged durably, then the upload hangs and the process dies.
    const seed = start();
    void seed.logException(new Error('the one incident'));
    await vi.waitFor(() => expect(state.calls).toBeGreaterThan(0), WAIT);
    // the upload does not wait for the write, so wait for the blob itself before the process "dies"
    await vi.waitFor(() => expect(stagedBlobs(dataDir)).toBe(1), WAIT);
    await die(seed);
    const staged = [stagedBlobs(dataDir)];

    for (let i = 0; i < 3; i += 1) {
      const before = state.calls;
      const relaunch = start();
      // The scan has reached the incident once it tries to upload it.
      await vi.waitFor(() => expect(state.calls).toBeGreaterThan(before), WAIT);
      await die(relaunch);
      staged.push(stagedBlobs(dataDir));
    }
    expect(state.delivered).toEqual([]); // offline throughout: nothing could have been delivered yet
    expect(staged).toEqual([1, 1, 1, 1]);

    state.online = true;
    const online = start();
    await vi.waitFor(() => expect(state.delivered).toEqual(['the one incident']), WAIT);
    await online.stop(); // the drain and the recovery scan both finish; nothing else is delivered
    expect(state.delivered).toEqual(['the one incident']);
    expect(stagedBlobs(dataDir)).toBe(0);
  });
});

describe('launch — staged bundles without capture recovery (#1006)', () => {
  it.each([
    ["capturedDataStore: 'memory'", () => ({ capturedDataStore: 'memory' as const })],
    [
      'an injected captureStore',
      () => ({
        captureStore: createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY }),
      }),
    ],
  ])('a later launch with %s sends what the dead one had staged', async (_label, mode) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bugsee-memory-'));
    const { state, transport } = switchableCollector();
    let launches = 0;
    let lastPid = 999_900;
    const start = () => {
      launches += 1;
      lastPid = deadPid(lastPid + 1);
      return launch('tok', {
        process: fakeProcess(),
        transport,
        systemProbe: probe,
        systemMetricsSampler: () => [],
        captureNetwork: false,
        captureRejectionOrigins: false,
        dataDir,
        ...mode(),
        instanceIdentity: { pid: lastPid, threadId: 0, nonce: () => `n${launches}` },
      });
    };

    const seed = start();
    void seed.logException(new Error('staged by the dead one'));
    await vi.waitFor(() => expect(stagedBlobs(dataDir)).toBe(1), WAIT);
    await vi.waitFor(() => expect(state.calls).toBeGreaterThan(0), WAIT);
    await seed.stop(0);
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;

    state.online = true;
    const next = start();
    await vi.waitFor(() => expect(state.delivered).toEqual(['staged by the dead one']), WAIT);
    await next.stop();
    expect(state.delivered).toEqual(['staged by the dead one']);
    expect(stagedBlobs(dataDir)).toBe(0);
  });

  /** A dead instance that left one incident to rebuild (a marker, nothing staged) and one staged bundle. */
  const seedDeadInstance = (dataDir: string): string => {
    const sub = join(dataDir, `${deadPid(999_950)}-0-dead`);
    mkdirSync(sub, { recursive: true });
    writeFileSync(
      join(sub, 'owner.json'),
      JSON.stringify({
        instanceId: 'dead',
        pid: deadPid(999_950),
        threadId: 0,
        startedAt: Date.now(),
      }),
    );
    createNodeReportMarkerStore(join(sub, 'incidents')).put({
      generation: 7,
      request: createReportingRequest({
        source: { type: 'error' },
        id: 'inc-1',
        summary: 'to rebuild',
      }),
      attributes: {},
      userIdentifier: null,
    });
    createNodeBundleStore(join(sub, 'pending')).put(
      'b1',
      serializeBundle({
        request: {
          type: 'error',
          summary: 'staged',
          severity: 3,
          source: { type: 'error', mechanism: 'programmatic' },
          created_on: '2026-01-01T00:00:00Z',
        } as unknown as Bundle['request'],
        body: new Uint8Array(zipSync({ 'request.json': strToU8('{"summary":"staged"}') })),
        fileName: 'b.zip',
      }),
    );
    return sub;
  };
  const launchOver = (
    dataDir: string,
    transport: HttpTransport,
    over: Parameters<typeof launch>[1],
  ) =>
    launch('tok', {
      process: fakeProcess(),
      transport,
      systemProbe: probe,
      systemMetricsSampler: () => [],
      captureNetwork: false,
      captureRejectionOrigins: false,
      dataDir,
      ...over,
    });

  it('a memory-mode launch sends the staged bundle and does not rebuild the incident from raw capture', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bugsee-memory-'));
    const sub = seedDeadInstance(dataDir);
    const { state, transport } = switchableCollector();
    state.online = true;
    const client = launchOver(dataDir, transport, { capturedDataStore: 'memory' });
    await vi.waitFor(() => expect(state.delivered).toEqual(['staged']), WAIT);
    await client.stop(); // waits for the recovery scan to finish
    expect(state.delivered).toEqual(['staged']);
    expect(createNodeReportMarkerStore(join(sub, 'incidents')).list()).toHaveLength(1);
  });

  it('a launch with recover: false sends neither', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'bugsee-memory-'));
    const sub = seedDeadInstance(dataDir);
    const { state, transport } = switchableCollector();
    state.online = true;
    const client = launchOver(dataDir, transport, {
      capturedDataStore: 'memory',
      recover: false,
    });
    await client.stop();
    expect(state.delivered).toEqual([]);
    expect(createNodeBundleStore(join(sub, 'pending')).list()).toEqual(['b1']);
  });
});
