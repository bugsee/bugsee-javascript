import { describeNodeLabel, isMaskedTarget } from '@bugsee/browser';
import { onCLS, onLCP, type WebVitalsEnv } from '@bugsee/performance';
import { describe, expect, it } from 'vitest';

// Integration: the umbrella's real wiring hands @bugsee/performance the browser's MASKED describer
// (`describeNodeLabel`, built on the shared sensitive-field definition). A sensitive field that is the
// LCP element, or that shifted, must be named by its bare tag - never by id/class/value.

function observerEnv(type: string) {
  const cbs: ((l: { getEntries(): unknown[] }) => void)[] = [];
  const hidden: (() => void)[] = [];
  class PO {
    static supportedEntryTypes = [type];
    constructor(cb: (l: { getEntries(): unknown[] }) => void) {
      cbs.push(cb);
    }
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  const env: WebVitalsEnv = {
    PerformanceObserver: PO as never,
    performance: { now: () => 0, getEntriesByType: () => [] },
    queueMicrotask: (cb) => cb(),
    window: {
      addEventListener: (t: string, l: () => void) => {
        if (t === 'pagehide') hidden.push(l);
      },
    } as never,
    describeNode: (node) => describeNodeLabel(node),
    isNodeMasked: (node) => isMaskedTarget(node),
  };
  return {
    env,
    emit: (entries: unknown[]) => cbs[0]?.({ getEntries: () => entries }),
    hide: () => {
      for (const l of hidden) l();
    },
  };
}

const password = {
  tagName: 'INPUT',
  type: 'password',
  id: 'card-number',
  getAttribute: (n: string) => (n === 'class' ? 'secret-class' : null),
  value: 'hunter2',
  closest: () => null,
};
const hiddenSubtree = {
  tagName: 'DIV',
  id: 'account-balance',
  closest: (selector: string) => (selector === '[data-bugsee-hidden]' ? {} : null),
};
const replayBlocked = {
  tagName: 'IMG',
  id: 'user-4711-avatar',
  getAttribute: (n: string) => (n === 'class' ? 'user-4711 bugsee-block' : null),
  closest: (selector: string) => (selector.includes('.bugsee-block') ? {} : null),
};
const rrBlocked = {
  tagName: 'IMG',
  id: 'user-4711-avatar',
  getAttribute: (n: string) => (n === 'class' ? 'user-4711 rr-block' : null),
  closest: (selector: string) => (selector.includes('.rr-block') ? {} : null),
};
const plain = {
  tagName: 'IMG',
  id: 'hero',
  getAttribute: (n: string) => (n === 'class' ? 'big' : null),
  closest: () => null,
};

describe('LCP / CLS attribution masking (real describer)', () => {
  it('describes a sensitive input LCP element by its tag only, never its id or value', () => {
    const { env, emit, hide } = observerEnv('largest-contentful-paint');
    let label: string | undefined;
    let serialized = '';
    onLCP(env, (_m, a) => {
      label = a?.element;
      serialized = JSON.stringify(a);
    });
    emit([
      {
        name: '',
        entryType: 'largest-contentful-paint',
        startTime: 10,
        duration: 0,
        element: password,
      },
    ]);
    hide();
    expect(label).toBe('input');
    expect(serialized).not.toContain('card-number');
    expect(serialized).not.toContain('hunter2');
    expect(serialized).not.toContain('secret-class');
  });

  it('masks an element under a [data-bugsee-hidden] subtree, but names a plain one by selector', () => {
    const run = (element: unknown) => {
      const { env, emit, hide } = observerEnv('largest-contentful-paint');
      let label: string | undefined;
      onLCP(env, (_m, a) => {
        label = a?.element;
      });
      emit([
        { name: '', entryType: 'largest-contentful-paint', startTime: 10, duration: 0, element },
      ]);
      hide();
      return label;
    };
    expect(run(hiddenSubtree)).toBe('div');
    expect(run(plain)).toBe('img#hero.big');
  });

  it('reports the LCP image url for a plain element but never for a masked one', () => {
    const run = (element: unknown) => {
      const { env, emit, hide } = observerEnv('largest-contentful-paint');
      let url: string | undefined;
      onLCP(env, (_m, a) => {
        url = a?.url;
      });
      emit([
        {
          name: '',
          entryType: 'largest-contentful-paint',
          startTime: 10,
          duration: 0,
          element,
          url: 'https://cdn.example.com/files/jane-doe/id-card.png',
        },
      ]);
      hide();
      return url;
    };
    expect(run(plain)).toBe('https://cdn.example.com/files/jane-doe/id-card.png');
    expect(run(hiddenSubtree)).toBeUndefined();
    expect(run(password)).toBeUndefined();
    const throwingCheck = {
      tagName: 'IMG',
      closest: () => {
        throw new Error('bad selector');
      },
    };
    expect(run(throwingCheck)).toBeUndefined(); // fails closed
  });

  it('treats a replay .bugsee-block element as masked: bare-tag label, no url, bare tag in CLS sources', () => {
    const lcp = observerEnv('largest-contentful-paint');
    let attribution: { element?: string; url?: string } | undefined;
    onLCP(lcp.env, (_m, a) => {
      attribution = a;
    });
    lcp.emit([
      {
        name: '',
        entryType: 'largest-contentful-paint',
        startTime: 10,
        duration: 0,
        element: replayBlocked,
        url: 'https://cdn.example.com/u/4711/avatar.png',
      },
    ]);
    lcp.hide();
    expect(attribution?.element).toBe('img');
    expect(attribution).not.toHaveProperty('url');
    expect(JSON.stringify(attribution)).not.toContain('4711');

    const cls = observerEnv('layout-shift');
    let sources: string[] | undefined;
    onCLS(cls.env, (_m, a) => {
      sources = a?.largestShiftSources;
    });
    cls.emit([
      {
        name: '',
        entryType: 'layout-shift',
        startTime: 1,
        duration: 0,
        value: 0.3,
        hadRecentInput: false,
        sources: [{ node: replayBlocked }],
      },
    ]);
    cls.hide();
    expect(sources).toEqual(['img']);
  });

  it('treats an rrweb rr-block element as masked: bare-tag label, no url', () => {
    const lcp = observerEnv('largest-contentful-paint');
    let attribution: { element?: string; url?: string } | undefined;
    onLCP(lcp.env, (_m, a) => {
      attribution = a;
    });
    lcp.emit([
      {
        name: '',
        entryType: 'largest-contentful-paint',
        startTime: 10,
        duration: 0,
        element: rrBlocked,
        url: 'https://cdn.example.com/u/4711/avatar.png',
      },
    ]);
    lcp.hide();
    expect(attribution?.element).toBe('img');
    expect(attribution).not.toHaveProperty('url');
  });

  it('masks shifted sensitive nodes in CLS sources', () => {
    const { env, emit, hide } = observerEnv('layout-shift');
    let sources: string[] | undefined;
    onCLS(env, (_m, a) => {
      sources = a?.largestShiftSources;
    });
    emit([
      {
        name: '',
        entryType: 'layout-shift',
        startTime: 1,
        duration: 0,
        value: 0.3,
        hadRecentInput: false,
        sources: [
          {
            node: password,
            previousRect: { width: 9, height: 9 },
            currentRect: { width: 9, height: 9 },
          },
          {
            node: plain,
            previousRect: { width: 1, height: 1 },
            currentRect: { width: 1, height: 1 },
          },
        ],
      },
    ]);
    hide();
    expect(sources).toEqual(['input', 'img#hero.big']);
  });
});
