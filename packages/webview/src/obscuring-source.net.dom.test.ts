// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createObscuringSource } from './obscuring-source';
import { getShadowTracker } from './shadow-roots';

// #907: what a page breaks by THROWING never leaves native with the rects it had: a push path that throws posts the
// whole frame, once, and the next good collection lifts it.
const WHOLE = { type: 'text', focused: true, top: 0, left: 0 };

const sources: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const s of sources.splice(0)) s.stop();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

const tick = () => new Promise((r) => setTimeout(r, 0));
const make = (options: { poll?: boolean } = {}) => {
  const real = getShadowTracker();
  const broken = { discover: false, all: false, roots: false };
  const fail = (which: keyof typeof broken) => {
    if (broken[which]) throw new Error(which);
  };
  const shadow = {
    ...real,
    discover: (node: unknown) => {
      fail('discover');
      return real.discover(node as never);
    },
    all: () => {
      fail('all');
      return real.all();
    },
    roots: () => real.roots(),
  };
  const posts: unknown[][] = [];
  const errors: unknown[] = [];
  let sinkFails = 0;
  let resized: (() => void) | undefined;
  let stopOnError = false;
  const source = createObscuringSource({
    document,
    shadow: shadow as never,
    onChange: (areas) => {
      if (sinkFails > 0) {
        sinkFails -= 1;
        throw new Error('sink');
      }
      posts.push(areas);
    },
    onError: (e) => {
      errors.push(e);
      if (stopOnError) source.stop();
    },
    ...(options.poll
      ? {}
      : {
          resizeObserver: class {
            constructor(callback: () => void) {
              resized = callback;
            }
            observe(): void {}
            unobserve(): void {}
            disconnect(): void {}
          } as never,
        }),
  });
  sources.push(source);
  source.start();
  return {
    source,
    posts,
    errors,
    broken,
    resize: () => resized?.(),
    failSink: (times: number) => {
      sinkFails = times;
    },
    stopOnError: () => {
      stopOnError = true;
    },
  };
};
const field = async () => {
  const el = document.body.appendChild(document.createElement('input'));
  el.type = 'password';
  await tick();
  return el;
};

describe('a push path that throws (#907)', () => {
  it('posts the whole frame once, and the next good collection lifts it', async () => {
    const { posts, errors, broken } = make();
    await field();
    const before = posts.length;
    broken.discover = true;
    await field();
    await field();
    expect(posts.slice(before)).toEqual([[expect.objectContaining(WHOLE)]]);
    expect(errors.length).toBeGreaterThanOrEqual(2);
    broken.discover = false;
    await field();
    expect(posts).toHaveLength(before + 2);
    expect(posts.at(-1)).toHaveLength(4);
  });

  it('a latch that throws on every batch: covered until another collection succeeds, and again by the next batch', async () => {
    const { posts, errors, resize } = make();
    const el = await field();
    const real = posts.at(-1);
    const removed = Object.getOwnPropertyDescriptor(
      MutationRecord.prototype,
      'removedNodes',
    ) as PropertyDescriptor;
    const change = async (name: string) => {
      el.setAttribute(name, 'x'); // an attribute record: the flip latch passes it, the replacement latch reads it
      document.body.appendChild(document.createElement('p'));
      await tick();
    };
    const before = posts.length;
    try {
      Object.defineProperty(MutationRecord.prototype, 'removedNodes', {
        configurable: true,
        get: () => {
          throw new Error('latch');
        },
      });
      await change('data-a');
      await change('data-b');
      expect(posts.slice(before)).toEqual([[expect.objectContaining(WHOLE)]]);
      expect(errors).toHaveLength(2);
      resize(); // the collection itself does not latch: it succeeds, and lifts the cover
      await new Promise((r) => setTimeout(r, 250)); // (the resize is answered by the sampler)
      expect(posts.at(-1)).toEqual(real);
      await change('data-c');
      expect(posts.at(-1)).toEqual([expect.objectContaining(WHOLE)]);
      expect(posts).toHaveLength(before + 3);
    } finally {
      Object.defineProperty(MutationRecord.prototype, 'removedNodes', removed);
    }
  });

  it('posts again after the lift for a later failure, and re-posts an unchanged set to lift it', async () => {
    const { posts, broken } = make();
    const el = await field();
    for (let i = 0; i < 2; i += 1) {
      const before = posts.length;
      broken.discover = true;
      await field();
      broken.discover = false;
      // the same fields as the failed pass saw: nothing changed but the answer native holds
      el.setAttribute('data-x', `${i}`);
      await tick();
      expect(posts).toHaveLength(before + 2);
      expect(posts.at(-1)?.[0]).toMatchObject({ type: 'text' });
      expect(posts.at(-1)?.length).toBeGreaterThan(1);
    }
  });

  it('lifts with a collection that finds exactly what was there before the failure', async () => {
    const { posts, broken } = make();
    await field();
    const set = posts.at(-1);
    const nothingSecure = async () => {
      document.body.appendChild(document.createElement('p'));
      await tick();
    };
    broken.discover = true;
    await nothingSecure();
    broken.discover = false;
    await nothingSecure();
    expect(posts.at(-1)).toEqual(set);
  });

  it('posts the whole frame again for a failure after an event recompute lifted the last', async () => {
    const { posts, broken } = make();
    await field();
    broken.discover = true;
    await field();
    broken.discover = false;
    document.dispatchEvent(new Event('focus'));
    const before = posts.length;
    broken.discover = true;
    await field();
    expect(posts.slice(before)).toEqual([[expect.objectContaining(WHOLE)]]);
  });

  it('posts again for a failure that follows a pull, which gave native the real rects', async () => {
    const { source, posts, broken } = make();
    await field();
    broken.discover = true;
    await field();
    source.snapshot();
    const before = posts.length;
    await field();
    expect(posts.slice(before)).toEqual([[expect.objectContaining(WHOLE)]]);
  });

  it('covers a post that throws', async () => {
    const { posts, failSink } = make();
    failSink(1);
    await field();
    expect(posts.at(-1)).toEqual([expect.objectContaining(WHOLE)]);
  });

  it('covers an event recompute that throws, and lifts with the next one', async () => {
    const { posts, failSink } = make();
    await field();
    failSink(1);
    document.dispatchEvent(new Event('focus'));
    expect(posts.at(-1)).toEqual([expect.objectContaining(WHOLE)]);
    failSink(1);
    document.dispatchEvent(new Event('blur'));
    expect(posts.at(-1)).toHaveLength(1);
    expect(posts.at(-1)?.[0]).toMatchObject({ type: 'text' });
  });

  it('covers the sampled scan, which goes on to sample', async () => {
    vi.useFakeTimers();
    const { posts, broken, resize } = make();
    broken.all = true;
    const before = posts.length;
    resize();
    await vi.advanceTimersByTimeAsync(200);
    expect(posts.slice(before)).toEqual([[expect.objectContaining(WHOLE)]]);
    broken.all = false; // stop() reads it too
  });

  it('covers the slow poll where there is no ResizeObserver', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('ResizeObserver', undefined);
    const { posts, broken } = make({ poll: true });
    const before = posts.length;
    broken.all = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(posts.slice(before)).toEqual([[expect.objectContaining(WHOLE)]]);
    broken.all = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(posts.slice(before + 1)).toEqual([[]]);
    vi.unstubAllGlobals();
  });

  it('tries again next time when the whole-frame post throws too', async () => {
    const { posts, errors, broken, failSink } = make();
    broken.discover = true;
    failSink(1);
    await field();
    expect(errors.map((e) => (e as Error).message)).toEqual(['discover']);
    await field();
    expect(posts.at(-1)).toEqual([expect.objectContaining(WHOLE)]);
  });

  it('publishes nothing once onError has stopped the source', async () => {
    const { posts, broken, stopOnError } = make();
    const before = posts.length;
    broken.discover = true;
    stopOnError();
    await field();
    expect(posts).toHaveLength(before);
  });
});
