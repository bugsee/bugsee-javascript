// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer, MAX_CHILD_AREAS } from './obscuring-composer';
import { FAIL_CLOSED_AREA, FAIL_CLOSED_FOCUSED_AREA } from './obscuring-source';
import { getShadowTracker } from './shadow-roots';

// #780: a child frame whose element cannot be found (an `<embed>`, a frame in a root we cannot see into) masks this frame whole only if it may have
// something to hide. A report that is literally an empty list says it has nothing; anything else keeps the whole-frame mask.
getShadowTracker();

const made: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  document.body.innerHTML = '';
});

const WHOLE = [FAIL_CLOSED_AREA];
const inner = { type: 'text', top: 1, left: 2, bottom: 3, right: 4 };

/** A direct child window that no element of the document holds: what an `<embed>`ed document is to us. */
const unplaced = () => ({ parent: window, closed: false });
// jsdom marks every event a script dispatches as untrusted, and a browser's `postMessage` event is trusted: call the listeners as the browser would
let listeners: Array<(event: unknown) => void> = [];
const send = (source: unknown, data: unknown, isTrusted = true) => {
  for (const listener of listeners) listener({ data, source, isTrusted });
};
const report = (source: unknown, areas: unknown, extra: Record<string, unknown> = {}) =>
  send(source, { __bugsee_secure_bubble: 1, h: 1, n: 'a', q: 1, areas, ...extra });
const bye = (n: string) => send(null, { __bugsee_secure_bubble_bye: 1, n });
const compose = () => {
  const pushed: unknown[][] = [];
  const c = createObscuringComposer({
    document: document as never,
    window: window as never,
    isTopFrame: true,
    onCompose: (a) => {
      pushed.push(a as never);
    },
  });
  made.push(c);
  const add = vi.spyOn(window, 'addEventListener');
  c.start();
  listeners = add.mock.calls
    .filter(([type]) => type === 'message')
    .map(([, listener]) => listener as (event: unknown) => void);
  add.mockRestore();
  return { c, pushed, last: () => pushed[pushed.length - 1] };
};
const embed = (type: string) => {
  const el = document.body.appendChild(document.createElement('embed'));
  el.setAttribute('type', type);
  return el;
};

describe('an unplaced child with nothing to hide leaves the page unmasked (#780)', () => {
  it.each(['image/svg+xml', 'text/html'])('an <embed> of %s that reports no areas', (type) => {
    embed(type);
    const { c, pushed } = compose();
    report(unplaced(), []);
    expect(c.snapshot()).toEqual([]);
    expect(pushed).not.toContainEqual(WHOLE);
  });

  it('a field that appears there masks the whole page from its report on, and the page is free once it is gone', () => {
    embed('text/html');
    const child = unplaced();
    const { c, last } = compose();
    report(child, []);
    report(child, [inner], { q: 2 });
    expect(last()).toEqual(WHOLE);
    expect(c.snapshot()).toEqual(WHOLE);
    report(child, [], { q: 3 });
    expect(last()).toEqual([]);
    expect(c.snapshot()).toEqual([]);
  });

  it('one empty child does not free the page from another that has a field', () => {
    const { c } = compose();
    report(unplaced(), [inner]);
    report(unplaced(), []);
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('a focused field keeps the keyboard signal', () => {
    const { c } = compose();
    report(unplaced(), [{ ...inner, focused: true }]);
    expect(c.snapshot()).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
  });
});

describe('an unplaced child that may have something to hide masks the whole page as before (#780)', () => {
  it('a farewell: the next document is unknown until it reports', () => {
    const child = unplaced();
    const { c, last } = compose();
    report(child, []);
    bye('a');
    expect(last()).toEqual(WHOLE);
    expect(c.snapshot()).toEqual(WHOLE);
    report(child, []); // the old document's late report does not lift it
    expect(c.snapshot()).toEqual(WHOLE);
    report(child, [], { n: 'b' });
    expect(c.snapshot()).toEqual([]);
  });

  it('a farewell from a child whose document can be read, as a same-origin one can', () => {
    const child = { ...unplaced(), document: {} };
    const { c, last } = compose();
    report(child, []);
    expect(c.snapshot()).toEqual([]);
    send(child, { __bugsee_secure_bubble_bye: 1, n: 'a' });
    expect(last()).toEqual(WHOLE);
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('a script that receives no events', () => {
    const { c } = compose();
    report(unplaced(), [], { h: 0 });
    expect(c.snapshot()).toEqual(WHOLE);
  });

  // #921: the frame script marks a report of the initial `about:blank`; the document that was asked for has not spoken yet
  it('an empty report of the initial about:blank says nothing yet', () => {
    const child = unplaced();
    const { c } = compose();
    report(child, [], { b: 1 });
    expect(c.snapshot()).toEqual(WHOLE);
    report(child, [], { q: 2 });
    expect(c.snapshot()).toEqual([]);
    report(child, [], { q: 3, b: 1 }); // a blank document again
    expect(c.snapshot()).toEqual(WHOLE);
  });

  // an older script, or one not yet proven to receive events: its frame may be a sandboxed one, which needs that proof (#879)
  it('an empty report without the hearing proof', () => {
    const child = unplaced();
    const { c } = compose();
    report(child, [], { h: undefined });
    expect(c.snapshot()).toEqual(WHOLE);
    report(child, [], { q: 2 });
    expect(c.snapshot()).toEqual([]);
    report(child, [], { q: 3, h: undefined });
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('an empty report the page made itself, in the name of the child', () => {
    const child = unplaced();
    const { c } = compose();
    const data = { __bugsee_secure_bubble: 1, h: 1, n: 'a', q: 1, areas: [] };
    report(child, [inner]);
    send(child, { ...data, q: 2 }, false);
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('an empty report of a frame whose own children may hold more', () => {
    const { c } = compose();
    report(unplaced(), [], { m: 1 });
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('a child over the cap, which is never read', () => {
    const { c } = compose();
    report(unplaced(), new Array(MAX_CHILD_AREAS + 1).fill(inner));
    expect(c.snapshot()).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
  });

  it.each([
    ['null', null],
    ['a string', 'text'],
    ['a non-finite rect', { ...inner, top: Number.NaN }],
    ['an object with no coordinates', {}],
  ])('a list holding %s, which is dropped but is not an empty list', (_name, entry) => {
    const { c } = compose();
    report(unplaced(), [entry]);
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['an object', { length: 0 }],
    ['a string', ''],
  ])('a report whose areas are %s ends an earlier empty one', (_name, areas) => {
    const child = unplaced();
    const { c, last } = compose();
    report(child, []);
    report(child, areas, { q: 2 });
    expect(last()).toEqual(WHOLE);
    expect(c.snapshot()).toEqual(WHOLE);
    report(child, [], { q: 3 });
    expect(c.snapshot()).toEqual([]);
  });

  it('the push it makes resets the change check: a placed frame that then moves back is posted again', async () => {
    const el = document.body.appendChild(document.createElement('iframe'));
    let top = 10;
    el.getBoundingClientRect = () => ({ top, left: 20, bottom: top + 30, right: 120 }) as DOMRect;
    Object.defineProperty(el, 'offsetWidth', { value: 100 });
    Object.defineProperty(el, 'offsetHeight', { value: 30 });
    Object.defineProperty(el, 'contentDocument', { value: null });
    const placed = { parent: window };
    Object.defineProperty(el, 'contentWindow', { value: placed });
    const child = unplaced();
    const { last } = compose();
    // a mutation that moves nothing: it posts only what the change check calls new
    const mutate = async () => {
      document.body.appendChild(document.createElement('div'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const field = (at: number) => expect.objectContaining({ top: at + 3 }); // 2 px inset + the field's own 1
    report(placed, [inner]);
    report(child, []);
    await mutate(); // the change check's baseline: the frame at 10
    top = 200; // no event says so
    report(child, 'x', { q: 2 });
    expect(last()).toContainEqual(field(200));
    top = 10;
    await mutate();
    expect(last()).toContainEqual(field(10));
  });

  it('such a report from a window that never reported is ignored, as before', () => {
    const { c, pushed } = compose();
    const count = pushed.length;
    report(unplaced(), undefined);
    expect(pushed.length).toBe(count);
    expect(c.snapshot()).toEqual([]);
  });
});

describe('a sub-frame says when its empty list is not "nothing to hide" (#780)', () => {
  /** A composer that is itself a sub-frame, holding one placed iframe at the origin. */
  const subFrame = () => {
    const heard = new Map<string, (event: unknown) => void>();
    const posted: Array<{ areas: unknown[]; m?: unknown }> = [];
    const win = {
      parent: { postMessage: (message: never) => posted.push(message) },
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        heard.set(type, listener);
      },
      removeEventListener: () => {},
    };
    const child = { parent: win };
    const el = {
      contentWindow: child,
      getBoundingClientRect: () => ({ top: 0, left: 0, bottom: 100, right: 100 }),
    };
    const c = createObscuringComposer({
      document: {
        querySelectorAll: (selector: string) => (selector.includes('iframe') ? [el] : []),
        addEventListener: () => {},
        removeEventListener: () => {},
        body: {},
      } as never,
      window: win as never,
      isTopFrame: false,
    });
    made.push(c);
    c.start();
    const say = (areas: unknown[], extra: Record<string, unknown> = {}) => {
      heard.get('message')?.({
        data: { __bugsee_secure_bubble: 1, h: 1, areas, ...extra },
        source: child,
        isTrusted: true,
      });
      return posted[posted.length - 1];
    };
    return { say };
  };
  const clippedAway = { type: 'text', top: 500, left: 0, bottom: 530, right: 50 };

  it('a child field clipped out of its frame: the list is empty and marked', () => {
    const { say } = subFrame();
    expect(say([clippedAway])).toMatchObject({ areas: [], m: 1 });
  });

  it('a child that may hold more passes the mark up', () => {
    const { say } = subFrame();
    expect(say([], { m: 1 })).toMatchObject({ areas: [], m: 1 });
  });

  it('a child with nothing, and a set that lists areas, carry no mark', () => {
    const { say } = subFrame();
    expect(say([])).not.toHaveProperty('m');
    const listed = say([{ type: 'text', top: 1, left: 1, bottom: 2, right: 2 }]);
    expect(listed?.areas).toHaveLength(1);
    expect(listed).not.toHaveProperty('m');
  });
});

// A same-origin child without a script of its own is read by its parent (#856): that reading says as much as a report does.
describe('a sub-frame reading a same-origin child itself (#780)', () => {
  const at = (el: Element, top: number, size: number) => {
    el.getBoundingClientRect = () =>
      ({ top, left: 0, bottom: top + size, right: size, width: size, height: size }) as DOMRect;
  };
  const addFrame = (doc: Document) => {
    const el = doc.body.appendChild(doc.createElement('iframe'));
    at(el, 0, 100);
    Object.defineProperty(el, 'offsetWidth', { value: 100 });
    Object.defineProperty(el, 'offsetHeight', { value: 100 });
    return el;
  };
  /** What this window, composing as a sub-frame, last told its parent (in jsdom the top window is its own parent). */
  const lastPosted = (build: () => void) => {
    const posted: Array<{ areas?: unknown[]; m?: unknown }> = [];
    vi.spyOn(window, 'postMessage').mockImplementation((message: unknown) => {
      posted.push(message as (typeof posted)[number]);
    });
    build();
    const c = createObscuringComposer({
      document: document as never,
      window: window as never,
      isTopFrame: false,
    });
    made.push(c);
    c.start();
    window.dispatchEvent(new Event('scroll'));
    return posted[posted.length - 1];
  };
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a child with nothing secure leaves the empty list unmarked', () => {
    const said = lastPosted(() => void addFrame(document));
    expect(said).toMatchObject({ areas: [] });
    expect(said).not.toHaveProperty('m');
  });

  it('a field clipped out of a frame inside the child marks it', () => {
    const said = lastPosted(() => {
      const inner = addFrame(addFrame(document).contentDocument as Document);
      const doc = inner.contentDocument as Document;
      const field = doc.body.appendChild(doc.createElement('input'));
      field.type = 'password';
      at(field, 500, 30); // below the 100 px frame that holds it
    });
    expect(said).toMatchObject({ areas: [], m: 1 });
  });
});

describe('a placed iframe is unchanged (#780)', () => {
  const rect = { top: 50, left: 40, bottom: 350, right: 340 };
  const iframe = () => {
    const el = document.body.appendChild(document.createElement('iframe'));
    el.getBoundingClientRect = () => ({ ...rect }) as DOMRect;
    Object.defineProperty(el, 'offsetWidth', { value: 300 });
    Object.defineProperty(el, 'offsetHeight', { value: 300 });
    Object.defineProperty(el, 'contentDocument', { value: null });
    const win = { parent: window };
    Object.defineProperty(el, 'contentWindow', { value: win });
    return win;
  };

  it('places its field, masks nothing when empty, and a non-array report changes no area', () => {
    const win = iframe();
    const { c, last } = compose();
    report(win, []);
    expect(c.snapshot()).toEqual([]);
    report(win, 'x');
    expect(c.snapshot()).toEqual([]);
    report(win, [inner], { q: 2 });
    const placed = [{ type: 'text', top: 53, left: 44, bottom: 55, right: 46 }]; // rect + 2 px inset
    expect(c.snapshot()).toEqual(placed);
    report(win, 'x', { q: 3 });
    expect(last()).toEqual(placed);
    expect(c.snapshot()).toEqual(placed);
  });
});
