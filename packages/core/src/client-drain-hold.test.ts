import type { EnvironmentEnvelope } from '@bugsee/protocol';
import type { AccessToken, IssueId, RecordingId } from '@bugsee/types';
import { describe, expect, it, vi } from 'vitest';
import { asInternalClient, createClient } from './client';
import { type BundleStore, createDurableUploadPipeline } from './durable-upload-pipeline';
import type { BugseeApi, BundleUploader, UploadPipeline } from './transport';
import { createUploadPipeline } from './upload-pipeline';

// Round 24 (item 7): the pipeline's retry back-offs no longer hold the process on their own (a report the host survived kept it alive
// ~70 s). They hold it while a caller AWAITS delivery: from the start of flush() / stop() until that caller's answer (its own
// timeout included), not only once the pipeline's flush begins, which comes after every report still assembling or uploading has
// settled. Measured without this: `await client.flush(15000)` / `await client.stop(15000)` against an unreachable endpoint exited at
// ~0.1 s with code 13 (an unsettled top-level await), the retry never ran.

const getEnvironment = (): EnvironmentEnvelope => ({
  platform: { type: 'web', version: '1' },
  runtime: { type: 'web', version: '' },
  sdk: { version: '0', type: 'javascript' },
});
const noScheduler = { setInterval: () => 'h', clearInterval: () => {} };
const tick = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

const holding = (withHold = true) => {
  let release: (ok: boolean) => void = () => {};
  const gate = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  const events: string[] = [];
  let holds = 0;
  const uploadPipeline: UploadPipeline = {
    enqueue: async () => ({ ok: true }),
    flush: () => gate,
    drop: vi.fn(),
    ...(withHold
      ? {
          hold: () => {
            holds += 1;
            events.push(`hold ${holds}`);
            return () => {
              holds -= 1;
              events.push(`release ${holds}`);
            };
          },
        }
      : {}),
  };
  const client = createClient({
    uploadPipeline,
    appToken: 'tok',
    getEnvironment,
    scheduler: noScheduler,
  });
  return { client, events, holds: () => holds, release: (ok = true) => release(ok) };
};

describe('flush() / stop() hold the pipeline’s waits while the caller awaits (round 24)', () => {
  it('flush(): held from the call until it answers', async () => {
    const h = holding();
    h.client.launch();
    const flushed = h.client.flush();
    expect(h.holds()).toBe(1); // at once: reports still uploading are retried under the hold too
    await tick();
    expect(h.holds()).toBe(1);
    h.release(true);
    await expect(flushed).resolves.toBe(true);
    expect(h.events).toEqual(['hold 1', 'release 0']);
  });

  it('flush(timeout): released when the caller’s deadline answers, though the drain goes on', async () => {
    const h = holding();
    h.client.launch();
    await expect(h.client.flush(20)).resolves.toBe(false);
    expect(h.holds()).toBe(0);
    h.release(true);
  });

  it('stop(timeout): released when the bounded stop answers; the unbounded drain no longer holds the process', async () => {
    const h = holding();
    h.client.launch();
    await expect(h.client.stop(20)).resolves.toBe(false);
    expect(h.holds()).toBe(0);
    const again = h.client.stop(); // a repeat, unbounded: held again while it awaits THAT drain
    expect(h.holds()).toBe(1);
    h.release(true);
    await expect(again).resolves.toBe(true);
    expect(h.holds()).toBe(0);
    expect(h.events).toEqual(['hold 1', 'release 0', 'hold 1', 'release 0']);
  });

  it('stop(): held until the drain completes', async () => {
    const h = holding();
    h.client.launch();
    const stopped = h.client.stop();
    expect(h.holds()).toBe(1);
    await tick();
    expect(h.holds()).toBe(1);
    h.release(true);
    await expect(stopped).resolves.toBe(true);
    expect(h.holds()).toBe(0);
  });

  // A platform that only OBSERVES the shared stop drain (node marks a clean stop when it completes) is not a caller awaiting delivery:
  // observed through a repeat `stop()`, it held the process after stop(timeout) had answered (measured: ~69 s, every back-off).
  it('stopDrain() (internal): the shared drain of the latest stop, observed WITHOUT holding', async () => {
    const h = holding();
    h.client.launch();
    const internal = asInternalClient(h.client);
    await expect(internal.stopDrain()).resolves.toBe(true); // no stop yet: nothing to wait for
    await expect(h.client.stop(20)).resolves.toBe(false);
    const observed = internal.stopDrain();
    expect(h.holds()).toBe(0);
    let settled: boolean | undefined;
    void observed.then((drained) => {
      settled = drained;
    });
    await tick();
    expect(settled).toBeUndefined(); // it IS the real drain: still running
    h.release(true);
    await expect(observed).resolves.toBe(true);
    expect(h.events).toEqual(['hold 1', 'release 0']); // only the stop(20) caller held
  });

  it('stopDrain() is internal: not on the public client', () => {
    const h = holding();
    expect((h.client as unknown as Record<string, unknown>).stopDrain).toBeUndefined();
  });

  it('a pipeline without hold (an injected one) is drained as before', async () => {
    const h = holding(false);
    h.client.launch();
    const flushed = h.client.flush();
    h.release(true);
    await expect(flushed).resolves.toBe(true);
    await expect(h.client.stop()).resolves.toBe(true);
  });

  it.each([
    [
      'a hold that throws',
      () => {
        throw new Error('hold refused');
      },
    ],
    [
      'a release that throws',
      () => () => {
        throw new Error('release refused');
      },
    ],
  ])('%s is not fatal to flush() or stop()', async (_label, hold) => {
    const uploadPipeline: UploadPipeline = {
      enqueue: async () => ({ ok: true }),
      flush: async () => true,
      drop: vi.fn(),
      hold,
    };
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      scheduler: noScheduler,
    });
    client.launch();
    await expect(client.flush()).resolves.toBe(true);
    await expect(client.stop()).resolves.toBe(true);
  });
});

// Round 24, follow-up: an application that awaits its OWN report (`await client.logException(e)`, `await client.upload()`) is a
// caller awaiting delivery, as before round 24: the retry back-offs hold the process until that promise settles. Measured without
// this: the multi-instance e2e seed's `await client.logException(...)` against an unreachable endpoint let the event loop drain, the
// process exited 0 before its own `process.exit(1)`. A report the SDK files ITSELF (detected crashes, server adapters via the internal
// surface) holds nothing: item 7.
const delivering = (withHold = true) => {
  let deliver: () => void = () => {};
  const gate = new Promise<{ ok: boolean }>((resolve) => {
    deliver = () => resolve({ ok: true });
  });
  let holds = 0;
  const events: string[] = [];
  const uploadPipeline: UploadPipeline = {
    enqueue: () => gate,
    flush: async () => true,
    drop: vi.fn(),
    ...(withHold
      ? {
          hold: () => {
            holds += 1;
            events.push(`hold ${holds}`);
            return () => {
              holds -= 1;
              events.push(`release ${holds}`);
            };
          },
        }
      : {}),
  };
  const client = createClient({
    uploadPipeline,
    appToken: 'tok',
    getEnvironment,
    scheduler: noScheduler,
  });
  client.launch();
  return { client, events, holds: () => holds, deliver: () => deliver() };
};

describe('an application awaiting its own report holds the pipeline’s waits (round 24)', () => {
  it('logException(): held from the call until the report settles', async () => {
    const h = delivering();
    const reported = h.client.logException(new Error('mine'));
    expect(h.holds()).toBe(1);
    await tick();
    expect(h.holds()).toBe(1); // still uploading (retrying): still held
    h.deliver();
    await expect(reported).resolves.toMatchObject({ ok: true });
    expect(h.events).toEqual(['hold 1', 'release 0']);
  });

  it('upload(): held from the call until the report settles', async () => {
    const h = delivering();
    const uploaded = h.client.upload({ summary: 'mine' });
    expect(h.holds()).toBe(1);
    await tick();
    expect(h.holds()).toBe(1);
    h.deliver();
    await expect(uploaded).resolves.toMatchObject({ ok: true });
    expect(h.events).toEqual(['hold 1', 'release 0']);
  });

  it('prepareUpload().send(): held from the send until the report settles', async () => {
    const h = delivering();
    const prepared = h.client.prepareUpload();
    expect(h.holds()).toBe(0); // preparing is not awaiting delivery
    const sent = prepared?.send({ summary: 'mine' });
    expect(h.holds()).toBe(1);
    await tick();
    expect(h.holds()).toBe(1);
    h.deliver();
    await expect(sent).resolves.toMatchObject({ ok: true });
    expect(h.events).toEqual(['hold 1', 'release 0']);
  });

  it('a report the SDK files itself (the internal surface) holds nothing', async () => {
    const h = delivering();
    const reported = asInternalClient(h.client).logException(new Error('sdk'), {
      mechanism: 'uncaught',
    });
    const uploaded = asInternalClient(h.client).upload({ trigger: 'code_upload' });
    await tick();
    expect(h.holds()).toBe(0);
    h.deliver();
    await expect(reported).resolves.toMatchObject({ ok: true });
    await expect(uploaded).resolves.toMatchObject({ ok: true });
    expect(h.events).toEqual([]);
  });

  it('a vetoed report releases at once', async () => {
    const h = delivering();
    h.client.setReportHandler({ before: () => null });
    await expect(h.client.logException(new Error('vetoed'))).resolves.toEqual({ ok: false });
    expect(h.holds()).toBe(0);
    expect(h.events).toEqual(['hold 1', 'release 0']);
  });

  it('a pipeline without hold reports as before', async () => {
    const h = delivering(false);
    const reported = h.client.logException(new Error('mine'));
    h.deliver();
    await expect(reported).resolves.toMatchObject({ ok: true });
  });

  it.each([
    [
      'a hold that throws',
      () => {
        throw new Error('hold refused');
      },
    ],
    [
      'a release that throws',
      () => () => {
        throw new Error('release refused');
      },
    ],
  ])('%s is not fatal to the report', async (_label, hold) => {
    const onError = vi.fn();
    const uploadPipeline: UploadPipeline = {
      enqueue: async () => ({ ok: true }),
      flush: async () => true,
      drop: vi.fn(),
      hold,
    };
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      scheduler: noScheduler,
      onError,
    });
    client.launch();
    await expect(client.logException(new Error('mine'))).resolves.toMatchObject({ ok: true });
    await expect(client.upload()).resolves.toMatchObject({ ok: true });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/refused/) }),
    );
  });
});

// Round 25 (item 1): "a report the SDK files itself holds nothing" was right only when the durable queue keeps it for the next launch.
// With no durable copy (an in-memory launch, recover:false, a failed staging write) such a report — a crash the host survived — was
// LOST when its first attempt failed and the process ended on its own. End to end through the real pipeline (+ durable wrapper):
// its back-off holds the process exactly when nothing else keeps the report.
describe('a report the SDK files itself, through the real pipeline: held unless the durable queue keeps it (round 25)', () => {
  type Handle = { hasRef(): boolean };
  const timerHost = globalThis as unknown as {
    setTimeout: (cb: () => void, ms?: number) => unknown;
  };
  const realSetTimeout = timerHost.setTimeout.bind(globalThis);
  const BACKOFF = 97;
  const run = async (wrap: 'none' | 'durable' | 'durable-failing') => {
    const backoffs: Handle[] = [];
    const spy = vi.spyOn(timerHost, 'setTimeout').mockImplementation((cb, ms) => {
      const handle = realSetTimeout(cb, ms);
      if (ms === BACKOFF) backoffs.push(handle as Handle);
      return handle;
    });
    const putBundle = vi
      .fn<BundleUploader['putBundle']>()
      .mockResolvedValueOnce({ ok: false, status: 503, retryable: true })
      .mockResolvedValue({ ok: true });
    const api: BugseeApi = {
      sessionId: 's',
      ensureSession: async () => 'tok' as AccessToken,
      createIssue: async () => ({
        endpoint: 'https://put',
        issueId: 'i' as IssueId,
        recordingId: 'r' as RecordingId,
      }),
      renewUpload: async () => {
        throw new Error('unused');
      },
      invalidateSession: () => {},
      notify: async () => ({ outcome: 'sent' as const }),
    };
    const base = createUploadPipeline({
      api,
      uploader: { putBundle },
      sha256: async () => 'x',
      computeDelay: () => BACKOFF,
    });
    const blobs = new Map<string, Uint8Array>();
    const store: BundleStore = {
      put: (id, bytes) => {
        if (wrap === 'durable-failing') throw new Error('disk full');
        blobs.set(id, bytes);
      },
      list: () => [...blobs.keys()],
      read: (id) => blobs.get(id),
      remove: (id) => {
        blobs.delete(id);
      },
    };
    const uploadPipeline =
      wrap === 'none'
        ? base
        : createDurableUploadPipeline({ store, pipeline: base, onError: () => {} });
    const client = createClient({
      uploadPipeline,
      appToken: 'tok',
      getEnvironment,
      scheduler: noScheduler,
      onError: () => {},
    });
    client.launch();
    const reported = asInternalClient(client).logException(new Error('host survived'), {
      mechanism: 'uncaught',
    });
    for (let i = 0; i < 400 && backoffs.length === 0; i += 1) {
      await new Promise<void>((resolve) => realSetTimeout(resolve, 1));
    }
    const held = backoffs[0]?.hasRef();
    const result = await reported;
    spy.mockRestore();
    return { held, ok: result.ok, puts: putBundle.mock.calls.length, staged: blobs.size };
  };

  it('no durable queue (in-memory launch, recover:false): the back-off holds the process, and the report is delivered', async () => {
    expect(await run('none')).toEqual({ held: true, ok: true, puts: 2, staged: 0 });
  });

  it('a durable queue whose staging write failed: held (the report exists only in memory)', async () => {
    expect(await run('durable-failing')).toEqual({ held: true, ok: true, puts: 2, staged: 0 });
  });

  it('persisted by the durable queue: the back-off does not hold the process (the next launch redelivers it)', async () => {
    // staged 0 at the end: delivered, so the durable copy was freed
    expect(await run('durable')).toEqual({ held: false, ok: true, puts: 2, staged: 0 });
  });
});
