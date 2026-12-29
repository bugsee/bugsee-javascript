// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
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
const send = (source: unknown, data: unknown) => {
  const event = new MessageEvent('message', { data });
  Object.defineProperty(event, 'source', { value: source });
  window.dispatchEvent(event);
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
  c.start();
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
