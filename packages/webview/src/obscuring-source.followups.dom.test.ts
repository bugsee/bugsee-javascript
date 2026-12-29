// @vitest-environment jsdom
import { forgetRecentReplacements } from '@bugsee/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringSource } from './obscuring-source';
import type { SecureArea } from './protocol';
import { getShadowTracker } from './shadow-roots';

// #848, the follow-ups of #829: (1) a <head>-only mutation batch is coalesced onto the sampler instead of one scan per microtask;
// (2) the ResizeObserver lets go of a replaced / removed body; (3) it follows a replaced <html> too.

const tracker = getShadowTracker(); // installs the wrapper on the real Element.prototype
const nativeAttach = (() => {
  // jsdom's own attachShadow (an iframe realm's prototype): a root the tracker never saw.
  const frame = document.createElement('iframe');
  document.body.appendChild(frame);
  const fn = (frame.contentWindow as unknown as { Element: { prototype: Element } }).Element
    .prototype.attachShadow;
  frame.remove();
  return fn;
})();

beforeEach(() => {
  forgetRecentReplacements();
  vi.useFakeTimers();
  document.body.innerHTML = '';
  document.head.innerHTML = '';
});
afterEach(() => {
  vi.useRealTimers();
  document.documentElement.innerHTML = '<head></head><body></body>';
});

/** Let the MutationObserver deliver (a microtask) without advancing the faked timers. */
const deliver = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

class FakeResize {
  observed: unknown[] = [];
  unobserved: unknown[] = [];
  observe(el: unknown): void {
    this.observed.push(el);
  }
  unobserve(el: unknown): void {
    this.unobserved.push(el);
  }
  disconnect(): void {}
}

function bootResize(): { fake: FakeResize; stop: () => void } {
  let fake: FakeResize | undefined;
  class Capture extends FakeResize {
    constructor() {
      super();
      fake = this;
    }
  }
  const src = createObscuringSource({
    document: document as never,
    onChange: () => undefined,
    resizeObserver: Capture as never,
  });
  src.start();
  return { fake: fake as FakeResize, stop: () => src.stop() };
}

describe('the ResizeObserver follows the live <html> and <body> (#848 items 2 and 3)', () => {
  it('lets go of a replaced body and takes the new one', async () => {
    const { fake, stop } = bootResize();
    const old = document.body;
    const next = document.createElement('body');
    document.documentElement.replaceChild(next, old);
    await deliver();
    expect(fake.unobserved).toEqual([old]);
    expect(fake.observed).toEqual([document.documentElement, old, next]);
    stop();
  });

  it('lets go of a body that was removed, and takes the next one that arrives', async () => {
    const { fake, stop } = bootResize();
    const old = document.body;
    old.remove();
    await deliver();
    expect(fake.unobserved).toEqual([old]);
    const next = document.createElement('body');
    document.documentElement.appendChild(next);
    await deliver();
    expect(fake.unobserved).toEqual([old]);
    expect(fake.observed.at(-1)).toBe(next);
    stop();
  });

  it('follows a replaced <html>: lets go of the old one and its body, takes the new pair', async () => {
    const { fake, stop } = bootResize();
    const oldHtml = document.documentElement;
    const oldBody = document.body;
    const html = document.createElement('html');
    html.innerHTML = '<head></head><body></body>';
    document.replaceChild(html, oldHtml);
    await deliver();
    expect(fake.unobserved).toEqual([oldHtml, oldBody]);
    expect(fake.observed).toEqual([oldHtml, oldBody, html, html.querySelector('body')]);
    stop();
  });

  it('a body promoted to the root stays observed (not let go as the old body)', async () => {
    const { fake, stop } = bootResize();
    const oldHtml = document.documentElement;
    const oldBody = document.body;
    document.replaceChild(oldBody, oldHtml);
    await deliver();
    expect(document.documentElement).toBe(oldBody);
    expect(fake.unobserved).toEqual([oldHtml]); // only the element that is now neither
    expect(fake.observed).toEqual([oldHtml, oldBody]); // the promoted element is not observed twice
    document.documentElement.appendChild(document.createElement('i'));
    await deliver();
    expect(fake.unobserved).toEqual([oldHtml]);
    expect(fake.observed).toEqual([oldHtml, oldBody]);
    stop();
    document.replaceChild(oldHtml, oldBody); // restore the document for the next test
    oldHtml.appendChild(oldBody);
  });

  it('observes each element once however many batches follow', async () => {
    const { fake, stop } = bootResize();
    for (let i = 0; i < 3; i++) {
      document.body.appendChild(document.createElement('i'));
      await deliver();
    }
    expect(fake.observed).toEqual([document.documentElement, document.body]);
    expect(fake.unobserved).toEqual([]);
    stop();
  });

  it('works with a ResizeObserver that has no unobserve (only disconnect)', async () => {
    const observed: unknown[] = [];
    class Bare {
      observe(el: unknown): void {
        observed.push(el);
      }
      disconnect(): void {}
    }
    const src = createObscuringSource({
      document: document as never,
      onChange: () => undefined,
      resizeObserver: Bare as never,
    });
    src.start();
    const next = document.createElement('body');
    document.documentElement.replaceChild(next, document.body);
    await deliver();
    expect(observed.at(-1)).toBe(next);
    src.stop();
  });
});

describe('a <head>-only batch is coalesced, not scanned per microtask (#848 item 1)', () => {
  function boot(): {
    scans: () => number;
    reset: () => void;
    onChange: ReturnType<typeof vi.fn<(areas: SecureArea[]) => void>>;
    stop: () => void;
  } {
    // something to know of: a page without anything to mask is not scanned at all (`quiet.ts`)
    document.body.appendChild(document.createElement('input')).type = 'password';
    const spy = vi.spyOn(document, 'querySelectorAll');
    const onChange = vi.fn<(areas: SecureArea[]) => void>();
    const src = createObscuringSource({ document: document as never, onChange });
    src.start();
    return {
      scans: () => spy.mock.calls.length,
      reset: () => spy.mockClear(),
      onChange,
      stop: () => {
        src.stop();
        spy.mockRestore();
      },
    };
  }

  /** The number of querySelectorAll calls one full scan makes (measured, not assumed). */
  async function perScan(b: ReturnType<typeof boot>): Promise<number> {
    b.reset();
    document.body.appendChild(document.createElement('i'));
    await deliver();
    const n = b.scans();
    b.reset();
    return n;
  }

  it('a head mutation does not scan immediately; one scan follows within the sample interval', async () => {
    const b = boot();
    const one = await perScan(b);
    expect(one).toBeGreaterThan(0);
    document.head.appendChild(document.createElement('style'));
    await deliver();
    expect(b.scans()).toBe(0); // not in the mutation callback
    vi.advanceTimersByTime(100);
    expect(b.scans()).toBe(one); // exactly one coalesced scan
    b.stop();
  });

  it('many head batches inside one sample interval cost ONE scan', async () => {
    const b = boot();
    const one = await perScan(b);
    for (let i = 0; i < 50; i++) {
      document.head.appendChild(document.createElement('style'));
      await deliver();
    }
    expect(b.scans()).toBe(0);
    vi.advanceTimersByTime(100);
    expect(b.scans()).toBe(one);
    b.stop();
  });

  it('a head change that moves a secure field is still posted (fail-closed: coalesced, never dropped)', async () => {
    const input = document.createElement('input');
    input.type = 'password';
    let top = 10;
    input.getBoundingClientRect = () => ({ top, left: 0, bottom: top + 5, right: 5 }) as DOMRect;
    document.body.appendChild(input);
    const b = boot();
    await deliver();
    vi.advanceTimersByTime(100);
    b.onChange.mockClear();
    top = 80; // a stylesheet in <head> moved it: no body mutation, no size change
    document.head.appendChild(document.createElement('style'));
    await deliver();
    vi.advanceTimersByTime(100);
    expect(b.onChange).toHaveBeenCalledTimes(1);
    expect(b.onChange.mock.calls[0]?.[0]?.[0]?.top).toBe(80);
    b.stop();
  });

  it('a nested head mutation (text inside a <style>) counts as head', async () => {
    const style = document.head.appendChild(document.createElement('style'));
    const b = boot();
    const one = await perScan(b);
    style.textContent = 'a{}';
    await deliver();
    expect(b.scans()).toBe(0);
    vi.advanceTimersByTime(100);
    expect(b.scans()).toBe(one);
    b.stop();
  });

  it('a batch that ALSO touches the body scans immediately', async () => {
    const b = boot();
    const one = await perScan(b);
    document.head.appendChild(document.createElement('style'));
    document.body.appendChild(document.createElement('i'));
    await deliver();
    expect(b.scans()).toBe(one);
    b.stop();
  });

  it('an attribute change on <html> itself (a theme class) scans immediately', async () => {
    const b = boot();
    const one = await perScan(b);
    document.documentElement.className = 'dark';
    await deliver();
    expect(b.scans()).toBe(one);
    b.stop();
  });

  it('a field added under <html> (outside head and body) scans immediately', async () => {
    const b = boot();
    const one = await perScan(b);
    document.documentElement.appendChild(document.createElement('input'));
    await deliver();
    expect(b.scans()).toBe(one);
    b.stop();
  });

  it('the frame cache is still told of a head batch (cheap, and never stale)', async () => {
    const onDomChange = vi.fn();
    const src = createObscuringSource({
      document: document as never,
      onChange: () => undefined,
      onDomChange,
    });
    src.start();
    document.head.appendChild(document.createElement('style'));
    await deliver();
    expect(onDomChange).toHaveBeenCalledTimes(1);
    src.stop();
  });

  it('a document without a head treats every batch as a body batch (scans immediately)', async () => {
    const spy = vi.spyOn(document, 'querySelectorAll');
    const seam = {
      querySelectorAll: (s: string) => document.querySelectorAll(s) as never,
      addEventListener: document.addEventListener.bind(document),
      removeEventListener: document.removeEventListener.bind(document),
      body: document.body,
      documentElement: document.documentElement,
      activeElement: null,
    };
    class RealObserver extends MutationObserver {
      override observe(target: Node, options?: MutationObserverInit): void {
        super.observe(target instanceof Node ? target : document, options);
      }
    }
    const src = createObscuringSource({
      document: seam as never,
      onChange: () => undefined,
      mutationObserver: RealObserver as never,
    });
    src.start();
    spy.mockClear();
    document.head.appendChild(document.createElement('style'));
    await deliver();
    expect(spy.mock.calls.length).toBeGreaterThan(0);
    src.stop();
    spy.mockRestore();
  });

  it.each([
    ['no records argument', undefined],
    ['an empty record list', []],
  ])('a callback with %s is NOT a head batch (nothing proves it is: scan now)', (_name, records) => {
    let fire: (r?: unknown) => void = () => undefined;
    class Manual {
      constructor(cb: (r?: unknown) => void) {
        fire = cb;
      }
      observe(): void {}
      disconnect(): void {}
    }
    const spy = vi.spyOn(document, 'querySelectorAll');
    const src = createObscuringSource({
      document: document as never,
      onChange: () => undefined,
      mutationObserver: Manual as never,
    });
    src.start();
    spy.mockClear();
    fire(records);
    expect(spy.mock.calls.length).toBeGreaterThan(0);
    src.stop();
    spy.mockRestore();
  });

  it('a password field staged in <head>, flipped to text in the same batch and moved into the body, stays masked (latch before the coalescing)', async () => {
    const posted: SecureArea[][] = [];
    const src = createObscuringSource({
      document: document as never,
      onChange: (areas) => posted.push(areas),
    });
    src.start();
    const input = document.createElement('input');
    input.type = 'password';
    document.head.appendChild(input); // a head-only batch: only its records know it was secret
    await deliver();
    input.type = 'text';
    document.head.appendChild(document.createElement('style'));
    await deliver();
    document.body.appendChild(input); // now rendered, and no longer matching by its live type
    await deliver();
    vi.advanceTimersByTime(200);
    expect(posted.at(-1)).toHaveLength(1);
    expect(src.snapshot()).toHaveLength(1);
    src.stop();
  });

  it('a field whose type flips to text WITHIN a head-only batch is latched from the record', async () => {
    const input = document.createElement('input');
    input.type = 'password';
    document.head.appendChild(input);
    const src = createObscuringSource({ document: document as never, onChange: () => undefined });
    src.start();
    input.type = 'text'; // the batch holds only this attribute record, whose target is inside <head>
    await deliver();
    document.body.appendChild(input);
    await deliver();
    expect(src.snapshot()).toHaveLength(1);
    src.stop();
  });

  it('followRoots: a root <body> that becomes the body of a new <html> is not observed twice', async () => {
    const { fake, stop } = bootResize();
    const oldHtml = document.documentElement;
    const oldBody = document.body;
    document.replaceChild(oldBody, oldHtml); // the body is now the root
    await deliver();
    const html = document.createElement('html');
    document.replaceChild(html, oldBody); // a new root ...
    html.appendChild(oldBody); // ... with the old body as its body
    await deliver();
    expect(document.body).toBe(oldBody);
    expect(fake.observed.filter((e) => e === oldBody)).toHaveLength(1);
    stop();
    // restore
    document.replaceChild(oldHtml, html);
    oldHtml.appendChild(oldBody);
  });

  it('a secret input REPLACED by a text one inside a head-only batch hands over the latch (#773 across the coalescing)', async () => {
    const holder = document.head.appendChild(document.createElement('div'));
    const secret = holder.appendChild(document.createElement('input'));
    secret.type = 'password';
    secret.id = 'pw';
    const src = createObscuringSource({ document: document as never, onChange: () => undefined });
    src.start();
    const swapped = document.createElement('input');
    swapped.type = 'text';
    swapped.id = 'pw';
    secret.remove(); // never read while it was a password: only the records know
    holder.appendChild(swapped);
    await deliver();
    document.body.appendChild(swapped);
    await deliver();
    expect(src.snapshot()).toHaveLength(1);
    src.stop();
  });

  it('a declarative open shadow root whose host is appended inside a DISPLAYED <head> is discovered and its field read', async () => {
    const posted: SecureArea[][] = [];
    const src = createObscuringSource({
      document: document as never,
      onChange: (areas) => posted.push(areas),
      shadow: tracker,
    });
    src.start();
    const host = document.createElement('span');
    // an open root made WITHOUT an attachShadow call (what parsed declarative shadow DOM does): the observer is the only way to learn of it
    const root = nativeAttach.call(host, { mode: 'open' });
    root.innerHTML = '<input type="password">';
    const input = root.querySelector('input') as HTMLInputElement;
    input.getBoundingClientRect = () => ({ top: 50, left: 10, bottom: 80, right: 110 }) as DOMRect;
    document.head.appendChild(host); // a head-only batch
    await deliver();
    vi.advanceTimersByTime(300);
    expect(posted.at(-1)).toEqual([expect.objectContaining({ top: 50, left: 10 })]);
    src.stop();
  });

  it('an autocomplete=cc-number input staged in <head>, stripped of its autocomplete and moved into the body inside one sample window, stays masked', async () => {
    const posted: SecureArea[][] = [];
    const src = createObscuringSource({
      document: document as never,
      onChange: (areas) => posted.push(areas),
    });
    src.start();
    const input = document.createElement('input');
    input.setAttribute('autocomplete', 'cc-number');
    document.head.appendChild(input);
    await deliver();
    input.removeAttribute('autocomplete'); // no longer matches the selector, and no `type` flip to latch from
    document.body.appendChild(input);
    await deliver();
    vi.advanceTimersByTime(200);
    expect(src.snapshot()).toHaveLength(1);
    expect(posted.at(-1)).toHaveLength(1);
    src.stop();
  });

  describe.each([
    ['an input', () => document.createElement('input')],
    ['a textarea', () => document.createElement('textarea')],
    ['a select', () => document.createElement('select')],
    [
      'a contenteditable host',
      () => {
        const el = document.createElement('div');
        el.setAttribute('contenteditable', 'true');
        return el;
      },
    ],
    [
      'a wrapper that CONTAINS an input',
      () => {
        const el = document.createElement('div');
        el.appendChild(document.createElement('input'));
        return el;
      },
    ],
  ])('a head batch that adds %s is not coalesced (scans at once)', (_name, make) => {
    it('scans immediately', async () => {
      const spy = vi.spyOn(document, 'querySelectorAll');
      const src = createObscuringSource({ document: document as never, onChange: () => undefined });
      src.start();
      spy.mockClear();
      document.body.appendChild(document.createElement('i'));
      await deliver();
      const one = spy.mock.calls.length;
      spy.mockClear();
      document.head.appendChild(make());
      await deliver();
      expect(spy.mock.calls.length).toBe(one);
      src.stop();
      spy.mockRestore();
    });
  });

  it('an attribute change on an input inside <head> is not coalesced', async () => {
    const input = document.head.appendChild(document.createElement('input'));
    const spy = vi.spyOn(document, 'querySelectorAll');
    const src = createObscuringSource({ document: document as never, onChange: () => undefined });
    src.start();
    spy.mockClear();
    document.body.appendChild(document.createElement('i'));
    await deliver();
    const one = spy.mock.calls.length;
    spy.mockClear();
    input.setAttribute('autocomplete', 'cc-number');
    await deliver();
    expect(spy.mock.calls.length).toBe(one);
    src.stop();
    spy.mockRestore();
  });

  it('a text node, a comment, a style and a meta added to <head> are still coalesced', async () => {
    const spy = vi.spyOn(document, 'querySelectorAll');
    const src = createObscuringSource({ document: document as never, onChange: () => undefined });
    src.start();
    spy.mockClear();
    document.head.appendChild(document.createTextNode('x'));
    document.head.appendChild(document.createComment('c'));
    document.head.appendChild(document.createElement('style'));
    document.head.appendChild(document.createElement('meta'));
    await deliver();
    expect(spy.mock.calls.length).toBe(0);
    src.stop();
    spy.mockRestore();
  });

  it('a node that cannot be read is treated as taking input (scans at once, never coalesced)', () => {
    let fire: (r?: unknown) => void = () => undefined;
    class Manual {
      constructor(cb: (r?: unknown) => void) {
        fire = cb;
      }
      observe(): void {}
      disconnect(): void {}
    }
    const spy = vi.spyOn(document, 'querySelectorAll');
    const src = createObscuringSource({
      document: document as never,
      onChange: () => undefined,
      mutationObserver: Manual as never,
    });
    src.start();
    spy.mockClear();
    const hostile = {
      get matches(): never {
        throw new Error('revoked');
      },
    };
    fire([{ type: 'childList', target: document.head, addedNodes: [hostile] }]);
    expect(spy.mock.calls.length).toBeGreaterThan(0);
    src.stop();
    spy.mockRestore();
  });
});
