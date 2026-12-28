// @vitest-environment jsdom
import { forgetRecentReplacements, isSensitiveInput } from '@bugsee/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringSource, type MutationObserverCtor } from './obscuring-source';

// #909: the source latches every change of the document itself, so it covers the browser's latch watch while, and only
// while, it observes and latches.
const log = vi.hoisted(() => [] as string[]);
const followed = vi.hoisted(() => [] as unknown[]);
vi.mock('@bugsee/core', async (original) => ({
  ...(await original<typeof import('@bugsee/core')>()),
  coverSensitiveLatch: vi.fn((target: unknown) => {
    log.push(target === document ? 'cover' : 'cover?');
    return {
      latched: () => log.push('latched'),
      follow: (root: unknown) => void followed.push(root),
      release: () => log.push('release'),
    };
  }),
}));

let deliver: (records: unknown) => void = () => {};
const observer = (refuse = false): MutationObserverCtor =>
  class {
    constructor(fire: (records: unknown) => void) {
      deliver = fire;
    }
    observe(): void {
      if (refuse) throw new Error('refused');
      log.push('observe');
    }
    disconnect(): void {
      log.push('disconnect');
    }
  } as never;

const source = (opts: { refuse?: boolean; onDomChange?: () => void } = {}) =>
  createObscuringSource({
    document,
    onChange: () => {},
    onError: () => {},
    mutationObserver: observer(opts.refuse),
    ...(opts.onDomChange === undefined ? {} : { onDomChange: opts.onDomChange }),
  });

/** A password field replaced by a text one, as records. */
const swap = () => {
  const old = document.createElement('input');
  old.type = 'password';
  const next = document.createElement('input');
  document.body.replaceChildren(next);
  const records = [
    { type: 'childList', target: document.body, addedNodes: [next], removedNodes: [old] },
  ];
  return { next, records };
};

beforeEach(() => {
  forgetRecentReplacements();
  log.length = 0;
  followed.length = 0;
  document.body.replaceChildren();
});

describe('the obscuring source covers the latch watch', () => {
  it('from the moment it observes until it stops, ending before it disconnects', () => {
    const src = source();
    src.start();
    expect(log).toEqual(['observe', 'cover']);
    log.length = 0;
    src.stop();
    expect(log).toEqual(['release', 'disconnect']);
    log.length = 0;
    src.stop();
    expect(log).toEqual([]);
  });

  it('not at all when it could not observe', () => {
    const src = source({ refuse: true });
    src.start();
    expect(log).toEqual([]);
    src.stop();
  });

  it('not at all on a host without a MutationObserver', () => {
    vi.stubGlobal('MutationObserver', undefined);
    try {
      const src = createObscuringSource({ document, onChange: () => {}, onError: () => {} });
      src.start();
      expect(log).toEqual([]);
      src.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('says it latched only after it did, and before anything else sees the delivery', () => {
    const { next, records } = swap();
    const src = source({
      onDomChange: () => void log.push(`changed, latched: ${isSensitiveInput(next)}`),
    });
    src.start();
    log.length = 0;
    deliver(records);
    expect(log).toEqual(['latched', 'changed, latched: true']);
    src.stop();
  });

  it('ends the cover on a throw after the latch too', () => {
    const src = source({
      onDomChange: () => {
        throw new Error('consumer');
      },
    });
    src.start();
    log.length = 0;
    deliver(swap().records);
    expect(log).toEqual(['latched', 'release']);
    src.stop();
  });

  it('ends the cover, without saying it latched, when latching threw', () => {
    const src = source();
    src.start();
    log.length = 0;
    deliver([
      {
        get type(): never {
          throw new Error('hostile');
        },
        attributeName: 'type',
      },
    ]);
    expect(log).toEqual(['release']);
    src.stop();
    expect(log).toEqual(['release', 'disconnect']);
  });

  it('hands on the roots it has when it covers, and those it finds afterwards', () => {
    const shadowed = () => {
      const host = document.createElement('div');
      const root = host.attachShadow({ mode: 'open' });
      document.body.append(host);
      return { host, root };
    };
    const before = shadowed();
    const src = source();
    src.start();
    expect(followed).toContain(before.root);
    const after = shadowed();
    deliver([
      { type: 'childList', target: document.body, addedNodes: [after.host], removedNodes: [] },
    ]);
    expect(followed).toContain(after.root);
    src.stop();
  });

  it('covers again after a restart', () => {
    const src = source();
    src.start();
    src.stop();
    log.length = 0;
    src.start();
    expect(log).toContain('cover');
    src.stop();
  });
});
