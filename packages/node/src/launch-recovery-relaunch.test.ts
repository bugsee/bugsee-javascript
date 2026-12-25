import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HttpRequestOptions, HttpResponse, HttpTransport } from '@bugsee/core';
import { strFromU8, unzipSync } from '@bugsee/util';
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
    .reduce((sum, name) => sum + readdirSync(join(dataDir, name, 'pending')).length, 0);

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
