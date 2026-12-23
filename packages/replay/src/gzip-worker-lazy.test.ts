import { describe, expect, it, vi } from 'vitest';

const real = {
  start: vi.fn(),
  stop: vi.fn(),
  begin: vi.fn(() => 'job'),
};
const created = vi.fn((_options: unknown) => real);
vi.mock('./gzip-worker', () => ({ createGzipWorker: (o: unknown) => created(o) }));

import { createLazyGzipWorker } from './gzip-worker-lazy';

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('createLazyGzipWorker', () => {
  it('loads nothing until started; begin answers undefined until the chunk arrived', async () => {
    created.mockClear();
    const lazy = createLazyGzipWorker({});
    expect(lazy.begin()).toBeUndefined();
    await flush();
    expect(created).not.toHaveBeenCalled();
  });

  it('start loads the chunk once, builds the worker with the options and starts it; begin then delegates', async () => {
    created.mockClear();
    real.start.mockClear();
    const options = { timeoutMs: 5 };
    const lazy = createLazyGzipWorker(options);
    lazy.start();
    lazy.start();
    expect(lazy.begin()).toBeUndefined();
    await flush();
    expect(created).toHaveBeenCalledTimes(1);
    expect(created).toHaveBeenCalledWith(options);
    expect(real.start).toHaveBeenCalledTimes(1);
    expect(lazy.begin()).toBe('job' as never);
  });

  it('a stop before the chunk arrived cancels the start', async () => {
    real.start.mockClear();
    const lazy = createLazyGzipWorker({});
    lazy.start();
    lazy.stop();
    await flush();
    expect(real.start).not.toHaveBeenCalled();
  });

  it('start after stop restarts the loaded worker; stop stops it', async () => {
    real.start.mockClear();
    real.stop.mockClear();
    const lazy = createLazyGzipWorker({});
    lazy.start();
    await flush();
    lazy.stop();
    expect(real.stop).toHaveBeenCalledTimes(1);
    lazy.start();
    expect(real.start).toHaveBeenCalledTimes(2);
  });

  it('stop before anything was loaded is harmless', () => {
    expect(() => createLazyGzipWorker({}).stop()).not.toThrow();
  });
});
