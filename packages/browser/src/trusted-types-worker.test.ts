import { describe, expect, it, vi } from 'vitest';
import { scriptUrlStringsBlocked } from './trusted-types-worker';

let parts: unknown[] = [];
class FakeBlob {
  constructor(p: unknown[]) {
    parts = [p];
  }
}
function host(
  worker: new (url: string) => { terminate(): void },
  over: Record<string, unknown> = {},
) {
  const createObjectURL = vi.fn((_blob?: unknown) => 'blob:https://app.test/uuid-1');
  const revokeObjectURL = vi.fn();
  return {
    createObjectURL,
    revokeObjectURL,
    win: {
      trustedTypes: {},
      Blob: FakeBlob,
      URL: { createObjectURL, revokeObjectURL },
      Worker: worker,
      ...over,
    },
  };
}
const refusing = () =>
  class {
    constructor() {
      throw new TypeError("This document requires 'TrustedScriptURL' assignment.");
    }
    terminate() {}
  };
const accepting = (log: { urls: string[]; terminated: number }) =>
  class {
    constructor(url: string) {
      log.urls.push(url);
    }
    terminate() {
      log.terminated++;
    }
  };

describe('scriptUrlStringsBlocked (probes the real Worker sink)', () => {
  it.each([
    {},
    { trustedTypes: null },
    { trustedTypes: undefined },
  ])('is false and never builds a worker when the page has no Trusted Types (%j)', (over) => {
    const ctor = vi.fn();
    const { win } = host(ctor as never, { trustedTypes: undefined, ...over });
    expect(scriptUrlStringsBlocked(win)).toBe(false);
    expect(ctor).not.toHaveBeenCalled();
  });

  it('is true when the Worker constructor refuses the string with a TypeError, and revokes the blob URL', () => {
    const { win, revokeObjectURL } = host(refusing());
    expect(scriptUrlStringsBlocked(win)).toBe(true);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:https://app.test/uuid-1');
  });

  it('is false when the worker is accepted; it gets the real blob URL, is terminated, and the URL is revoked', () => {
    const log = { urls: [] as string[], terminated: 0 };
    const { win, revokeObjectURL } = host(accepting(log));
    expect(scriptUrlStringsBlocked(win)).toBe(false);
    expect(log).toEqual({ urls: ['blob:https://app.test/uuid-1'], terminated: 1 });
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a TypeError (a policy returning null)', new TypeError('requires TrustedScriptURL')],
    ['a plain Error (a policy that throws)', new Error('policy says no')],
    [
      'an error from another realm (not instanceof ours)',
      Object.assign(Object.create(null), { name: 'Error' }),
    ],
    ['a non-Error value', 'nope'],
    ['undefined', undefined],
  ])('a synchronous throw of %s is a refusal, and the blob URL is revoked', (_label, thrown) => {
    const { win, revokeObjectURL } = host(
      class {
        constructor() {
          throw thrown;
        }
        terminate() {}
      },
    );
    expect(scriptUrlStringsBlocked(win)).toBe(true);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it("a policy that refuses blob: but accepts the recorder's data: fallback is NOT a refusal", () => {
    const urls: string[] = [];
    const { win } = host(
      class {
        constructor(url: string) {
          urls.push(url);
          if (url.startsWith('blob:')) throw new Error('no blobs');
        }
        terminate() {}
      },
    );
    expect(scriptUrlStringsBlocked(win)).toBe(false);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toMatch(/^data:text\/javascript/);
  });

  it('builds the blob URL from an empty Blob', () => {
    const { win, createObjectURL } = host(refusing());
    scriptUrlStringsBlocked(win);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(createObjectURL.mock.calls[0]?.[0]).toBeInstanceOf(FakeBlob);
    expect(parts).toEqual([[]]);
  });

  it('is false (and reported) when terminate throws', () => {
    const onError = vi.fn();
    const { win } = host(
      class {
        terminate() {
          throw new Error('gone');
        }
      },
    );
    expect(scriptUrlStringsBlocked(win, onError)).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('is false, without a probe, when the window has no Worker', () => {
    const onError = vi.fn();
    const { win } = host(refusing(), { Worker: undefined });
    expect(scriptUrlStringsBlocked(win, onError)).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    'Blob',
    'URL',
  ])('with no %s the recorder goes straight to data:, so the probe does too', (key) => {
    const urls: string[] = [];
    const log = { urls, terminated: 0 };
    expect(scriptUrlStringsBlocked(host(accepting(log), { [key]: undefined }).win)).toBe(false);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/^data:/);
    expect(scriptUrlStringsBlocked(host(refusing(), { [key]: undefined }).win)).toBe(true);
  });

  it('when building the blob URL throws it is reported and the data: fallback decides', () => {
    const onError = vi.fn();
    const throwing = {
      URL: {
        createObjectURL: () => {
          throw new Error('no blob');
        },
        revokeObjectURL: vi.fn(),
      },
    };
    expect(scriptUrlStringsBlocked(host(refusing(), throwing).win, onError)).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(
      scriptUrlStringsBlocked(host(accepting({ urls: [], terminated: 0 }), throwing).win),
    ).toBe(false);
    expect(throwing.URL.revokeObjectURL).not.toHaveBeenCalled();
  });

  it('is false without a window', () => {
    expect(scriptUrlStringsBlocked(undefined)).toBe(false);
  });

  it('is false (and reported) when reading trustedTypes throws', () => {
    const onError = vi.fn();
    const win = {
      get trustedTypes(): never {
        throw new Error('blocked frame');
      },
    };
    expect(scriptUrlStringsBlocked(win, onError)).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
