// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { getShadowTracker } from './shadow-roots';

// #987: which `load` events reconcile the child frames. Counted at `attachments.sync`, one call per reconcile.

const seam = vi.hoisted(() => ({
  syncs: 0,
  refuse: false,
  /** What a frame's `contentDocument` answers instead of the real one. */
  shows: new Map<unknown, () => unknown>(),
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
  seam.shows.clear();
  document.body.innerHTML = '';
});

const tick = () => new Promise((r) => setTimeout(r, 20));
const start = (onCompose?: (areas: Array<{ type: string }>) => void) => {
  const c = createObscuringComposer({
    ...(onCompose === undefined ? {} : { onCompose }),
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
