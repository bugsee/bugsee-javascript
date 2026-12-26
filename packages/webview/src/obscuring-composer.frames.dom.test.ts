// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { getShadowTracker } from './shadow-roots';

// #768 against a REAL DOM and the REAL shadow tracker: frames in shadow roots and `<frame>` elements.
getShadowTracker(); // wrap attachShadow before any root is made

// jsdom gives a frame inside a shadow root (and every <frame>) no browsing context, so `contentWindow` is null there:
// the REAL elements and tracker are used, and each element is given a stand-in `contentWindow`, with the event's
// `source` set to match.
const bubble = (source: unknown) => {
  // a frame script stamps the document it runs on (an attached frame ignores a bubble that does not come from one)
  const doc = (source as { document?: Record<symbol, unknown> }).document;
  if (doc != null) doc[Symbol.for('__bugsee_frame_script')] = () => true;
  const event = new MessageEvent('message', {
    data: {
      __bugsee_secure_bubble: 1,
      areas: [{ type: 'text', top: 5, left: 6, bottom: 7, right: 8 }],
    },
  });
  Object.defineProperty(event, 'source', { value: source });
  window.dispatchEvent(event);
};
const withWindow = <T extends Element>(el: T): { el: T; win: object } => {
  const win = {
    stand: 'in',
    parent: window,
    document: (el as unknown as { contentDocument?: unknown }).contentDocument,
  }; // a real frame's window is a direct child of the composing window
  Object.defineProperty(el, 'contentWindow', { value: win });
  // jsdom lays nothing out (a 0 x 0 rect), and a placed child's areas are clipped to the frame (#793): give it a real box
  el.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 100, right: 100 }) as DOMRect;
  // ... and its untransformed layout size to match (jsdom answers 0, which a 100px bounding rect would read as a scale: #792)
  Object.defineProperty(el, 'offsetWidth', { value: 100 });
  Object.defineProperty(el, 'offsetHeight', { value: 100 });
  return { el, win };
};

const made: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  document.body.innerHTML = '';
});
const compose = () => {
  const c = createObscuringComposer({
    document: document as never,
    window: window as never,
    isTopFrame: true,
  });
  made.push(c);
  c.start();
  return c;
};

describe('placing a bubble in a real DOM', () => {
  it.each(['open', 'closed'] as const)('an <iframe> inside a %s shadow root is placed', (mode) => {
    const host = document.body.appendChild(document.createElement('div'));
    const root = host.attachShadow({ mode });
    const { win } = withWindow(root.appendChild(document.createElement('iframe')));
    const c = compose();
    bubble(win);
    // jsdom's UA stylesheet gives an <iframe> its default 2px border (as a browser does): the content origin is +2/+2 (#783)
    expect(c.snapshot()).toEqual([{ type: 'text', top: 7, left: 8, bottom: 9, right: 10 }]);
  });

  it('an <iframe> inside a shadow root inside a shadow root is placed', () => {
    const outer = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    const inner = outer.appendChild(document.createElement('div')).attachShadow({ mode: 'closed' });
    const { win } = withWindow(inner.appendChild(document.createElement('iframe')));
    const c = compose();
    bubble(win);
    expect(c.snapshot()).toHaveLength(1);
  });

  it('a <frame> element is placed', () => {
    const { win } = withWindow(document.body.appendChild(document.createElement('frame')));
    const c = compose();
    bubble(win);
    expect(c.snapshot()).toEqual([{ type: 'text', top: 5, left: 6, bottom: 7, right: 8 }]);
  });

  it('a window with no frame element, not parented to this window, is ignored (a popup, a foreign window)', () => {
    const c = compose();
    bubble({ parent: {} });
    bubble({});
    expect(c.snapshot()).toEqual([]);
  });
});
