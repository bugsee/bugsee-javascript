import { describe, expect, it, vi } from 'vitest';
import { canvasWorkerBlocked } from './trusted-types-worker';

describe('canvasWorkerBlocked (asks the recorder whether its real worker can be built)', () => {
  it.each([
    {},
    { trustedTypes: null },
    { trustedTypes: undefined },
  ])('is false and never probes when the page has no Trusted Types (%j)', (win) => {
    const probe = vi.fn(() => false);
    expect(canvasWorkerBlocked(win, probe)).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });

  it('is false, without probing, when there is no window at all', () => {
    const probe = vi.fn(() => false);
    expect(canvasWorkerBlocked(undefined, probe)).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });

  it('is false when the recorder can build the worker', () => {
    const probe = vi.fn(() => true);
    expect(canvasWorkerBlocked({ trustedTypes: {} }, probe)).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('is true when the recorder cannot', () => {
    expect(canvasWorkerBlocked({ trustedTypes: {} }, () => false)).toBe(true);
  });

  it('is true when the probe throws', () => {
    expect(
      canvasWorkerBlocked({ trustedTypes: {} }, () => {
        throw new Error('boom');
      }),
    ).toBe(true);
  });

  it('a throwing trustedTypes getter is reported, and counts as a page without Trusted Types', () => {
    const boom = new Error('hostile getter');
    const win = {
      get trustedTypes(): unknown {
        throw boom;
      },
    };
    const onError = vi.fn();
    const probe = vi.fn(() => false);
    expect(canvasWorkerBlocked(win, probe, onError)).toBe(false);
    expect(onError).toHaveBeenCalledWith(boom);
    expect(probe).not.toHaveBeenCalled();
  });
});
