import { describe, expect, it, vi } from 'vitest';

const during = vi.hoisted(() => ({ build: undefined as (() => void) | undefined }));

// The composer is a seam this file replaces: a construction failure (which the real one cannot be made to produce) must
// release the launch reservation and leave the page alone.
vi.mock('./obscuring-composer', () => ({
  createObscuringComposer: () => {
    during.build?.();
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

  it('ends the frame: a launch ignored during the next one is told again (#878)', () => {
    const w = subWindow();
    const nested = vi.fn();
    during.build = () => {
      launchFrameWithSeams({ window: w, document: {}, onError: nested });
    };
    try {
      launchFrameWithSeams({ window: w, document: {} });
      launchFrameWithSeams({ window: w, document: {} });
    } finally {
      during.build = undefined;
    }
    expect(nested).toHaveBeenCalledTimes(2);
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

  it('a host that launches again from the report hears the failure once: nothing is told from inside it (#878)', () => {
    const heard: string[] = [];
    const window = subWindow();
    const onError = (error: unknown): void => {
      heard.push((error as Error).message);
      if (heard.length < 30) {
        launchFrameWithSeams({ window, document: {}, onError });
      }
    };
    launchFrameWithSeams({ window, document: {}, onError });
    expect(heard).toEqual(['composer construction failed']);
  });
});
