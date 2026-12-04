import type { NetworkSource } from '@bugsee/capture';
import type { FilterStore } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { respectingNetworkFilter } from './respecting-network-filter';

const source = () => {
  let listener: ((stage: string, event: unknown) => void) | undefined;
  const off = vi.fn();
  const s = {
    onAny: vi.fn((l: (stage: string, event: unknown) => void) => {
      listener = l;
      return off;
    }),
    marker: 'inherited',
  };
  return { s: s as unknown as NetworkSource, emit: (e: unknown) => listener?.('error', e), off };
};
const store = (network: unknown, onError = vi.fn()): FilterStore =>
  ({ network, onError }) as unknown as FilterStore;

describe('respectingNetworkFilter', () => {
  it('passes events through untouched when no filter is set (or no client is launched)', () => {
    const { s, emit } = source();
    const seen = vi.fn();
    respectingNetworkFilter(s, () => undefined).onAny(seen);
    emit({ url: 'https://a.test/' });
    respectingNetworkFilter(s, () => store(null)).onAny(seen);
    emit({ url: 'https://b.test/' });
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it('drops an event the filter vetoes, and hands on what the filter returns (as rewritten)', () => {
    const { s, emit } = source();
    const seen = vi.fn();
    const filter = (e: { url: string }) =>
      e.url.includes('payroll') ? null : { ...e, url: 'https://redacted.test/' };
    respectingNetworkFilter(s, () => store(filter)).onAny(seen);
    emit({ url: 'https://payroll.corp.internal/x' });
    expect(seen).not.toHaveBeenCalled();
    emit({ url: 'https://shop.test/x' });
    expect(seen).toHaveBeenCalledWith('error', { url: 'https://redacted.test/' });
  });

  it('a throwing filter drops the event and reports through the store sink', () => {
    const { s, emit } = source();
    const seen = vi.fn();
    const onError = vi.fn();
    const boom = new Error('filter bug');
    respectingNetworkFilter(s, () =>
      store(() => {
        throw boom;
      }, onError),
    ).onAny(seen);
    emit({ url: 'https://a.test/' });
    expect(seen).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('reads the filter live (one set after the subscription applies) and unsubscribes through the source', () => {
    const { s, emit, off } = source();
    let current: FilterStore | undefined;
    const seen = vi.fn();
    const stop = respectingNetworkFilter(s, () => current).onAny(seen);
    emit({ url: 'https://a.test/' });
    current = store(() => null);
    emit({ url: 'https://b.test/' });
    expect(seen).toHaveBeenCalledTimes(1);
    stop();
    expect(off).toHaveBeenCalledTimes(1);
  });

  it('keeps every other member of the source', () => {
    const { s } = source();
    expect((respectingNetworkFilter(s) as unknown as { marker: string }).marker).toBe('inherited');
  });

  it('hands the filter a COPY: an in-place mutation does not reach the capture pipeline', () => {
    const { s, emit } = source();
    const original = { url: 'https://a.test/' };
    respectingNetworkFilter(s, () =>
      store((e: { url: string }) => {
        e.url = 'mutated';
        return e;
      }),
    ).onAny(() => undefined);
    emit(original);
    expect(original.url).toBe('https://a.test/');
  });
});
