// @vitest-environment jsdom
// The top composer keeps what may still be painted covered until two frames have followed (#1021).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { FAIL_CLOSED_AREA } from './obscuring-source';
import { paintTrailFor } from './paint-trail';
import type { SecureArea } from './protocol';
import { getShadowTracker } from './shadow-roots';

// the engine's frames, pinned by the modules when they load: a test runs them
const engine = vi.hoisted(() => {
  const queue = new Map<number, () => void>();
  let next = 0;
  globalThis.requestAnimationFrame = ((callback: () => void) => {
    next += 1;
    queue.set(next, callback);
    return next;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((handle: number) => {
    queue.delete(handle);
  }) as typeof cancelAnimationFrame;
  return {
    queue,
    frame(): void {
      const run = [...queue.values()];
      queue.clear();
      for (const callback of run) callback();
    },
  };
});

getShadowTracker();

const made: Array<{ stop(): void }> = [];
beforeEach(() => {
  vi.useFakeTimers({ now: 10_000 });
  engine.queue.clear();
});
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

const place = (el: HTMLElement, at: { top: number }, size = 30) => {
  el.getBoundingClientRect = () =>
    ({ top: at.top, left: 40, bottom: at.top + size, right: 340 }) as DOMRect;
};
const field = (top: number) => {
  const el = document.createElement('input');
  el.type = 'password';
  const at = { top };
  place(el, at);
  document.body.appendChild(el);
  return { el, at };
};
const compose = (isTopFrame = true) => {
  const pushed: SecureArea[][] = [];
  const composer = createObscuringComposer({
    document,
    window,
    isTopFrame,
    onCompose: (areas) => void pushed.push(areas),
    paintTrail: paintTrailFor(window, document, 4096),
  });
  made.push(composer);
  composer.start();
  return { composer, pushed };
};
const tops = (areas: readonly SecureArea[] | undefined) => areas?.map((a) => a.top);
const frames = (): void => {
  engine.frame();
  engine.frame();
};

describe('a pull before the next paint (#1021)', () => {
  it.each([
    ['moved down', 20, 120],
    ['moved up', 120, 20],
  ])('answers old and new for a field %s, then the new alone', (_, from, to) => {
    const f = field(from);
    const c = compose();
    expect(tops(c.composer.snapshot())).toEqual([from]);
    frames();
    f.at.top = to;
    expect(tops(c.composer.snapshot())).toEqual([to, from]);
    frames();
    expect(tops(c.composer.snapshot())).toEqual([to]);
  });

  // the host pulls also where obscuring was never started (a failed probe): that channel says nothing on the wire
  it('answers pulls and posts nothing where it was never started', () => {
    const f = field(20);
    const pushed: SecureArea[][] = [];
    const composer = createObscuringComposer({
      document,
      window,
      isTopFrame: true,
      onCompose: (areas) => void pushed.push(areas),
      paintTrail: paintTrailFor(window, document, 4096),
    });
    made.push(composer);
    composer.snapshot();
    frames();
    f.el.remove();
    expect(tops(composer.snapshot())).toEqual([20]);
    frames();
    vi.advanceTimersByTime(1000);
    expect(pushed).toEqual([]);
  });

  it('keeps a removed field covered, and posts the narrower set after two frames', () => {
    const f = field(20);
    const c = compose();
    c.composer.snapshot();
    frames();
    f.el.remove();
    expect(tops(c.composer.snapshot())).toEqual([20]);
    engine.frame();
    expect(tops(c.composer.snapshot())).toEqual([20]);
    const posts = c.pushed.length;
    engine.frame();
    expect(c.pushed.length).toBe(posts);
    vi.advanceTimersByTime(500);
    expect(c.pushed.length).toBe(posts + 1);
    expect(c.pushed.at(-1)).toEqual([]);
  });

  it('posts old and new on the push path too', () => {
    const f = field(20);
    const c = compose();
    c.composer.refresh();
    frames();
    f.at.top = 120;
    c.composer.refresh();
    expect(tops(c.pushed.at(-1))).toEqual([120, 20]);
  });

  it('stays covered while no frame runs', async () => {
    const f = field(20);
    const c = compose();
    c.composer.snapshot();
    frames();
    f.at.top = 120;
    c.composer.snapshot();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tops(c.composer.snapshot())).toEqual([120, 20]);
    expect(engine.queue.size).toBe(1);
  });

  it('keeps the old place of a moved frame element and its child report', () => {
    const el = document.createElement('iframe');
    el.style.border = '0';
    const at = { top: 50 };
    place(el, at, 300);
    Object.defineProperty(el, 'offsetWidth', { value: 300 });
    Object.defineProperty(el, 'offsetHeight', { value: 300 });
    const win = {
      parent: window as unknown,
      get document(): unknown {
        throw new Error('cross-origin');
      },
    };
    Object.defineProperty(el, 'contentDocument', { get: () => null });
    Object.defineProperty(el, 'contentWindow', { get: () => win });
    document.body.appendChild(el);
    const c = compose();
    let q = 0;
    const report = (top: number) => {
      q += 1;
      const event = new MessageEvent('message', {
        data: {
          __bugsee_secure_bubble: 1,
          areas: [{ type: 'text', top, left: 2, bottom: top + 10, right: 52 }],
          n: 'child',
          q,
        },
      });
      Object.defineProperty(event, 'source', { value: win });
      window.dispatchEvent(event);
    };
    report(1);
    frames();
    expect(tops(c.composer.snapshot())).toEqual([51]);
    report(101); // moved inside the frame
    expect(tops(c.composer.snapshot())).toEqual([151, 51]);
    frames();
    at.top = 500; // the frame element moved
    expect(tops(c.composer.snapshot())).toEqual([601, 151]);
  });

  // only a first load is known to have shown nothing: a document we never read may still be painted under any other cover
  describe.each([
    ['cross-origin', (el: HTMLIFrameElement) => (el.src = 'https://a.example/')],
    [
      'sandboxed',
      (el: HTMLIFrameElement) => {
        el.setAttribute('sandbox', ''); // A runs no script
        el.src = 'https://a.example/';
      },
    ],
    [
      'srcdoc',
      (el: HTMLIFrameElement) => {
        el.src = 'https://b.example/';
        el.srcdoc = '<input type="password">'; // shown in place of the address before anything loaded
      },
    ],
  ])('a %s frame that showed a document with no script, then one that reports', (kind, shows) => {
    it('keeps the cover until two frames', () => {
      const loads: Array<(event: unknown) => void> = [];
      const add = document.addEventListener.bind(document);
      vi.spyOn(document, 'addEventListener').mockImplementation(((
        type: string,
        listener: (event: unknown) => void,
        options?: boolean,
      ) => {
        if (type === 'load') loads.push(listener);
        add(type, listener as EventListener, options);
      }) as never);
      const c = compose();
      const el = document.createElement('iframe');
      el.style.border = '0';
      place(el, { top: 50 }, 300);
      Object.defineProperty(el, 'offsetWidth', { value: 300 });
      Object.defineProperty(el, 'offsetHeight', { value: 300 });
      const win = {
        parent: window as unknown,
        get document(): unknown {
          throw new Error('cross-origin');
        },
      };
      Object.defineProperty(el, 'contentDocument', { get: () => null });
      Object.defineProperty(el, 'contentWindow', { get: () => win });
      el.src = 'https://first.example/';
      document.body.appendChild(el);
      c.composer.refresh(); // pending from here on
      shows(el);
      c.composer.refresh();
      for (const load of loads) load({ target: el, isTrusted: true }); // the first document's own load
      c.composer.refresh();
      c.composer.snapshot();
      frames();
      frames();
      // B runs scripts
      if (el.getAttribute('sandbox') !== null) el.setAttribute('sandbox', 'allow-scripts');
      const event = new MessageEvent('message', {
        data: { __bugsee_secure_bubble: 1, areas: [], n: `b-${kind}`, q: 1, h: 1 },
      });
      Object.defineProperty(event, 'source', { value: win });
      window.dispatchEvent(event);
      expect(tops(c.composer.snapshot())).toEqual([50]);
      frames();
      expect(tops(c.composer.snapshot())).toEqual([]);
    });
  });

  describe('a frame masked whole until it reports', () => {
    const loading = () => {
      const c = compose();
      const el = document.createElement('iframe');
      el.style.border = '0';
      const at = { top: 50 };
      place(el, at, 300);
      Object.defineProperty(el, 'offsetWidth', { value: 300 });
      Object.defineProperty(el, 'offsetHeight', { value: 300 });
      const win = {
        parent: window as unknown,
        get document(): unknown {
          throw new Error('cross-origin');
        },
      };
      Object.defineProperty(el, 'contentDocument', { get: () => null });
      Object.defineProperty(el, 'contentWindow', { get: () => win });
      el.src = 'https://other.example/';
      document.body.appendChild(el);
      c.composer.refresh();
      expect(tops(c.composer.snapshot())).toEqual([50]);
      frames();
      const report = (areas: Array<{ top: number }>) => {
        const event = new MessageEvent('message', {
          data: {
            __bugsee_secure_bubble: 1,
            areas: areas.map((a) => ({
              type: 'text',
              top: a.top,
              left: 2,
              bottom: a.top + 10,
              right: 52,
            })),
            n: 'child',
            q: 1,
          },
        });
        Object.defineProperty(event, 'source', { value: win });
        window.dispatchEvent(event);
      };
      return { ...c, el, at, report };
    };

    // what was painted under the cover may be a document nobody read: it goes after two frames, with one message
    it.each([
      ['with a field', [{ top: 1 }], [51]],
      ['with none', [], []],
    ])('is held until two frames after its first report, %s', (_, areas, expected) => {
      const c = loading();
      c.report(areas);
      expect(c.composer.snapshot().some((a) => a.top === 50 && a.bottom === 350)).toBe(true);
      frames();
      expect(tops(c.composer.snapshot())).toEqual(expected);
    });

    // what was painted under a cover stays, whatever stands at that rectangle by the time it is lifted
    it('is held when its element was replaced by one that reports at once, at the same place', () => {
      const c = loading();
      const next = document.createElement('iframe');
      next.style.border = '0';
      place(next, { top: 50 }, 300);
      Object.defineProperty(next, 'offsetWidth', { value: 300 });
      Object.defineProperty(next, 'offsetHeight', { value: 300 });
      const win = {
        parent: window as unknown,
        get document(): unknown {
          throw new Error('cross-origin');
        },
      };
      Object.defineProperty(next, 'contentDocument', { get: () => null });
      Object.defineProperty(next, 'contentWindow', { get: () => win });
      next.src = 'https://second.example/';
      c.el.replaceWith(next);
      c.composer.refresh();
      c.composer.snapshot();
      const event = new MessageEvent('message', {
        data: { __bugsee_secure_bubble: 1, areas: [], n: 'second', q: 1 },
      });
      Object.defineProperty(event, 'source', { value: win });
      window.dispatchEvent(event);
      expect(tops(c.composer.snapshot())).toEqual([50]);
      frames();
      expect(tops(c.composer.snapshot())).toEqual([]);
    });

    it('is held where it was when the element moves while still masked whole', () => {
      const c = loading();
      c.at.top = 500;
      expect(tops(c.composer.snapshot())).toEqual([500, 50]);
    });

    it('is held where it was when the element is removed', () => {
      const c = loading();
      c.el.remove();
      expect(tops(c.composer.snapshot())).toEqual([50]);
    });
  });

  // 4,096 is what the host reads: the held places must not take the answer over it
  it.each(['pull', 'push'] as const)('answers within the area limit, on a %s', (how) => {
    const first = field(20);
    for (let i = 1; i < 4096; i += 1) field(100 + i * 40);
    const c = compose();
    c.composer.snapshot();
    frames();
    first.at.top = 10_000_000;
    c.composer.refresh();
    const sent = how === 'pull' ? c.composer.snapshot() : c.pushed.at(-1);
    expect(sent?.length).toBeLessThanOrEqual(4096);
    expect(sent?.some((a) => a.bottom >= 10_000_000 && a.right >= 10_000_000)).toBe(true);
  }, 20_000);

  // a failed read answers the whole frame: the next good set gives that up, and what was painted meanwhile
  const whole = (areas: readonly SecureArea[] | undefined) =>
    areas?.some((area) => area.bottom >= 1e7 && area.right >= 1e7);

  it('holds the whole frame given by a pull that failed', () => {
    field(20);
    const c = compose();
    const iframe = document.body.appendChild(document.createElement('iframe'));
    const win = { parent: window as unknown };
    Object.defineProperty(iframe, 'contentWindow', { get: () => win });
    Object.defineProperty(iframe, 'contentDocument', { get: () => null });
    place(iframe, { top: 100 });
    const event = new MessageEvent('message', {
      data: { __bugsee_secure_bubble: 1, areas: [], n: 'x', q: 1 },
    });
    Object.defineProperty(event, 'source', { value: win });
    window.dispatchEvent(event);
    c.composer.snapshot();
    frames();
    const real = iframe.getBoundingClientRect;
    iframe.getBoundingClientRect = () => {
      throw new Error('page');
    };
    expect(whole(c.composer.snapshot())).toBe(true);
    iframe.getBoundingClientRect = real;
    expect(whole(c.composer.snapshot())).toBe(true);
    frames();
    expect(whole(c.composer.snapshot())).toBe(false);
  });

  it('holds the whole frame pushed after a push that failed', () => {
    const f = field(20);
    let fail = false;
    const pushed: SecureArea[][] = [];
    const composer = createObscuringComposer({
      document,
      window,
      isTopFrame: true,
      onCompose: (areas) => {
        if (fail) {
          fail = false;
          throw new Error('sink');
        }
        pushed.push(areas);
      },
      paintTrail: paintTrailFor(window, document, 4096),
    });
    made.push(composer);
    composer.start();
    composer.snapshot();
    frames();
    fail = true;
    f.at.top = 120;
    composer.refresh();
    expect(whole(pushed.at(-1))).toBe(true);
    expect(whole(composer.snapshot())).toBe(true);
  });

  it('answers the whole frame where the trail itself fails', () => {
    const errors: unknown[] = [];
    const composer = createObscuringComposer({
      document,
      window,
      isTopFrame: true,
      onError: (e) => errors.push(e),
      paintTrail: () => ({
        cover: () => {
          throw new Error('trail');
        },
        stop: () => {},
      }),
    });
    made.push(composer);
    composer.start();
    expect(composer.snapshot()).toEqual([
      { type: 'hidden', top: 0, left: 0, bottom: 1e7, right: 1e7 },
    ]);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('keeps nothing in a sub-frame: the top frame does', () => {
    const f = field(20);
    const c = compose(false);
    c.composer.snapshot();
    f.at.top = 120;
    expect(tops(c.composer.snapshot())).toEqual([120]);
    expect(engine.queue.size).toBe(0);
  });

  it('leaves no frame asked for and no timer after stop', () => {
    const f = field(20);
    const c = compose();
    c.composer.snapshot();
    f.at.top = 120;
    c.composer.snapshot();
    c.composer.stop();
    expect(engine.queue.size).toBe(0);
  });
});

// Where #780 and #1021 meet: the mask of a child that cannot be placed lifts when it says it has nothing left, and the screen may still show its field.
describe('an unplaced <embed> child that goes from a field to nothing (#780, #1021)', () => {
  const report = (source: unknown, areas: unknown, q: number) => {
    // (jsdom marks a dispatched event untrusted, and only a browser's own message event may lift the mask)
    listener({
      data: { __bugsee_secure_bubble: 1, h: 1, n: 'a', q, areas },
      source,
      isTrusted: true,
    });
  };
  let listener: (event: unknown) => void;

  it('keeps the whole page covered until two frames have followed, then frees it', () => {
    document.body.appendChild(document.createElement('embed')).setAttribute('type', 'text/html');
    const child = { parent: window, closed: false };
    const add = vi.spyOn(window, 'addEventListener');
    const c = compose();
    listener = add.mock.calls.find(([type]) => type === 'message')?.[1] as typeof listener;
    report(child, [{ type: 'text', top: 1, left: 2, bottom: 3, right: 4 }], 1);
    expect(c.composer.snapshot()).toEqual([FAIL_CLOSED_AREA]);
    frames();
    report(child, [], 2);
    expect(c.pushed.at(-1)).toEqual([FAIL_CLOSED_AREA]);
    expect(c.composer.snapshot()).toEqual([FAIL_CLOSED_AREA]);
    engine.frame();
    expect(c.composer.snapshot()).toEqual([FAIL_CLOSED_AREA]); // one frame is not enough
    engine.frame();
    expect(c.composer.snapshot()).toEqual([]);
  });
});
