import type { EnvironmentEnvelope } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import { setCarrierClient, setCarrierLastLaunch, setCarrierRelaunching } from './carrier';
import { createClient } from './client';
import { BugseeStatus } from './launch-status';
import { LifecycleEvents } from './lifecycle-events';
import { relaunchWith } from './relaunch';
import type { UploadPipeline } from './transport';

// A stop(timeout) that gives up must also stop the uploads RETRYING. Measured on node and bun: launch, one
// logException to an unreachable endpoint, `await stop(2000)` → false at 2 s, and then the process stayed alive
// ~67 s (node) / ~75 s (bun) on the upload pipeline's back-off timers. stop()'s verdict is unchanged — false still
// means "could not drain in time" — but once it is given, the pipeline is suspended so nothing outlives it.

const getEnvironment = (): EnvironmentEnvelope => ({
  platform: { type: 'web', version: '1' },
  runtime: { type: 'web', version: '' },
  sdk: { version: '0', type: 'javascript' },
});
const noScheduler = { setInterval: () => 'h', clearInterval: () => {} };
const tick = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

/** A pipeline whose drain waits for `release`; its suspend() is a spy. */
const gated = (over: Partial<UploadPipeline> = {}, carrier?: object) => {
  let release: (ok: boolean) => void = () => {};
  const gate = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  const suspend = vi.fn();
  const resume = vi.fn();
  const uploadPipeline: UploadPipeline = {
    enqueue: async () => ({ ok: true }),
    flush: () => gate,
    drop: vi.fn(),
    suspend,
    resume,
    ...over,
  };
  const onError = vi.fn();
  const client = createClient({
    uploadPipeline,
    appToken: 'tok',
    getEnvironment,
    scheduler: noScheduler,
    onError,
    ...(carrier !== undefined ? { carrier } : {}),
  });
  return { client, suspend, resume, onError, release: (ok = true) => release(ok) };
};

describe('stop(timeout) suspends the upload retries once it gives up', () => {
  it('a stop that times out answers false and THEN suspends the pipeline, once', async () => {
    const { client, suspend } = gated();
    client.launch();
    const stopping = client.stop(10);
    await tick();
    expect(suspend).not.toHaveBeenCalled(); // the uploads get the whole deadline first
    await expect(stopping).resolves.toBe(false); // the public verdict is unchanged
    expect(suspend).toHaveBeenCalledTimes(1);
  });

  it('a stop that drains in time leaves the pipeline alone', async () => {
    const { client, suspend, release } = gated();
    client.launch();
    release(true);
    await expect(client.stop(1000)).resolves.toBe(true);
    expect(suspend).not.toHaveBeenCalled();
  });

  it('an unbounded stop() waits for the uploads and never suspends them', async () => {
    const { client, suspend, release } = gated();
    client.launch();
    const stopping = client.stop();
    await tick();
    release(true);
    await expect(stopping).resolves.toBe(true);
    expect(suspend).not.toHaveBeenCalled();
  });

  it('a repeat stop(timeout) that gives up on the first stop’s drain suspends too', async () => {
    const { client, suspend } = gated();
    client.launch();
    void client.stop(); // unbounded: still draining
    await tick();
    await expect(client.stop(10)).resolves.toBe(false);
    expect(suspend).toHaveBeenCalledTimes(1);
  });

  it('a stop superseded by a re-launch before its deadline does not suspend the new life’s uploads', async () => {
    const { client, suspend } = gated();
    client.launch();
    const stopping = client.stop(20);
    client.launch(); // the bare kernel is restartable: this client is live again
    await expect(stopping).resolves.toBe(false);
    expect(suspend).not.toHaveBeenCalled();
  });

  it('a repeat stop superseded by a re-launch does not suspend either', async () => {
    const { client, suspend } = gated();
    client.launch();
    void client.stop();
    await tick();
    const repeat = client.stop(20);
    client.launch();
    await expect(repeat).resolves.toBe(false);
    expect(suspend).not.toHaveBeenCalled();
  });

  it('a pipeline without suspend() is tolerated', async () => {
    const { client } = gated({ suspend: undefined });
    client.launch();
    await expect(client.stop(10)).resolves.toBe(false);
  });

  it('a suspend() that throws is reported, and stop still answers', async () => {
    const boom = new Error('suspend failed');
    const { client, onError } = gated({
      suspend: () => {
        throw boom;
      },
    });
    client.launch();
    await expect(client.stop(10)).resolves.toBe(false);
    expect(onError).toHaveBeenCalledWith(boom);
    expect(client.getStatus()).toBe(BugseeStatus.Stopped);
  });
});

// relaunch() stops the old client with a bounded stop while the PROCESS stays up. Suspending there cancelled
// retries nothing else would pick up while the process lives: the old instance subtree belongs to a live pid and
// is not marked cleanly stopped, so the new client's recovery skips it. The old client keeps retrying instead,
// within its retry budget, exactly as before the suspend existed (review on #327).
describe('the bounded stop relaunch() issues hands over and does not suspend', () => {
  it('a hand-over stop that gives up keeps the old pipeline retrying', async () => {
    const host = {};
    const { client, suspend } = gated({}, host);
    client.launch();
    setCarrierRelaunching(true, host);
    const stopping = client.stop(10);
    setCarrierRelaunching(false, host); // relaunch() clears it before the old drain settles
    await expect(stopping).resolves.toBe(false);
    expect(suspend).not.toHaveBeenCalled();
  });

  it('a hand-over stop that arrives while an earlier stop() is still draining does not suspend either', async () => {
    const host = {};
    const { client, suspend } = gated({}, host);
    client.launch();
    void client.stop(); // the app's own unbounded stop, still draining
    await tick();
    setCarrierRelaunching(true, host);
    const handover = client.stop(10); // relaunch() meets an already-stopping client: the repeat path
    setCarrierRelaunching(false, host);
    await expect(handover).resolves.toBe(false);
    expect(suspend).not.toHaveBeenCalled();
  });

  it('an ordinary stop on a client with a carrier still suspends', async () => {
    const host = {};
    const { client, suspend } = gated({}, host);
    client.launch();
    await expect(client.stop(10)).resolves.toBe(false);
    expect(suspend).toHaveBeenCalledTimes(1);
  });

  it('integration: a real relaunchWith() whose bounded stop gives up leaves the old pipeline unsuspended', async () => {
    const host = {};
    const old = gated({}, host);
    old.client.launch();
    setCarrierClient(old.client, host);
    setCarrierLastLaunch('tok', {}, host);
    const next = gated({}, host);
    const relaunched = await relaunchWith(
      () => {
        next.client.launch();
        return next.client;
      },
      undefined,
      host,
      { stopTimeoutMs: 10 },
    );
    expect(relaunched).toBe(next.client);
    expect(old.client.getStatus()).toBe(BugseeStatus.Stopped);
    await tick();
    expect(old.suspend).not.toHaveBeenCalled(); // its retries are still running
    expect(next.suspend).not.toHaveBeenCalled();
    old.release(true);
  });

  it('a later explicit stop of the handed-over client that gives up does suspend', async () => {
    const host = {};
    const { client, suspend } = gated({}, host);
    client.launch();
    setCarrierRelaunching(true, host);
    const handover = client.stop(10);
    setCarrierRelaunching(false, host);
    await expect(handover).resolves.toBe(false);
    await expect(client.stop(10)).resolves.toBe(false); // the app shuts the old client down for good
    expect(suspend).toHaveBeenCalledTimes(1);
  });
});

describe('launch() resumes the upload retries', () => {
  it('every launch resumes the pipeline — including a re-launch after a stop that suspended it', async () => {
    const { client, suspend, resume } = gated();
    client.launch();
    expect(resume).toHaveBeenCalledTimes(1);
    await expect(client.stop(10)).resolves.toBe(false);
    expect(suspend).toHaveBeenCalledTimes(1);
    client.launch();
    expect(resume).toHaveBeenCalledTimes(2);
    expect(resume.mock.invocationCallOrder[1]).toBeGreaterThan(
      suspend.mock.invocationCallOrder[0] as number,
    );
    expect(client.isLaunched()).toBe(true);
  });

  it('a resume() that throws is reported and the launch still completes', async () => {
    const boom = new Error('resume failed');
    const { client, onError } = gated({
      resume: () => {
        throw boom;
      },
    });
    client.launch();
    expect(onError).toHaveBeenCalledWith(boom);
    expect(client.getStatus()).toBe(BugseeStatus.Launched);
  });

  it('a pipeline without resume() is tolerated', () => {
    const { client } = gated({ resume: undefined });
    client.launch();
    expect(client.isLaunched()).toBe(true);
  });

  it('a launch a listener stops before it starts does not resume', () => {
    const resume = vi.fn();
    const client = createClient({
      uploadPipeline: {
        enqueue: async () => ({ ok: true }),
        flush: async () => true,
        drop: vi.fn(),
        resume,
      },
      appToken: 'tok',
      getEnvironment,
      scheduler: noScheduler,
      carrier: {},
      lifecycleEventsListener: (type) => {
        if (type === LifecycleEvents.Launching) void client.stop();
      },
    });
    client.launch();
    expect(client.isLaunched()).toBe(false);
    expect(resume).not.toHaveBeenCalled();
  });

  it('a stop() from the onError of a failing resume() ends the launch before capture starts', () => {
    let client: ReturnType<typeof createClient> | undefined;
    const client_ = createClient({
      uploadPipeline: {
        enqueue: async () => ({ ok: true }),
        flush: async () => true,
        drop: vi.fn(),
        resume: () => {
          throw new Error('resume failed');
        },
      },
      appToken: 'tok',
      getEnvironment,
      scheduler: noScheduler,
      onError: () => {
        void client?.stop();
      },
    });
    client = client_;
    const starts = vi.fn();
    client_.addCaptureProvider({
      name: 'p',
      init: () => {},
      start: starts,
      stop: () => {},
    } as never);
    client_.launch();
    expect(starts).not.toHaveBeenCalled(); // nothing left running on a stopped client
    expect(client_.isLaunched()).toBe(false);
  });

  it('a throwing onError cannot turn a failing resume() into a throwing launch()', () => {
    const client = createClient({
      uploadPipeline: {
        enqueue: async () => ({ ok: true }),
        flush: async () => true,
        drop: vi.fn(),
        resume: () => {
          throw new Error('resume failed');
        },
      },
      appToken: 'tok',
      getEnvironment,
      scheduler: noScheduler,
      onError: () => {
        throw new Error('sink failed');
      },
    });
    expect(() => client.launch()).not.toThrow();
    expect(client.isLaunched()).toBe(true);
  });
});

describe('a throwing onError around a failing suspend()', () => {
  it('cannot turn stop() into a rejection', async () => {
    let release: (ok: boolean) => void = () => {};
    const gate = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const client = createClient({
      uploadPipeline: {
        enqueue: async () => ({ ok: true }),
        flush: () => gate,
        drop: vi.fn(),
        suspend: () => {
          throw new Error('suspend failed');
        },
      },
      appToken: 'tok',
      getEnvironment,
      scheduler: noScheduler,
      onError: () => {
        throw new Error('sink failed');
      },
    });
    client.launch();
    await expect(client.stop(10)).resolves.toBe(false);
    release(true);
  });
});
