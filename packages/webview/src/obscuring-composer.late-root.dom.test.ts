// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { createShadowTracker } from './shadow-roots';

// A shadow root found after the frame in it has loaded (#920): nothing heard that load.
const made: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  document.body.innerHTML = '';
});

/** A frame whose window is cross-origin: reading its document throws. */
const frameIn = (root: ShadowRoot) => {
  const el = root.appendChild(document.createElement('iframe'));
  const win = {
    parent: window,
    get document(): unknown {
      throw new Error('cross-origin');
    },
  };
  Object.defineProperty(el, 'contentWindow', { value: win });
  el.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 100, right: 100 }) as DOMRect;
  Object.defineProperty(el, 'offsetWidth', { value: 100 });
  Object.defineProperty(el, 'offsetHeight', { value: 100 });
  return win;
};
const report = (source: object) => {
  const event = new MessageEvent('message', {
    data: {
      __bugsee_secure_bubble: 1,
      n: 'child',
      q: 1,
      areas: [{ type: 'text', top: 5, left: 6, bottom: 7, right: 8 }],
    },
  });
  Object.defineProperty(event, 'source', { value: source });
  window.dispatchEvent(event);
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
const setup = (extra: Record<string, unknown> = {}) => {
  const shadow = createShadowTracker({ proto: {} }); // nothing sees `attachShadow`: as with a declared root
  const host = document.body.appendChild(document.createElement('div'));
  const errors: unknown[] = [];
  const composer = createObscuringComposer({
    document: document as never,
    window: window as never,
    isTopFrame: true,
    shadow,
    onError: (e) => errors.push(e),
    ...extra,
  });
  made.push(composer);
  /** The root is found, and the page then changes. */
  const find = async () => {
    shadow.discover(host);
    document.body.append(document.createElement('p'));
    await settle();
  };
  return { shadow, host, composer, find, errors };
};
const whole = [expect.objectContaining({ top: 0, left: 0, bottom: 100, right: 100 })];

describe('a frame in a root found late', () => {
  it('is masked whole until its script reports', async () => {
    const s = setup();
    s.composer.start();
    const win = frameIn(s.host.attachShadow({ mode: 'open' }));
    await s.find();
    expect(s.composer.snapshot()).toEqual(whole);
    report(win);
    expect(s.composer.snapshot()).toEqual([expect.objectContaining({ top: 7, left: 8 })]);
  });

  it('stays masked through the unpainted report of a new document in it (#965)', async () => {
    const s = setup();
    s.composer.start();
    const win = frameIn(s.host.attachShadow({ mode: 'open' }));
    await s.find();
    const event = new MessageEvent('message', {
      data: { __bugsee_secure_bubble: 1, n: 'child', q: 1, u: 1, areas: [] },
    });
    Object.defineProperty(event, 'source', { value: win });
    window.dispatchEvent(event);
    expect(s.composer.snapshot()).toEqual(whole);
  });

  it('takes a frame in it that is readable but not read for never heard from (#965)', async () => {
    const s = setup({ maskSilentFrames: true });
    s.composer.start();
    const root = s.host.attachShadow({ mode: 'open' });
    const el = root.appendChild(document.createElement('iframe'));
    const win = { parent: window, document: document.implementation.createHTMLDocument('x') };
    Object.defineProperty(el, 'contentWindow', { value: win });
    el.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 100, right: 100 }) as DOMRect;
    Object.defineProperty(el, 'offsetWidth', { value: 100 });
    Object.defineProperty(el, 'offsetHeight', { value: 100 });
    await s.find();
    const event = new MessageEvent('message', {
      data: { __bugsee_secure_bubble: 1, n: 'child', q: 1, u: 1, areas: [] },
    });
    Object.defineProperty(event, 'source', { value: win });
    window.dispatchEvent(event);
    expect(s.composer.snapshot()).toEqual(whole);
  });

  it('that reported before the root was found is placed, not masked whole', async () => {
    const s = setup();
    s.composer.start();
    const win = frameIn(s.host.attachShadow({ mode: 'open' }));
    report(win);
    await s.find();
    expect(s.composer.snapshot()).toEqual([expect.objectContaining({ top: 7, left: 8 })]);
  });

  it('in a root that was there at start is left to the rules for a page already loaded', async () => {
    const s = setup();
    frameIn(s.host.attachShadow({ mode: 'open' }));
    s.composer.start();
    await s.find();
    expect(s.composer.snapshot()).toEqual([]);
  });

  it('that can be read is not masked whole', async () => {
    const s = setup();
    s.composer.start();
    const el = s.host.attachShadow({ mode: 'open' }).appendChild(document.createElement('iframe'));
    const child = document.implementation.createHTMLDocument();
    const win = {
      parent: window,
      document: child,
      Element,
      addEventListener() {},
      removeEventListener() {},
      getComputedStyle: () => ({}),
    };
    Object.defineProperty(el, 'contentWindow', { value: win });
    el.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 100, right: 100 }) as DOMRect;
    await s.find();
    expect(s.composer.snapshot()).toEqual([]);
  });

  it('that cannot be looked at is reported, and the next one is still masked', async () => {
    const s = setup();
    s.composer.start();
    const root = s.host.attachShadow({ mode: 'open' });
    const failure = new Error('hostile');
    const hostile = root.appendChild(document.createElement('iframe'));
    Object.defineProperty(hostile, 'contentWindow', {
      get() {
        throw failure;
      },
    });
    frameIn(root);
    await s.find();
    expect(s.errors).toContain(failure);
    hostile.remove();
    await settle();
    expect(s.composer.snapshot()).toEqual(whole);
  });
});
