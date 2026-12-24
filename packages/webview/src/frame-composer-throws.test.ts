import { describe, expect, it, vi } from 'vitest';

// The composer is a seam this file replaces: a construction failure (which the real one cannot be made to produce) must
// release the launch reservation and leave the page alone.
vi.mock('./obscuring-composer', () => ({
  createObscuringComposer: () => {
    throw new Error('composer construction failed');
  },
}));

import { launchFrameWithSeams } from './frame';
import { getShadowTracker } from './shadow-roots';

const subWindow = (): { top: object; parent: object } => ({ top: {}, parent: {} });

describe('a composer that cannot be built', () => {
  it('is reported, releases the launch, returns the inert handle, and is not retried as a repeat', () => {
    const onError = vi.fn();
    const w = subWindow();
    const handle = launchFrameWithSeams({ window: w, document: {}, onError });
    expect(handle.active).toBe(false);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe('composer construction failed');
    // the reservation is gone: a second launch is a launch again (it fails the same way), not a restricted repeat
    const onError2 = vi.fn();
    expect(launchFrameWithSeams({ window: w, document: {}, onError: onError2 }).active).toBe(false);
    expect(onError2).toHaveBeenCalledTimes(1);
    expect((onError2.mock.calls[0]?.[0] as Error).message).toBe('composer construction failed');
  });

  it('releases the shadow error sink it set', () => {
    const onError = vi.fn();
    launchFrameWithSeams({ window: subWindow(), document: {}, onError });
    onError.mockClear();
    getShadowTracker().discover({
      get shadowRoot(): never {
        throw new Error('after-release');
      },
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it('a throwing sink does not escape the failure path', () => {
    expect(() =>
      launchFrameWithSeams({
        window: subWindow(),
        document: {},
        onError: () => {
          throw new Error('sink');
        },
      }),
    ).not.toThrow();
  });
});
