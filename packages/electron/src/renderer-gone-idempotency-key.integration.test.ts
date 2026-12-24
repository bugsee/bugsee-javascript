import {
  type CrashpadSessionMarker,
  createClient,
  createMemoryChunkBackend,
  type HarvestedDump,
  nativeCrashKey,
  recoverNativeCrashes,
  type UploadPipeline,
} from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { createRendererGoneHandler } from './renderer-gone';
import { RendererIncidentProvider } from './renderer-incident-provider';

// #731: the live renderer-gone report and a later native recovery of the SAME Crashpad dump are one crash, so they send ONE
// `idempotency_key` (core `nativeCrashKey`), and the collector files one issue. This holds when claiming the dump FAILS, which is
// precisely when recovery reports the dump again.

const NAME = '0f8fad5b-d9cb-469f-a165-70867728950e.dmp';
const dump: HarvestedDump = { name: NAME, data: new Uint8Array([1, 2, 3]) };
const marker = {
  generation: 1,
  sessionId: 's1',
  dumpDir: '/dumps',
  attributes: {},
  userIdentifier: null,
} as CrashpadSessionMarker;
const environment = {
  platform: { type: 'web', version: '1' },
  runtime: { type: 'electron-main', version: '' },
  sdk: { version: '0', type: 'javascript' },
} as const;

type Sent = { request: { idempotency_key?: string }; reportId?: string };

async function liveGone(claim: () => void, found: HarvestedDump | undefined) {
  const sent: Sent[] = [];
  const enqueue = vi.fn<UploadPipeline['enqueue']>(async (bundle) => {
    sent.push(bundle as unknown as Sent);
    return { ok: true };
  });
  const onError = vi.fn();
  const client = createClient({
    uploadPipeline: { enqueue, flush: async () => true, drop: vi.fn() },
    appToken: 'tok',
    getEnvironment: () => environment,
    onError,
  });
  const provider = new RendererIncidentProvider({ onError });
  client.addDetectionProvider(provider);
  client.launch();
  let harvests = 0;
  const handler = createRendererGoneHandler({
    marker: () => marker,
    source: { harvest: () => (harvests++ === 0 || found === undefined ? [] : [found]), claim },
    submit: (incident) => provider.submitGone(incident),
    sleep: () => Promise.resolve(),
    dumpWaitMs: 100,
    dumpPollMs: 100,
    onError,
  });
  await handler.handle(3, { reason: 'crashed' });
  await client.flush();
  return { sent, onError };
}

async function recovered(): Promise<Sent[]> {
  const sent: Sent[] = [];
  await recoverNativeCrashes({
    backend: createMemoryChunkBackend(),
    marker,
    source: { harvest: () => [dump], claim: () => {} },
    context: () => ({
      appToken: 'tok',
      environment,
      clock: { wallNow: () => 1, monotonicNow: () => 0 },
    }),
    uploadPipeline: {
      enqueue: async (bundle) => {
        sent.push(bundle as unknown as Sent);
        return { ok: true };
      },
    },
  });
  return sent;
}

describe('renderer-gone report and native recovery of one dump share one idempotency key (#731)', () => {
  it('claim succeeds: the live report carries the key recovery would derive', async () => {
    const live = await liveGone(() => {}, dump);
    const expected = await nativeCrashKey(NAME);
    expect(expected).toMatch(/^nc-[0-9a-f]{40}$/);
    expect(live.sent).toHaveLength(1);
    expect(live.sent[0]?.request.idempotency_key).toBe(expected);
    expect(live.sent[0]?.reportId).toBe(expected);
  });

  it('claim throws: the dump stays for recovery, and the two reports still carry the SAME key', async () => {
    const live = await liveGone(() => {
      throw new Error('EBUSY');
    }, dump);
    expect(live.onError).toHaveBeenCalledTimes(1); // the claim failure, told once
    const later = await recovered();
    expect(later).toHaveLength(1);
    expect(live.sent).toHaveLength(1);
    expect(live.sent[0]?.request.idempotency_key).toBeDefined();
    expect(live.sent[0]?.request.idempotency_key).toBe(later[0]?.request.idempotency_key);
  });

  it('no dump appeared: there is no name to derive from, so the live report keeps a fresh, non-nc key', async () => {
    const live = await liveGone(() => {}, undefined);
    expect(live.sent).toHaveLength(1);
    const key = live.sent[0]?.request.idempotency_key;
    expect(key).toEqual(expect.any(String));
    expect(key).not.toMatch(/^nc-/);
  });
});
