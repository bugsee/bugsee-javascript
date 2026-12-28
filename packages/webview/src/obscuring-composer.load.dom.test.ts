// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { createShadowTracker, getShadowTracker } from './shadow-roots';

// #987: which `load` events reconcile the child frames. Counted at `attachments.sync`, one call per reconcile.

const seam = vi.hoisted(() => ({
  syncs: 0,
  refuse: false,
  /** What a frame's `contentDocument` answers instead of the real one. */
  shows: new Map<unknown, () => unknown>(),
  loading: false,
}));
vi.mock('./frame-attach', async (load) => {
  const real = await load<typeof import('./frame-attach')>();
  return {
    ...real,
    createFrameAttachments: (opts: Parameters<typeof real.createFrameAttachments>[0]) => {
      const attachments = real.createFrameAttachments({
        ...opts,
        start: (win, doc) => (seam.refuse ? undefined : opts.start(win, doc)),
      });
      return {
        ...attachments,
        sync: (frames: Parameters<typeof attachments.sync>[0]) => {
          seam.syncs += 1;
          return attachments.sync(frames);
        },
      };
    },
  };
});
vi.mock('./dom-reads', async (load) => {
  const real = await load<typeof import('./dom-reads')>();
  return {
    ...real,
    readyState: (doc: unknown) => (seam.loading ? 'loading' : real.readyState(doc)),
    frameDocument: (frame: unknown) => {
      const instead = seam.shows.get(frame);
      return instead === undefined ? real.frameDocument(frame) : instead();
    },
  };
});
getShadowTracker();

const made: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  seam.refuse = false;
  seam.loading = false;
  seam.shows.clear();
  document.body.innerHTML = '';
});

const tick = () => new Promise((r) => setTimeout(r, 20));
const start = (
  onCompose?: (areas: Array<{ type: string }>) => void,
  shadow?: ReturnType<typeof createShadowTracker>,
  onError?: (error: unknown) => void,
) => {
  const c = createObscuringComposer({
    ...(onCompose === undefined ? {} : { onCompose }),
    ...(shadow === undefined ? {} : { shadow }),
    ...(onError === undefined ? {} : { onError }),
    document: document as never,
    window: window as never,
    isTopFrame: true,
  });
  made.push(c);
  c.start();
  return c;
};
const add = <K extends keyof HTMLElementTagNameMap>(tag: K, into: Node = document.body) =>
  into.appendChild((into.ownerDocument ?? document).createElement(tag));
/** The reconciles one `load` of `element` causes. */
const fire = (element: Element): number => {
  const before = seam.syncs;
  const event = (element.ownerDocument as Document).createEvent('Event');
  event.initEvent('load', false, false);
  element.dispatchEvent(event);
  return seam.syncs - before;
};

describe('a `load` with no frame tracked', () => {
  it.each([
    'img',
    'script',
    'link',
    'style',
    'input',
  ] as const)('of <%s> reconciles nothing', async (tag) => {
    start();
    const element = add(tag);
    await tick();
    expect(fire(element)).toBe(0);
  });

  it.each(['iframe', 'object', 'embed', 'div', 'x-player'])('of <%s> reconciles', async (tag) => {
    start();
    const element = document.body.appendChild(document.createElement(tag));
    await tick();
    expect(fire(element)).toBeGreaterThan(0);
  });

  it('of an SVG element of a listed name reconciles', async () => {
    start();
    const image = document.createElementNS('http://www.w3.org/2000/svg', 'script');
    document.body.appendChild(image);
    await tick();
    expect(fire(image)).toBeGreaterThan(0);
  });

  it('is not told what it is by members the page put on the element or the event', async () => {
    start();
    const element = add('div');
    Object.defineProperty(element, 'localName', { value: 'img' });
    await tick();
    expect(fire(element)).toBeGreaterThan(0);
    const other = add('div');
    const image = add('img');
    await tick();
    const event = document.createEvent('Event');
    event.initEvent('load', false, false);
    Object.defineProperty(event, 'target', { value: image });
    const before = seam.syncs;
    other.dispatchEvent(event);
    expect(seam.syncs).toBeGreaterThan(before);
  });
});

describe('a harmless `load` with a frame tracked', () => {
  const setup = async (onCompose?: (areas: Array<{ type: string }>) => void) => {
    start(onCompose);
    const frame = add('iframe');
    frame.getBoundingClientRect = () => ({ top: 50, left: 40, bottom: 350, right: 340 }) as DOMRect;
    Object.defineProperty(frame, 'offsetWidth', { value: 300 });
    Object.defineProperty(frame, 'offsetHeight', { value: 300 });
    const image = add('img');
    await tick();
    fire(image);
    return { frame, image };
  };

  it('reconciles nothing while the frame shows the same document', async () => {
    const { image } = await setup();
    expect(fire(image)).toBe(0);
  });

  it('reconciles for a new document, one turned unreadable, and one readable again', async () => {
    const { frame, image } = await setup();
    const next = document.implementation.createHTMLDocument('next');
    seam.shows.set(frame, () => next);
    expect(fire(image)).toBeGreaterThan(0);
    expect(fire(image)).toBe(0);
    seam.shows.set(frame, () => null); // gone to another site
    expect(fire(image)).toBeGreaterThan(0);
    expect(fire(image)).toBe(0);
    seam.shows.delete(frame);
    expect(fire(image)).toBeGreaterThan(0);
  });

  it('reconciles for the same document with a new root (rewritten in place)', async () => {
    const { frame, image } = await setup();
    const doc = frame.contentDocument as Document;
    doc.replaceChild(doc.createElement('html'), doc.documentElement);
    expect(fire(image)).toBeGreaterThan(0);
  });

  it('takes a document that cannot be read as unreadable, whichever way it fails', async () => {
    const { frame, image } = await setup();
    seam.shows.set(frame, () => {
      throw new Error('hostile');
    });
    expect(fire(image)).toBeGreaterThan(0);
    expect(fire(image)).toBe(0);
  });

  it('retries an attach that failed', async () => {
    seam.refuse = true;
    const { image } = await setup();
    expect(fire(image)).toBeGreaterThan(0);
    expect(fire(image)).toBeGreaterThan(0);
  });

  it('masks a committed but not yet loaded document at the next image, with no pull', async () => {
    const pushed = vi.fn<(areas: Array<{ type: string }>) => void>();
    const { frame, image } = await setup(pushed);
    const next = document.implementation.createHTMLDocument('next');
    const field = next.body.appendChild(next.createElement('input'));
    field.type = 'password';
    field.getBoundingClientRect = () =>
      ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
    expect(pushed.mock.calls.at(-1)?.[0]).toEqual([]);
    seam.shows.set(frame, () => next);
    fire(image);
    await tick();
    // the field, placed through the frame element (its box plus jsdom's default 2px border)
    expect(pushed.mock.calls.at(-1)?.[0]).toEqual([
      { type: 'text', top: 62, left: 62, bottom: 92, right: 162 },
    ]);
  });

  it('a child composer does the same for its own frames', async () => {
    start();
    const outer = add('iframe');
    await tick();
    const child = outer.contentDocument as Document;
    const inner = add('iframe', child.body);
    const image = add('img', child.body);
    await tick();
    fire(image);
    expect(fire(image)).toBe(0);
    const next = document.implementation.createHTMLDocument('next');
    seam.shows.set(inner, () => next);
    expect(fire(image)).toBeGreaterThan(0);
  });
});

/** A frame whose window is another site's, its box 100 by 100 at the origin. */
const silentFrame = (root: ShadowRoot) => {
  const frame = root.appendChild(document.createElement('iframe'));
  const win = {
    parent: window,
    get document(): unknown {
      throw new Error('cross-origin');
    },
  };
  Object.defineProperty(frame, 'contentWindow', { value: win });
  frame.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 100, right: 100 }) as DOMRect;
  Object.defineProperty(frame, 'offsetWidth', { value: 100 });
  Object.defineProperty(frame, 'offsetHeight', { value: 100 });
  return frame;
};
const whole = [expect.objectContaining({ top: 0, left: 0, bottom: 100, right: 100 })];

// Which trigger puts the `load` listener on a root found after start, with no light-DOM change to follow it.
describe('a shadow root found after start', () => {
  it('attached by script: what is put in it reconciles, and its frames are then heard', async () => {
    start();
    const host = add('div');
    await tick();
    const root = host.attachShadow({ mode: 'open' });
    const before = seam.syncs;
    const frame = silentFrame(root); // (jsdom gives an iframe in a shadow tree no window)
    await tick();
    expect(seam.syncs).toBeGreaterThan(before);
    expect(fire(frame)).toBeGreaterThan(0);
  });

  it('declared while parsing: the sweep masks its silent frame within 100 ms', async () => {
    seam.loading = true;
    const pushed = vi.fn<(areas: Array<{ type: string }>) => void>();
    const host = add('div');
    start(pushed, createShadowTracker({ proto: {} }));
    silentFrame(host.attachShadow({ mode: 'open' })); // nothing sees it: as a declared root
    await new Promise((r) => setTimeout(r, 130));
    expect(pushed.mock.calls.at(-1)?.[0]).toEqual(whole);
  });

  it('found with no reconcile of its own (a resize look): the next image load hooks it', async () => {
    const pushed = vi.fn<(areas: Array<{ type: string }>) => void>();
    const shadow = createShadowTracker({ proto: {} });
    start(pushed, shadow);
    const host = add('div');
    const image = add('img');
    await tick(); // the mutation reconciled just now, so the 250 ms sync is not due
    silentFrame(host.attachShadow({ mode: 'open' }));
    shadow.discover(host); // what `rediscover()` does on a resize or a font load
    expect(fire(image)).toBeGreaterThan(0);
    expect(pushed.mock.calls.at(-1)?.[0]).toEqual(whole);
    expect(fire(image)).toBe(0); // hooked: nothing left to do
  });

  it('that can take no listener is not waited for', async () => {
    const shadow = createShadowTracker({ proto: {} });
    start(undefined, shadow);
    const image = add('img');
    await tick();
    shadow.discover({ shadowRoot: { querySelectorAll: () => [] } });
    expect(fire(image)).toBe(0);
  });

  it('that the page made unreadable keeps the handler from throwing, and reconciles', async () => {
    const shadow = createShadowTracker({ proto: {} });
    const onError = vi.fn();
    const uncaught = vi.fn((event: Event) => event.preventDefault());
    start(undefined, shadow, onError);
    const host = add('div');
    const image = add('img');
    await tick();
    const root = host.attachShadow({ mode: 'open' });
    const real = root.addEventListener;
    let fails: 'never' | 'once' | 'always' = 'never';
    Object.defineProperty(root, 'addEventListener', {
      get: () => {
        if (fails === 'never') return real;
        if (fails === 'once') fails = 'never';
        throw new Error('hostile');
      },
    });
    window.addEventListener('error', uncaught);
    shadow.discover(host);
    fails = 'once'; // the check meets it, the reconcile after it does not
    expect(fire(image)).toBe(1);

    const other = document.body.appendChild(document.createElement('div')).attachShadow({
      mode: 'open',
    });
    Object.defineProperty(other, 'addEventListener', {
      get: () => {
        throw new Error('hostile');
      },
    });
    shadow.discover(other.host);
    fire(image);
    const reports = onError.mock.calls.length;
    expect(reports).toBeGreaterThan(0);
    fire(image);
    fire(image);
    expect(onError).toHaveBeenCalledTimes(reports); // one report per episode, however many loads
    window.removeEventListener('error', uncaught);
    expect(uncaught).not.toHaveBeenCalled();
  });
});
