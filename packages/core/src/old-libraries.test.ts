import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonTree } from './bounded-json';
import { createMemoryBody } from './bundle-body';
import { composeFrameEnrichers, type FrameEnricher } from './crash';

// Stand-ins for what Prototype.js does to built-ins on the page (no third-party code here).
afterEach(() => {
  vi.restoreAllMocks();
  delete (Object.prototype as { toJSON?: unknown }).toJSON;
  delete (Array.prototype as unknown as { toJSON?: unknown }).toJSON;
});

/** Prototype 1.5 and 1.6.0.3: `reduce` answers the list itself, or its one member. */
const oldReduce = function (this: unknown[]): unknown {
  return this.length > 1 ? this : this[0];
};

describe('a page that replaced Array.prototype.reduce (#935)', () => {
  it('still chains the frame enrichers, each seeing what the previous added', () => {
    const add =
      (name: string): FrameEnricher =>
      (_error, frames) => [...frames, { function: name } as never];
    const enrich = composeFrameEnrichers([add('a'), add('b')]) as FrameEnricher;
    vi.spyOn(Array.prototype, 'reduce').mockImplementation(oldReduce as never);
    expect(enrich(new Error('x'), [], {} as never)).toEqual([{ function: 'a' }, { function: 'b' }]);
  });

  it('still adds up the length of a body in chunks', () => {
    vi.spyOn(Array.prototype, 'reduce').mockImplementation(oldReduce as never);
    const body = createMemoryBody([new Uint8Array([1, 2]), new Uint8Array([3])]);
    expect(body.size).toBe(3);
  });
});

describe('a page that put a toJSON on a prototype (#912)', () => {
  it('ignores two different ones, one on each prototype', () => {
    (Object.prototype as { toJSON?: unknown }).toJSON = () => 'OBJECT';
    (Array.prototype as unknown as { toJSON?: unknown }).toJSON = () => 'ARRAY';
    expect(jsonTree({ labels: ['a'] })).toEqual({ labels: ['a'] });
  });

  it.each([
    ['Object', Object.prototype],
    ['Array', Array.prototype],
  ])('%s: the tree of a report is built from the values themselves', (_name, proto) => {
    (proto as { toJSON?: unknown }).toJSON = () => 'PAGE';
    const value = { labels: ['a'], own: { toJSON: () => 'mine' }, when: new Date(0) };
    expect(jsonTree(value)).toEqual({
      labels: ['a'],
      own: 'mine',
      when: '1970-01-01T00:00:00.000Z',
    });
  });
});
