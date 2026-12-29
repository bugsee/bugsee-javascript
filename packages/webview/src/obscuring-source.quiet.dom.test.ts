// @vitest-environment jsdom

import { latchSensitiveInput } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createObscuringSource } from './obscuring-source';
import { createShadowTracker, getShadowTracker, type ShadowTracker } from './shadow-roots';

// A page on which nothing is known (no field, no marked element, no frame) pays no query for a change that brings none
// of them. Every way of getting something to mask must still be seen at once.

const sources: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const s of sources.splice(0)) s.stop();
  vi.restoreAllMocks();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

const tick = () => new Promise((r) => setTimeout(r, 0));

const make = (
  options: {
    shadow?: ShadowTracker;
    idle?: () => boolean;
    onDomChange?: () => void;
    onChange?: () => void;
    onQuiet?: () => void;
    signature?: () => string;
  } = {},
) => {
  const posts: Array<Array<{ type: string }>> = [];
  const observed: unknown[] = [];
  const domChange = vi.fn(options.onDomChange ?? (() => undefined));
  const source = createObscuringSource({
    document,
    window: window as never,
    shadow: options.shadow ?? createShadowTracker({ proto: {} }),
    onChange: (areas) => {
      posts.push(areas);
      options.onChange?.();
    },
    ...(options.signature ? { signature: options.signature } : {}),
    onDomChange: domChange,
    ...(options.idle ? { idle: options.idle } : {}),
    ...(options.onQuiet ? { onQuiet: options.onQuiet } : {}),
    resizeObserver: class {
      observe(target: unknown): void {
        observed.push(target);
      }
      unobserve(): void {}
      disconnect(): void {}
    } as never,
  });
  sources.push(source);
  source.start();
  return { source, posts, observed, domChange };
};

const add = (parent: ParentNode, html: string): HTMLElement => {
  const holder = document.createElement('template');
  holder.innerHTML = html;
  const element = holder.content.firstElementChild as HTMLElement;
  parent.append(document.adoptNode(element));
  return element;
};

/** A page with one plain element, and the batch that finds nothing already seen. */
const quietPage = async (options?: Parameters<typeof make>[0]) => {
  const made = make(options);
  add(document.body, '<div id="base"></div>');
  await tick();
  made.posts.length = 0;
  made.domChange.mockClear();
  return made;
};
const base = () => document.getElementById('base') as HTMLElement;
/** The queries the document is asked while `act` and its mutation batch run. */
const queries = async (act: () => void): Promise<number> => {
  const spy = vi.spyOn(document, 'querySelectorAll');
  act();
  await tick();
  const count = spy.mock.calls.length;
  spy.mockRestore();
  return count;
};
const masked = (posts: Array<Array<{ type: string }>>) => posts.at(-1)?.map((a) => a.type);

describe('a page on which nothing is known', () => {
  it('asks the document nothing for elements, text, attributes and removals that bring nothing to mask', async () => {
    const s = await quietPage();
    expect(await queries(() => add(base(), '<div><span>x</span></div>'))).toBe(0);
    expect(await queries(() => base().append('text'))).toBe(0);
    expect(await queries(() => base().setAttribute('class', 'theme'))).toBe(0);
    expect(await queries(() => base().replaceChildren())).toBe(0);
    expect(await queries(() => add(document.head, '<style></style>'))).toBe(0);
    expect(s.posts).toEqual([]);
    expect(s.domChange).not.toHaveBeenCalled();
  });

  it.each([
    ['a password field', '<input type="password">', ['text']],
    ['a field deep in what is added', '<div><p><input type="tel"></p></div>', ['text']],
    ['a marked element', '<b class="bugsee-hide">x</b>', ['hidden']],
    ['a marked element deep inside', '<div><b class="bugsee-hide">x</b></div>', ['hidden']],
    ['a field with a plain element after it', '<div><input type="tel"><i></i></div>', ['text']],
  ])('sees %s at once', async (_name, html, types) => {
    const s = await quietPage();
    add(base(), html);
    await tick();
    expect(masked(s.posts)).toEqual(types);
    expect(s.domChange).toHaveBeenCalled();
  });

  it('masks a field inside a wrapper that itself flips away from a secret type', async () => {
    const s = await quietPage();
    base().setAttribute('type', 'password');
    const holder = add(base(), '<div><input type="text"></div>');
    await tick();
    holder.parentElement?.removeAttribute('type');
    await tick();
    expect(masked(s.posts)).toEqual(['text']);
  });

  it.each([
    'input',
    'iframe',
    'frame',
    'object',
    'embed',
  ])('tells its owner of an added <%s>', async (name) => {
    const s = await quietPage();
    base().append(document.createElement(name));
    await tick();
    expect(s.domChange).toHaveBeenCalledTimes(1);
  });

  it('sees an element already there that is marked, and a field that turns secret', async () => {
    const s = await quietPage();
    base().setAttribute('class', 'bugsee-hide');
    await tick();
    expect(masked(s.posts)).toEqual(['hidden']);
    base().removeAttribute('class');
    const field = add(base(), '<input type="text">');
    await tick();
    (field as HTMLInputElement).type = 'password';
    await tick();
    expect(masked(s.posts)).toEqual(['text']);
  });

  it('is quiet again once the last of it has left, and not before', async () => {
    const s = await quietPage();
    const field = add(base(), '<input type="password">');
    await tick();
    expect(await queries(() => add(base(), '<i></i>'))).toBeGreaterThan(0);
    field.remove();
    await tick();
    expect(masked(s.posts)).toEqual([]);
    expect(await queries(() => add(base(), '<i></i>'))).toBe(0);
  });

  it('is not quiet while a field is in the page, even one no collection takes', async () => {
    await quietPage();
    add(base(), '<input class="bugsee-show">');
    await tick();
    expect(await queries(() => add(base(), '<i></i>'))).toBeGreaterThan(0);
  });

  it('sees a field inside an added node whose own query was taken away', async () => {
    const s = await quietPage();
    const holder = document.createElement('div');
    holder.innerHTML = '<p><input type="password"></p>';
    Object.defineProperty(holder, 'querySelectorAll', { value: null });
    base().append(holder);
    await tick();
    expect(masked(s.posts)).toEqual(['text']);
  });

  it('masks the field of a wrapper once it is no longer opted out', async () => {
    const s = await quietPage();
    const holder = document.createElement('div');
    latchSensitiveInput(holder);
    holder.className = 'bugsee-show';
    add(holder, '<input type="text">');
    base().append(holder);
    await tick();
    holder.className = '';
    await tick();
    expect(masked(s.posts)).toEqual(['text']);
  });

  it('masks the field of a known root whose host is moved into a latched wrapper', async () => {
    const s = await quietPage({ shadow: getShadowTracker() });
    const host = add(base(), '<div></div>');
    add(host.attachShadow({ mode: 'open' }), '<input type="text">');
    const holder = add(base(), '<section></section>');
    latchSensitiveInput(holder);
    add(base(), '<i></i>');
    await tick();
    s.posts.length = 0;
    holder.append(host);
    await tick();
    expect(masked(s.posts)).toEqual(['text']);
  });

  it('is not quiet while there is a frame element', async () => {
    await quietPage();
    base().append(document.createElement('iframe'));
    await tick();
    expect(await queries(() => add(base(), '<i></i>'))).toBeGreaterThan(0);
  });

  it('is not quiet while its owner is not idle', async () => {
    let idle = false;
    await quietPage({ idle: () => idle });
    expect(await queries(() => add(base(), '<i></i>'))).toBeGreaterThan(0);
    idle = true;
    add(base(), '<i></i>');
    await tick();
    expect(await queries(() => add(base(), '<i></i>'))).toBe(0);
  });

  // a closed root made through a replacement that was never wrapped again can not be found afterwards, by anything
  it('wraps a replaced attachShadow again at a batch it reads no further', async () => {
    const native = Element.prototype.attachShadow;
    try {
      const s = await quietPage({ shadow: createShadowTracker({}) });
      const wrapped = Element.prototype.attachShadow;
      // a polyfill assigns its own, which passes through to the one it saved
      Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit) {
        return native.call(this, init);
      };
      expect(await queries(() => add(base(), '<i></i>'))).toBe(0);
      const host = add(base(), '<div></div>');
      host.attachShadow({ mode: 'closed' }).innerHTML = '<input type="password">';
      await tick();
      expect(masked(s.posts)).toEqual(['text']);
      expect(Element.prototype.attachShadow).not.toBe(wrapped);
    } finally {
      Element.prototype.attachShadow = native;
    }
  });

  it('keeps watching a body that was replaced', async () => {
    const s = await quietPage();
    const body = document.createElement('body');
    document.documentElement.replaceChild(body, document.body);
    await tick();
    expect(s.observed).toContain(body);
  });

  it('looks at the whole page again after the set was forgotten, or a pull found another one', async () => {
    const s = await quietPage();
    s.source.invalidate();
    expect(await queries(() => add(base(), '<i></i>'))).toBeGreaterThan(0);
    expect(await queries(() => add(base(), '<i></i>'))).toBe(0);
    base().setAttribute('class', 'bugsee-hide');
    s.source.snapshot(); // before the batch is delivered
    base().removeAttribute('class');
    // the batch brings nothing to mask by now, and is read in full all the same
    expect(await queries(() => undefined)).toBeGreaterThan(0);
    expect(await queries(() => add(base(), '<i></i>'))).toBe(0);
  });

  it('a pull that finds something ends the quiet', async () => {
    const s = await quietPage();
    base().setAttribute('class', 'bugsee-hide');
    s.source.snapshot();
    await tick();
    expect(masked(s.posts)).toEqual(['hidden']);
  });

  it('a window event posts, and the change after it is looked at in full', async () => {
    const s = await quietPage();
    window.dispatchEvent(new Event('resize'));
    expect(s.posts).toHaveLength(1);
    expect(await queries(() => add(base(), '<i></i>'))).toBeGreaterThan(0);
  });

  it('is never quiet where a shadow root could not be watched', async () => {
    const real = createShadowTracker({ proto: {} });
    const bad = {
      querySelectorAll: () => [],
      querySelector: () => null,
      host: { isConnected: true },
    };
    const observe = MutationObserver.prototype.observe;
    vi.spyOn(MutationObserver.prototype, 'observe').mockImplementation(function (
      this: MutationObserver,
      target,
      options,
    ) {
      if (target === (bad as unknown)) throw new Error('observe');
      observe.call(this, target, options);
    });
    await quietPage({
      shadow: { ...real, all: () => [bad as never], roots: () => [bad as never] },
    });
    expect(await queries(() => add(base(), '<i></i>'))).toBeGreaterThan(0);
  });

  it('is not quiet where an added node could not be read in full', async () => {
    const real = createShadowTracker({ proto: {} });
    let broken = false;
    const s = await quietPage({
      shadow: {
        ...real,
        discover: (node, look) => !broken && real.discover(node, look),
      },
    });
    broken = true;
    add(base(), '<i></i>');
    await tick();
    expect(s.domChange).toHaveBeenCalled();
  });

  it('is not quiet where the first of two added nodes could not be read', async () => {
    const real = createShadowTracker({ proto: {} });
    const seen: string[] = [];
    const s = await quietPage({
      shadow: {
        ...real,
        discover: (node, look) => {
          seen.push((node as Element).localName);
          return (node as Element).localName !== 'b' && real.discover(node, look);
        },
      },
    });
    seen.length = 0;
    base().append(document.createElement('b'), document.createElement('i'));
    await tick();
    expect(s.domChange).toHaveBeenCalled();
    expect(seen).toEqual(['b', 'i']); // one that cannot be read does not cost the next its own look
  });

  it('asks what an added node holds only while the answer can matter', async () => {
    const real = createShadowTracker({ proto: {} });
    const looks: boolean[] = [];
    await quietPage({
      shadow: {
        ...real,
        discover: (node, look) => {
          looks.push(look !== undefined);
          return real.discover(node, look);
        },
      },
    });
    looks.length = 0;
    add(base(), '<i></i>');
    await tick();
    add(base(), '<input type="password">');
    await tick();
    add(base(), '<i></i>');
    await tick();
    expect(looks).toEqual([true, true, false]);
  });

  it('tells its owner of a batch it reads no further', async () => {
    const onQuiet = vi.fn();
    await quietPage({ onQuiet });
    onQuiet.mockClear();
    add(base(), '<i></i>');
    await tick();
    expect(onQuiet).toHaveBeenCalledTimes(1);
    add(base(), '<input type="password">');
    await tick();
    expect(onQuiet).toHaveBeenCalledTimes(1);
  });

  it('is not quiet while the whole frame is masked because the roots could not be read', async () => {
    const real = createShadowTracker({ proto: {} });
    let broken = false;
    const s = await quietPage({
      shadow: {
        ...real,
        roots: () => {
          if (broken) throw new Error('roots');
          return real.roots();
        },
      },
    });
    broken = true;
    add(base(), '<input type="password">').remove();
    await tick();
    expect(masked(s.posts)).toEqual(['text']); // the whole frame
    broken = false;
    add(base(), '<i></i>');
    await tick();
    expect(masked(s.posts)).toEqual([]);
  });

  it('keeps a flip in mind past the records that follow it', async () => {
    const s = await quietPage();
    base().setAttribute('type', 'password');
    const holder = add(base(), '<div><input type="text"></div>').parentElement as HTMLElement;
    await tick();
    holder.removeAttribute('type');
    base().append(document.createElement('i'));
    base().setAttribute('data-x', '1');
    await tick();
    expect(masked(s.posts)).toEqual(['text']);
  });

  it('stays loud until a candidate that came in <head> has been read', async () => {
    await quietPage();
    add(document.head, '<b class="bugsee-hide">x</b>');
    await tick(); // left to the sample, which is not due yet
    expect(await queries(() => add(base(), '<i></i>'))).toBeGreaterThan(0);
  });

  it('is not quiet after a pull whose set could not be written out', async () => {
    const s = await quietPage();
    const json = Array.prototype as unknown as { toJSON?: () => unknown };
    json.toJSON = () => {
      throw new Error('toJSON');
    };
    try {
      s.source.snapshot();
    } finally {
      delete json.toJSON;
    }
    expect(await queries(() => add(base(), '<i></i>'))).toBeGreaterThan(0);
  });

  it('is not quiet where the tracked roots cannot be read', async () => {
    const real = createShadowTracker({ proto: {} });
    let broken = false;
    await quietPage({
      shadow: {
        ...real,
        all: () => {
          if (broken) throw new Error('all');
          return real.all();
        },
      },
    });
    broken = true;
    add(base(), '<input type="password">').remove();
    await tick();
    broken = false;
    expect(await queries(() => add(base(), '<i></i>'))).toBeGreaterThan(0);
  });
});

describe('what else ends the quiet', () => {
  /** A host with an open root that holds a field, made so that no `attachShadow` wrapper hears of it. */
  const hosting = (): HTMLElement => {
    const host = document.createElement('div');
    add(host.attachShadow({ mode: 'open' }), '<input type="password">');
    return host;
  };

  it('a root that an added host brought is read at once', async () => {
    const s = await quietPage();
    base().append(hosting());
    await tick();
    expect(masked(s.posts)).toEqual(['text']);
  });

  it('a root found between two changes is read with the next one', async () => {
    const shadow = createShadowTracker({ proto: {} });
    const s = await quietPage({ shadow });
    // a root that came with no record and no `attachShadow` call, found by a sweep: the sample that follows is not due yet
    const host = document.createElement('div');
    base().append(host);
    await tick();
    add(host.attachShadow({ mode: 'open' }), '<input type="password">');
    shadow.discover(host);
    add(base(), '<i></i>');
    await tick();
    expect(masked(s.posts)).toEqual(['text']);
  });

  it('a post its owner took back', async () => {
    let takeBack = false;
    const made: { source?: { invalidate(): void } } = {};
    const s = await quietPage({
      onChange: () => {
        if (takeBack) made.source?.invalidate();
      },
      signature: () => (takeBack ? 'b' : 'a'),
    });
    made.source = s.source;
    takeBack = true;
    s.source.moved();
    takeBack = false;
    expect(await queries(() => add(base(), '<i></i>'))).toBeGreaterThan(0);
  });

  it('a post that failed: the next change lifts the whole frame', async () => {
    let failing = false;
    let layout = 'a';
    const s = await quietPage({
      onChange: () => {
        if (failing) {
          failing = false;
          throw new Error('sink');
        }
      },
      signature: () => layout,
    });
    layout = 'b';
    failing = true;
    s.source.moved();
    add(base(), '<i></i>');
    await tick();
    expect(masked(s.posts)).toEqual([]);
  });

  it('a pull that finds a field no change named', async () => {
    const s = make();
    const field = add(document.body, '<input type="text">');
    await tick();
    latchSensitiveInput(field);
    s.posts.length = 0;
    s.source.snapshot();
    add(document.body, '<i></i>');
    await tick();
    expect(masked(s.posts)).toEqual(['text']);
  });

  it('a stop: a field that came meanwhile is seen with the first change after the restart', async () => {
    const s = await quietPage();
    s.source.stop();
    add(base(), '<input type="password">');
    s.source.start();
    add(base(), '<i></i>');
    await tick();
    expect(masked(s.posts)).toEqual(['text']);
  });

  it('a restart forgets a root that could not be watched', async () => {
    const real = createShadowTracker({ proto: {} });
    let roots: unknown[] = [{ querySelectorAll: () => [], querySelector: () => null }];
    const observe = MutationObserver.prototype.observe;
    vi.spyOn(MutationObserver.prototype, 'observe').mockImplementation(function (
      this: MutationObserver,
      target,
      options,
    ) {
      if (roots.includes(target)) throw new Error('observe');
      observe.call(this, target, options);
    });
    const s = await quietPage({
      shadow: { ...real, all: () => roots as never, roots: () => roots as never },
    });
    s.source.stop();
    roots = [];
    s.source.start();
    add(base(), '<i></i>');
    await tick();
    expect(await queries(() => add(base(), '<i></i>'))).toBe(0);
  });
});

describe('a page on which nothing is known, with shadow roots', () => {
  it('sees a field put into a root, and one in a root that comes with an added host', async () => {
    const s = await quietPage({ shadow: getShadowTracker() });
    const host = add(base(), '<div></div>');
    const root = host.attachShadow({ mode: 'closed' });
    await tick();
    add(root, '<input type="password">');
    await tick();
    expect(masked(s.posts)).toEqual(['text']);
  });

  it('keeps looking while a host outside the page holds a field, and sees it arrive', async () => {
    const s = await quietPage({ shadow: getShadowTracker() });
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'closed' });
    const field = add(root, '<input type="password">') as HTMLInputElement;
    await tick();
    field.type = 'text'; // latched: no selector for a secret matches it now
    await tick();
    add(base(), '<i></i>'); // and the page is read in full meanwhile
    await tick();
    base().append(host);
    await tick();
    expect(masked(s.posts)).toEqual(['text']);
    host.remove();
    await tick();
  });
});
