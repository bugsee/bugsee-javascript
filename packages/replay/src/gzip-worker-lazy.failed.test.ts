import { describe, expect, it, vi } from 'vitest';

vi.mock('./gzip-worker', () => {
  throw new Error('chunk 404');
});

import { createLazyGzipWorker } from './gzip-worker-lazy';

describe('createLazyGzipWorker when the chunk cannot be loaded', () => {
  it('tells onError once and leaves begin() on the main-thread path', async () => {
    const onError = vi.fn();
    const lazy = createLazyGzipWorker({ onError });
    lazy.start();
    lazy.start();
    await new Promise((r) => setTimeout(r, 10));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(lazy.begin()).toBeUndefined();
  });

  it('a throwing sink does not escape', async () => {
    const lazy = createLazyGzipWorker({
      onError: () => {
        throw new Error('sink');
      },
    });
    lazy.start();
    await new Promise((r) => setTimeout(r, 10));
    expect(lazy.begin()).toBeUndefined();
  });
});
