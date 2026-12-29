import { coverSensitiveLatch, forgetRecentReplacements, isSensitiveInput } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { drainSensitiveTypeFlips, watchSensitiveTypeFlips } from './sensitive-latch-watch';

/** Stand-in platform lists and the length the platform would give each (see `listLength`). */
const listed = vi.hoisted(() => {
  const lengths = new WeakMap<object, number>();
  class NodeList {
    get length(): number {
      const n = lengths.get(this);
      if (n === undefined) throw new TypeError('Illegal invocation');
      return n;
    }
  }
  (globalThis as { NodeList?: unknown }).NodeList ??= NodeList;
  return lengths;
});

/** Stand-in platform `Node`: its `getRootNode` answers `root` and lists who was asked. */
const platform = vi.hoisted(() => {
  const asked: unknown[] = [];
  class Node {
    root: unknown;
    getRootNode(): unknown {
      asked.push(this);
      return this.root;
    }
  }
  (globalThis as { Node?: unknown }).Node = Node;
  return { asked, Node };
});

type Rec = { attributeName: string; oldValue: string | null; target: unknown };

/** A controllable MutationObserver: `deliver` is the microtask callback, `pending` what `takeRecords` hands over. */
function fakeObserver() {
  const instances: Array<{
    observe: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    deliver(records: Rec[]): void;
    pending: Rec[];
  }> = [];
  class Observer {
    pending: Rec[] = [];
    observe = vi.fn();
    // like a real MutationObserver, disconnecting discards whatever is still queued
    disconnect = vi.fn(() => {
      this.pending = [];
    });
    constructor(readonly callback: (records: Rec[]) => void) {
      instances.push(this as never);
    }
    deliver(records: Rec[]) {
      this.callback(records);
    }
    takeRecords() {
      const out = this.pending;
      this.pending = [];
      return out;
    }
  }
  return { Observer, instances };
}

/** An element whose `matches` answers the shared selector from its CURRENT `type`, like the browser would. */
const field = (type: string, show = false) => {
  const node = {
    type,
    show,
    matches(selector: string) {
      if (selector === '.bugsee-show') return node.show;
      return selector.split(',').some((m) => m === `[type="${node.type}" i]`);
    },
  };
  return node;
};

describe('watchSensitiveTypeFlips', () => {
  it('observes `type` only, subtree, with the old value, on the target', () => {
    const { Observer, instances } = fakeObserver();
    const target = {};
    watchSensitiveTypeFlips({ target, observer: Observer as never });
    expect(instances).toHaveLength(1);
    expect(instances[0]?.observe).toHaveBeenCalledWith(target, {
      childList: true, // a toggle that replaces the input is a removal plus an addition (#773)
      attributes: true,
      attributeFilter: ['type'],
      attributeOldValue: true,
      subtree: true,
    });
  });

  it('latches a delivered password -> text flip, so the field stays sensitive', () => {
    const { Observer, instances } = fakeObserver();
    const release = watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    const input = field('text'); // already flipped: nothing has asked about it
    expect(isSensitiveInput(input)).toBe(false);
    instances[0]?.deliver([{ attributeName: 'type', oldValue: 'password', target: input }]);
    expect(isSensitiveInput(input)).toBe(true);
    release();
  });

  it('latches the input that replaces a secret one, from a delivered and from a drained batch (#773)', () => {
    const { Observer, instances } = fakeObserver();
    const release = watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    const parent = {};
    const batch = (next: unknown) => [
      {
        type: 'childList',
        target: parent,
        removedNodes: [{ ...field('password'), localName: 'input' }],
        addedNodes: [],
      },
      { type: 'childList', target: parent, removedNodes: [], addedNodes: [next] },
    ];
    const delivered = { ...field('text'), localName: 'input' };
    instances[0]?.deliver(batch(delivered) as never);
    expect(isSensitiveInput(delivered)).toBe(true);
    const drained = { ...field('text'), localName: 'input' };
    (instances[0] as { pending: unknown[] }).pending = batch(drained);
    drainSensitiveTypeFlips();
    expect(isSensitiveInput(drained)).toBe(true);
    const unrelated = { ...field('text'), localName: 'input' };
    instances[0]?.deliver([
      { type: 'childList', target: {}, removedNodes: [], addedNodes: [unrelated] },
    ] as never);
    expect(isSensitiveInput(unrelated)).toBe(false);
    release();
  });

  it('does not latch a flip from a benign type', () => {
    const { Observer, instances } = fakeObserver();
    const release = watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    const input = field('text');
    instances[0]?.deliver([{ attributeName: 'type', oldValue: 'search', target: input }]);
    expect(isSensitiveInput(input)).toBe(false);
    release();
  });

  it('is shared per target and reference-counted: the last release disconnects, a repeat release is a no-op', () => {
    const { Observer, instances } = fakeObserver();
    const target = {};
    const a = watchSensitiveTypeFlips({ target, observer: Observer as never });
    const b = watchSensitiveTypeFlips({ target, observer: Observer as never });
    expect(instances).toHaveLength(1);
    a();
    a(); // idempotent: must not take b's share
    expect(instances[0]?.disconnect).not.toHaveBeenCalled();
    b();
    expect(instances[0]?.disconnect).toHaveBeenCalledTimes(1);
    // a new watch after full release builds a fresh observer
    watchSensitiveTypeFlips({ target, observer: Observer as never })();
    expect(instances).toHaveLength(2);
  });

  it('drain latches records that were not delivered yet (a flip in the same task)', () => {
    const { Observer, instances } = fakeObserver();
    const release = watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    const input = field('text');
    instances[0]?.pending.push({ attributeName: 'type', oldValue: 'password', target: input });
    drainSensitiveTypeFlips();
    expect(isSensitiveInput(input)).toBe(true);
    release();
  });

  it('the last release latches records still queued (a flip in the same task as stop) before it disconnects', () => {
    const { Observer, instances } = fakeObserver();
    const release = watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    const input = field('text');
    instances[0]?.pending.push({ attributeName: 'type', oldValue: 'password', target: input });
    release();
    expect(instances[0]?.disconnect).toHaveBeenCalledTimes(1);
    expect(isSensitiveInput(input)).toBe(true); // the record was not discarded with the observer
  });

  it('a release that cannot drain still disconnects', () => {
    const { Observer, instances } = fakeObserver();
    const release = watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    (instances[0] as unknown as { takeRecords: () => never }).takeRecords = () => {
      throw new Error('host');
    };
    expect(() => release()).not.toThrow();
    expect(instances[0]?.disconnect).toHaveBeenCalledTimes(1);
  });

  it('drain never throws when the observer cannot be drained', () => {
    const { Observer, instances } = fakeObserver();
    const release = watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    const take = vi.fn(() => {
      throw new Error('host');
    });
    (instances[0] as unknown as { takeRecords: () => never }).takeRecords = take;
    expect(() => drainSensitiveTypeFlips()).not.toThrow();
    expect(take).toHaveBeenCalledTimes(1);
    release();
  });

  it('drain does nothing once released (it no longer reaches the disconnected observer)', () => {
    const { Observer, instances } = fakeObserver();
    const release = watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    const take = vi.fn(() => []);
    (instances[0] as unknown as { takeRecords: () => unknown[] }).takeRecords = take;
    release(); // (the release itself drains once before it disconnects)
    take.mockClear();
    drainSensitiveTypeFlips();
    expect(take).not.toHaveBeenCalled();
  });

  it('is inert (returns a no-op release) without a target or an observer', () => {
    const { Observer } = fakeObserver();
    expect(() => watchSensitiveTypeFlips({ observer: Observer as never })()).not.toThrow(); // node: no document
    expect(() => watchSensitiveTypeFlips({ target: {} })()).not.toThrow(); // node: no MutationObserver
  });

  it('is inert when constructing or observing throws', () => {
    class Boom {
      constructor() {
        throw new Error('no');
      }
    }
    expect(() => watchSensitiveTypeFlips({ target: {}, observer: Boom as never })()).not.toThrow();
    class NoObserve {
      observe() {
        throw new Error('no');
      }
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
    const target = {};
    expect(() => watchSensitiveTypeFlips({ target, observer: NoObserve as never })()).not.toThrow();
    // and a failed start left nothing registered: a working observer can still be installed on the same target
    const { Observer, instances } = fakeObserver();
    watchSensitiveTypeFlips({ target, observer: Observer as never })();
    expect(instances).toHaveLength(1);
  });
});

describe('open shadow roots (#803 item 4)', () => {
  /** A fake element hosting an OPEN shadow root (no native Element in this env: the property is read). */
  const host = () => {
    const root = { querySelectorAll: () => [] as unknown[] };
    return {
      root,
      node: { nodeType: 1, shadowRoot: root, querySelectorAll: () => [] as unknown[] },
    };
  };

  it('observes the open shadow roots already under the target when it starts', () => {
    const { Observer, instances } = fakeObserver();
    const h = host();
    const target = { querySelectorAll: () => [h.node] };
    watchSensitiveTypeFlips({ target, observer: Observer as never });
    expect(instances[0]?.observe).toHaveBeenCalledTimes(2);
    expect(instances[0]?.observe).toHaveBeenLastCalledWith(
      h.root,
      expect.objectContaining({ childList: true, subtree: true }),
    );
  });

  it('observes the open shadow root of a node ADDED later, once, however often it is added again', () => {
    const { Observer, instances } = fakeObserver();
    const h = host();
    watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    const record = { type: 'childList', target: {}, addedNodes: [h.node], removedNodes: [] };
    instances[0]?.deliver([record] as never);
    instances[0]?.deliver([record] as never);
    expect(instances[0]?.observe).toHaveBeenCalledTimes(2); // the target + the new root, once
    expect(instances[0]?.observe).toHaveBeenLastCalledWith(h.root, expect.anything());
  });

  it('a record whose target is inside the observed shadow root latches like one from the document (a flip inside a custom element)', () => {
    const { Observer, instances } = fakeObserver();
    const h = host();
    const f = field('text');
    watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    const inst = instances[0];
    inst?.deliver([
      { type: 'childList', target: {}, addedNodes: [h.node], removedNodes: [] },
    ] as never);
    expect(inst?.observe).toHaveBeenLastCalledWith(h.root, expect.anything());
    inst?.deliver([{ attributeName: 'type', oldValue: 'password', target: f }] as never);
    expect(isSensitiveInput(f)).toBe(true);
  });

  it('looks at no more than 64 added nodes per delivery', () => {
    const { Observer, instances } = fakeObserver();
    watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    const hosts = Array.from({ length: 70 }, () => host());
    instances[0]?.deliver([
      { type: 'childList', target: {}, addedNodes: hosts.map((h) => h.node), removedNodes: [] },
    ] as never);
    expect(instances[0]?.observe).toHaveBeenCalledTimes(1 + 64);
  });

  it('drains and releases with the roots too (the pending records of the last stop are still latched)', () => {
    const { Observer, instances } = fakeObserver();
    const h = host();
    const release = watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    const inst = instances[0];
    if (inst === undefined) throw new Error('no observer');
    inst.pending = [
      { type: 'childList', target: {}, addedNodes: [h.node], removedNodes: [] },
    ] as never;
    drainSensitiveTypeFlips();
    expect(inst.observe).toHaveBeenLastCalledWith(h.root, expect.anything());
    release();
    expect(inst.disconnect).toHaveBeenCalledTimes(1);
    // a fresh watch has its own set: the same root is observed again
    watchSensitiveTypeFlips({
      target: { querySelectorAll: () => [h.node] },
      observer: Observer as never,
    });
    expect(instances[1]?.observe).toHaveBeenLastCalledWith(h.root, expect.anything());
  });

  it('a root the observer refuses is skipped, not thrown', () => {
    const { Observer, instances } = fakeObserver();
    const h = host();
    watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    const inst = instances[0];
    if (inst === undefined) throw new Error('no observer');
    inst.observe.mockImplementation(() => {
      throw new Error('refused');
    });
    expect(() =>
      inst.deliver([
        { type: 'childList', target: {}, addedNodes: [h.node], removedNodes: [] },
      ] as never),
    ).not.toThrow();
  });

  it('a root the observer refuses does not stop the others, and is tried again at the next sight', () => {
    const { Observer, instances } = fakeObserver();
    const bad = host();
    const good = host();
    watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    const inst = instances[0];
    if (inst === undefined) throw new Error('no observer');
    let refuse = true;
    inst.observe.mockImplementation((t: unknown) => {
      if (refuse && t === bad.root) throw new Error('refused');
    });
    const record = {
      type: 'childList',
      target: {},
      addedNodes: [bad.node, good.node],
      removedNodes: [],
    };
    inst.deliver([record] as never);
    expect(inst.observe).toHaveBeenCalledWith(good.root, expect.anything());
    refuse = false;
    inst.deliver([record] as never);
    expect(inst.observe.mock.calls.filter(([t]) => t === bad.root)).toHaveLength(2);
    expect(inst.observe.mock.calls.filter(([t]) => t === good.root)).toHaveLength(1);
  });
});

// A page may replace how a list iterates (#907): the watch walks the records and their node lists by index.
describe('watchSensitiveTypeFlips reads lists by index', () => {
  const uniterable = <T>(...items: T[]): T[] =>
    Object.assign([...items], {
      [Symbol.iterator]: () => [][Symbol.iterator]() as ArrayIterator<T>,
    });

  it('latches a flip and observes an added node’s shadow root though the lists iterate as empty', () => {
    const { Observer, instances } = fakeObserver();
    const release = watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    const input = field('text');
    const root = { querySelectorAll: () => [] };
    const host = { nodeType: 1, shadowRoot: root, querySelectorAll: () => [] };
    instances[0]?.deliver(
      uniterable<unknown>(
        { type: 'attributes', attributeName: 'type', oldValue: 'password', target: input },
        { type: 'childList', target: {}, addedNodes: uniterable(host), removedNodes: uniterable() },
      ) as Rec[],
    );
    expect(isSensitiveInput(input)).toBe(true);
    expect(instances[0]?.observe).toHaveBeenCalledWith(root, expect.anything());
    release();
  });

  it('counts an added list as core does, not by a `length` the page answers', () => {
    const { Observer, instances } = fakeObserver();
    const release = watchSensitiveTypeFlips({ target: {}, observer: Observer as never });
    const root = { querySelectorAll: () => [] };
    const host = { nodeType: 1, shadowRoot: root, querySelectorAll: () => [] };
    const list = { 0: host, length: 0 };
    listed.set(list, 1);
    instances[0]?.deliver([
      { type: 'childList', target: {}, addedNodes: list, removedNodes: [] },
    ] as unknown as Rec[]);
    expect(instances[0]?.observe).toHaveBeenCalledWith(root, expect.anything());
    release();
  });
});

// Another observer that sees the same document and latches it (the WebView's obscuring source) covers the watch: the
// watch then keeps what it is given and latches it only if nobody else did.
describe('coverSensitiveLatch (#909)', () => {
  const el = (localName: string, type = '') => ({
    nodeType: 1,
    localName,
    type,
    querySelectorAll: () => [],
    getAttribute: () => null,
    matches: (selector: string) => selector.split(',').includes(`[type="${type}" i]`),
  });
  /** A secret field replaced by a text one: what the replacement latch hands on. */
  const swap = (root: object | undefined = undefined) => {
    const next = el('input', 'text');
    const records = [
      {
        type: 'childList',
        target: { getRootNode: () => root ?? last },
        addedNodes: [next],
        removedNodes: [el('input', 'password')],
      },
    ] as unknown as Rec[];
    return { next, records };
  };
  /** The target of the watch made last: where `swap` puts its records unless told otherwise. */
  let last: object = {};
  const watched = (target: object = {}) => {
    last = target;
    forgetRecentReplacements();
    const { Observer, instances } = fakeObserver();
    const release = watchSensitiveTypeFlips({ target, observer: Observer as never });
    return { target, release, observer: instances[0] as NonNullable<(typeof instances)[0]> };
  };

  it('keeps a delivery while covered and latches it when it is drained', () => {
    const w = watched();
    const cover = coverSensitiveLatch(w.target);
    const first = swap();
    const second = swap();
    w.observer.deliver(first.records);
    w.observer.deliver(second.records);
    expect([isSensitiveInput(first.next), isSensitiveInput(second.next)]).toEqual([false, false]);
    drainSensitiveTypeFlips();
    expect([isSensitiveInput(first.next), isSensitiveInput(second.next)]).toEqual([true, true]);
    const late = swap();
    (first.records as unknown[]).push(...late.records);
    drainSensitiveTypeFlips(); // what was latched is let go: it is not read again
    expect(isSensitiveInput(late.next)).toBe(false);
    cover.release();
    w.release();
  });

  it('latches a type flip at once, covered or not', () => {
    const w = watched();
    const cover = coverSensitiveLatch(w.target);
    const input = field('text');
    w.observer.deliver([{ attributeName: 'type', oldValue: 'password', target: input }]);
    expect(isSensitiveInput(input)).toBe(true);
    cover.release();
    w.release();
  });

  it('forgets what it kept once the coverer says it has latched', () => {
    const w = watched();
    const cover = coverSensitiveLatch(w.target);
    const { next, records } = swap();
    w.observer.deliver(records);
    cover.latched();
    drainSensitiveTypeFlips();
    cover.release();
    expect(isSensitiveInput(next)).toBe(false); // the coverer latched it (here: nobody, so that it shows)
    w.release();
  });

  it('still drains what was not delivered yet while covered', () => {
    const w = watched();
    const cover = coverSensitiveLatch(w.target);
    const { next, records } = swap();
    w.observer.pending = records;
    drainSensitiveTypeFlips();
    expect(isSensitiveInput(next)).toBe(true);
    cover.release();
    w.release();
  });

  it('latches what it kept when the last cover ends, looks for the shadow roots that are there now, and is itself again', () => {
    const root = { querySelectorAll: () => [] };
    const target = { nodeType: 1, shadowRoot: null as unknown, querySelectorAll: () => [] };
    const w = watched(target);
    const one = coverSensitiveLatch(target);
    const two = coverSensitiveLatch(target);
    const kept = swap();
    w.observer.deliver(kept.records);
    target.shadowRoot = root; // it arrived while covered
    one.release();
    one.release(); // idempotent: the other cover still stands
    expect(isSensitiveInput(kept.next)).toBe(false);
    expect(w.observer.observe).not.toHaveBeenCalledWith(root, expect.anything());
    two.release();
    expect(isSensitiveInput(kept.next)).toBe(true);
    expect(w.observer.observe).toHaveBeenCalledWith(root, expect.anything());
    const after = swap();
    w.observer.deliver(after.records);
    expect(isSensitiveInput(after.next)).toBe(true);
    w.release();
  });

  it('covers a watch started later, and no other target', () => {
    const target = {};
    const cover = coverSensitiveLatch(target);
    const w = watched(target);
    const covered = swap();
    w.observer.deliver(covered.records);
    expect(isSensitiveInput(covered.next)).toBe(false);
    const other = watched();
    const free = swap();
    other.observer.deliver(free.records);
    expect(isSensitiveInput(free.next)).toBe(true);
    cover.release();
    w.release();
    other.release();
  });

  it('latches what it kept when the watch itself is released', () => {
    const w = watched();
    const cover = coverSensitiveLatch(w.target);
    const { next, records } = swap();
    w.observer.deliver(records);
    w.release();
    expect(isSensitiveInput(next)).toBe(true);
    cover.latched(); // no watch: nothing to do
    cover.release();
  });

  it('latches what is queued when a cover begins: the coverer never saw it', () => {
    const w = watched();
    const { next, records } = swap();
    w.observer.pending = records;
    const cover = coverSensitiveLatch(w.target);
    expect(isSensitiveInput(next)).toBe(true);
    cover.release();
    w.release();
  });

  it('latches what is queued when the last cover ends', () => {
    const w = watched();
    const cover = coverSensitiveLatch(w.target);
    const { next, records } = swap();
    w.observer.pending = records;
    cover.release();
    expect(isSensitiveInput(next)).toBe(true);
    w.release();
  });

  it.each([
    'drain',
    'release',
    'uncover',
  ])('latches what it kept though the observer cannot be drained (%s)', (how) => {
    const w = watched();
    const cover = coverSensitiveLatch(w.target);
    const { next, records } = swap();
    w.observer.deliver(records);
    (w.observer as unknown as { takeRecords: () => never }).takeRecords = () => {
      throw new Error('host');
    };
    if (how === 'drain') drainSensitiveTypeFlips();
    if (how === 'release') w.release();
    if (how === 'uncover') cover.release();
    expect(isSensitiveInput(next)).toBe(true);
    cover.release();
    w.release();
  });

  it('keeps nothing from an observer that could not be drained when a cover began', () => {
    const w = watched();
    (w.observer as unknown as { takeRecords: () => never }).takeRecords = () => {
      throw new Error('host');
    };
    const cover = coverSensitiveLatch(w.target);
    const { next, records } = swap(); // (what was queued arrives as an ordinary delivery)
    w.observer.deliver(records);
    cover.latched();
    expect(isSensitiveInput(next)).toBe(true);
    cover.release();
    w.release();
  });

  it('latches the other kept deliveries when one of them cannot be read', () => {
    const w = watched();
    const cover = coverSensitiveLatch(w.target);
    const bad = swap();
    const good = swap();
    w.observer.deliver(bad.records);
    w.observer.deliver(good.records);
    Object.defineProperty(bad.records, 'length', { value: 1 });
    Object.defineProperty(bad.records, '0', {
      get: () => {
        throw new Error('hostile');
      },
    });
    expect(() => drainSensitiveTypeFlips()).not.toThrow();
    expect(isSensitiveInput(good.next)).toBe(true);
    cover.release();
    w.release();
  });

  it.each([
    ['in a shadow root', () => ({ host: true }) as object],
    ['in a detached tree', () => ({ nodeType: 1 }) as object],
  ])('latches a delivery from %s at once: the coverer may not see it', (_, root) => {
    const w = watched();
    const cover = coverSensitiveLatch(w.target);
    const inside = swap();
    const outside = swap(root());
    // one record outside the document is enough for the whole delivery: the pair may straddle the two
    w.observer.deliver([...inside.records, ...outside.records]);
    expect(isSensitiveInput(outside.next)).toBe(true);
    cover.release();
    w.release();
  });

  it.each([
    ['has no root to ask', {}],
    [
      'cannot say where it is',
      {
        getRootNode: () => {
          throw new Error('hostile');
        },
      },
    ],
  ])('latches at once a delivery whose target %s', (_, target) => {
    const w = watched();
    const cover = coverSensitiveLatch(w.target);
    const { next, records } = swap();
    (records[0] as { target: unknown }).target = target;
    w.observer.deliver(records);
    expect(isSensitiveInput(next)).toBe(true);
    cover.release();
    w.release();
  });

  /** A platform node in the tree of `root`. */
  const nodeIn = (root: unknown) => Object.assign(new platform.Node(), { root });
  /** One delivery while covered: a swap, then a record on each of `targets`. Kept (not latched) if all are in the tree. */
  const covered = (targets: (tree: object) => unknown[]) => {
    const w = watched();
    const cover = coverSensitiveLatch(w.target);
    const { next, records } = swap();
    const list = targets(w.target);
    (records[0] as { target: unknown }).target = list[0];
    for (let i = 1; i < list.length; i += 1) {
      (records as unknown[]).push({ type: 'childList', target: list[i] });
    }
    platform.asked.length = 0;
    w.observer.deliver(records);
    const kept = !isSensitiveInput(next);
    const asked = [...platform.asked];
    cover.release();
    w.release();
    return { kept, asked, list };
  };

  it('asks a platform node where it is once for records that follow each other', () => {
    const { kept, asked, list } = covered((tree) => {
      const a = nodeIn(tree);
      const b = nodeIn(tree);
      return [a, a, a, b, b, a];
    });
    expect(kept).toBe(true);
    expect(asked).toEqual([list[0], list[3], list[5]]);
  });

  it.each([
    ['in a shadow root', {}],
    ['detached', undefined],
  ])('latches at once when a target %s follows a run of one inside', (_, root) => {
    const { kept } = covered((tree) => {
      const inside = nodeIn(tree);
      return [inside, inside, nodeIn(root)];
    });
    expect(kept).toBe(false);
  });

  it('asks a node with its own `getRootNode` for every record, as the answer may change', () => {
    let calls = 0;
    const { kept } = covered((tree) => {
      const node = { getRootNode: () => (++calls < 3 ? tree : {}) };
      return [node, node, node];
    });
    expect(calls).toBe(3);
    expect(kept).toBe(false);
  });

  it('judges the method it called, where each read of it answers another', () => {
    let reads = 0;
    const { kept, asked, list } = covered((tree) => {
      const node = Object.defineProperty(nodeIn(tree), 'getRootNode', {
        get: () =>
          ++reads === 1
            ? () => tree
            : reads === 2
              ? platform.Node.prototype.getRootNode
              : () => ({}),
      });
      return [node, node];
    });
    expect(kept).toBe(true);
    expect(asked).toEqual([list[0]]); // the second record asks the platform's: the first one's answer was not its
    expect(reads).toBe(2);
  });

  it('reads the method for every record, after the platform’s has answered for the node too', () => {
    let reads = 0;
    const { kept } = covered((tree) => {
      const node = Object.defineProperty(nodeIn(tree), 'getRootNode', {
        get: () =>
          ++reads === 1
            ? () => tree
            : reads === 2
              ? platform.Node.prototype.getRootNode
              : () => ({}),
      });
      return [node, node, node];
    });
    expect(reads).toBe(3);
    expect(kept).toBe(false); // the third answer says the node left the tree
  });

  it('asks a platform node again after another node’s own method has run', () => {
    let inside = true;
    const { kept } = covered((tree) => {
      const a = nodeIn(tree);
      const moving = {
        getRootNode: () => {
          if (inside) a.root = {}; // what a page's own method may do
          inside = false;
          return tree;
        },
      };
      return [a, moving, a];
    });
    expect(kept).toBe(false);
  });

  it.each([undefined, null])('latches at once a delivery whose first target is %s', (target) => {
    expect(covered(() => [target]).kept).toBe(false);
  });

  it('puts the observer, once, on each root the coverer follows', () => {
    const w = watched();
    const cover = coverSensitiveLatch(w.target);
    const root = {};
    cover.follow(root);
    cover.follow(root);
    cover.follow(null);
    expect(w.observer.observe.mock.calls.map(([at]) => at)).toEqual([w.target, root]);
    cover.release();
    w.release();
  });

  it('walks no added node while covered: the coverer hands it the roots', () => {
    const root = { querySelectorAll: () => [] };
    const w = watched();
    const cover = coverSensitiveLatch(w.target);
    const added = [{ nodeType: 1, shadowRoot: root, querySelectorAll: () => [] }];
    listed.set(added, 1);
    w.observer.deliver([
      { type: 'childList', target: { getRootNode: () => w.target }, addedNodes: added },
    ] as unknown as Rec[]);
    expect(w.observer.observe).not.toHaveBeenCalledWith(root, expect.anything());
    cover.release();
    w.release();
  });

  it('is not revived by a cover that ends after the watch was released', () => {
    const root = { querySelectorAll: () => [] };
    const target = { nodeType: 1, shadowRoot: null as unknown, querySelectorAll: () => [] };
    const w = watched(target);
    const cover = coverSensitiveLatch(target);
    w.release();
    target.shadowRoot = root;
    cover.release();
    expect(w.observer.observe).not.toHaveBeenCalledWith(root, expect.anything());
  });
});
