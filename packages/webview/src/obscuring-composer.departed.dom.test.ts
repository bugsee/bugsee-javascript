// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { getShadowTracker } from './shadow-roots';

// #896: a frame that reported through its own script and then goes away keeps none of its old areas: the next document may run no script of ours, and
// its fields are somewhere else. From the farewell the frame is masked whole until a report of its next document, in EVERY mode.
getShadowTracker();

const made: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  document.body.innerHTML = '';
});
const rect = { top: 50, left: 40, bottom: 350, right: 340 };
const WHOLE = [{ type: 'hidden', ...rect }];
const FIELD = [{ type: 'text', top: 53, left: 44, bottom: 55, right: 46 }];
const inner = { type: 'text', top: 1, left: 2, bottom: 3, right: 4 };
const frame = () => {
  const el = document.body.appendChild(document.createElement('iframe'));
  el.getBoundingClientRect = () => ({ ...rect }) as DOMRect;
  Object.defineProperty(el, 'offsetWidth', { value: 300 });
  Object.defineProperty(el, 'offsetHeight', { value: 300 });
  Object.defineProperty(el, 'contentDocument', { value: null });
  const win = { parent: window };
  Object.defineProperty(el, 'contentWindow', { value: win });
  return { el, win };
};
const send = (source: unknown, data: unknown) => {
  const event = new MessageEvent('message', { data });
  Object.defineProperty(event, 'source', { value: source });
  window.dispatchEvent(event);
};
const report = (source: unknown, n: string, q: number) =>
  send(source, { __bugsee_secure_bubble: 1, h: 1, areas: [inner], n, q });
// Chromium: the farewell of a cross-process document has no admissible source
const bye = (n: unknown) => send(null, { __bugsee_secure_bubble_bye: 1, n });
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
  return { c, pushed };
};

describe('a departed document keeps none of its areas, in default mode (#896)', () => {
  it('the farewell pushes the whole frame at once, and a pull answers the same', () => {
    const { win } = frame();
    const { c, pushed } = compose();
    report(win, 'a', 1);
    expect(c.snapshot()).toEqual(FIELD);
    bye('a');
    expect(pushed[pushed.length - 1]).toEqual(WHOLE);
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('a load alone, with no report after the farewell, leaves it whole', () => {
    const { el, win } = frame();
    const { c } = compose();
    report(win, 'a', 1);
    bye('a');
    el.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('a report of the next document lifts it', () => {
    const { win } = frame();
    const { c } = compose();
    report(win, 'a', 7);
    bye('a');
    report(win, 'b', 1);
    expect(c.snapshot()).toEqual(FIELD);
  });

  it('the same document restored from the bfcache lifts it with a later report only', () => {
    const { win } = frame();
    const { c } = compose();
    report(win, 'a', 3);
    bye('a');
    report(win, 'a', 3); // not newer
    expect(c.snapshot()).toEqual(WHOLE);
    report(win, 'a', 4);
    expect(c.snapshot()).toEqual(FIELD);
  });

  it('only the departed frame is masked whole', () => {
    const one = frame();
    const two = frame();
    const { c } = compose();
    report(one.win, 'a', 1);
    report(two.win, 'b', 1);
    bye('b');
    expect(c.snapshot()).toEqual([...FIELD, ...WHOLE]);
  });

  it('a farewell that names no known instance changes and pushes nothing', () => {
    const { win } = frame();
    const { c, pushed } = compose();
    report(win, 'a', 1);
    const count = pushed.length;
    bye('other');
    bye(undefined);
    bye(1);
    expect(pushed.length).toBe(count);
    expect(c.snapshot()).toEqual(FIELD);
  });
});

describe('a farewell that arrives after the parent has attached to the next document (#896)', () => {
  it('leaves that document masked by field: nothing would lift a whole mask on a page that stays as it is', () => {
    const el = document.body.appendChild(document.createElement('iframe'));
    el.getBoundingClientRect = () => ({ ...rect }) as DOMRect;
    Object.defineProperty(el, 'offsetWidth', { value: 300 });
    Object.defineProperty(el, 'offsetHeight', { value: 300 });
    Object.defineProperty(el, 'contentDocument', { value: null, configurable: true });
    const { c, pushed } = compose();
    report(el.contentWindow, 'a', 1); // the old document's script (unreadable from here)
    delete (el as unknown as { contentDocument?: unknown }).contentDocument; // the next one is same-origin and runs no script
    const input = (el.contentDocument as Document).body.appendChild(
      document.createElement('input'),
    );
    input.type = 'password';
    input.getBoundingClientRect = () =>
      ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
    el.dispatchEvent(new Event('load'));
    const attached = c.snapshot();
    expect(attached).toEqual([expect.objectContaining({ type: 'text' })]);
    const count = pushed.length;
    bye('a'); // the old process ran its pagehide late
    expect(c.snapshot()).toEqual(attached);
    expect(pushed.length).toBe(count);
  });
});

describe('a farewell while the attachment is on another document than the one shown (#896)', () => {
  it('is honoured: the attachment says nothing about what the frame shows', () => {
    const el = document.body.appendChild(document.createElement('iframe'));
    el.getBoundingClientRect = () => ({ ...rect }) as DOMRect;
    Object.defineProperty(el, 'offsetWidth', { value: 300 });
    Object.defineProperty(el, 'offsetHeight', { value: 300 });
    Object.defineProperty(el, 'contentDocument', { value: null, configurable: true });
    const { c, pushed } = compose();
    report(el.contentWindow, 'a', 1);
    // attached to one document while the window shows another (`contentWindow.document` is the frame's own, real one)
    const other = document.implementation.createHTMLDocument('other');
    Object.defineProperty(el, 'contentDocument', { value: other, configurable: true });
    el.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual([]);
    bye('a');
    expect(pushed[pushed.length - 1]).toEqual([expect.objectContaining({ type: 'hidden' })]);
  });
});
