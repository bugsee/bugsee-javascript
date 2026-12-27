// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PARSE_MS, watchParserRoots } from './parser-roots';

// jsdom has no declarative shadow DOM. A root attached here, with no tracker wrapping `attachShadow`, is as unseen as
// a declared one; `readyState` is the fake document's.
describe('watchParserRoots (#920)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const setup = (html: string, state = 'loading') => {
    const root = document.createElement('html');
    root.innerHTML = html;
    const listeners = new Map<string, () => void>();
    const fake = {
      readyState: state,
      documentElement: root,
      addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    const discovered: string[] = [];
    const calls = { found: 0, parsed: 0 };
    const errors: unknown[] = [];
    const watch = watchParserRoots({
      document: fake,
      shadow: { discover: (el) => discovered.push((el as Element).id) },
      onFound: () => {
        calls.found += 1;
      },
      onParsed: () => {
        calls.parsed += 1;
      },
      onError: (e) => errors.push(e),
    });
    const at = (id: string) => root.querySelector(`#${id}`) as HTMLElement;
    const attach = (el: Element) => el.attachShadow({ mode: 'open' });
    return { root, fake, listeners, discovered, calls, errors, watch, at, attach };
  };

  it('does nothing for a document that is already parsed', () => {
    for (const state of ['interactive', 'complete']) {
      const s = setup('<body></body>', state);
      expect(s.watch).toBeUndefined();
      expect(s.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('finds a root attached to an open element at the next tick, once', () => {
    const s = setup('<body><div id="outer"><div id="h"></div></div></body>');
    vi.advanceTimersByTime(PARSE_MS);
    expect(s.discovered).toEqual([]);
    s.attach(s.at('h'));
    vi.advanceTimersByTime(PARSE_MS - 1);
    expect(s.discovered).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(s.discovered).toEqual(['h']);
    expect(s.calls.found).toBe(1);
    vi.advanceTimersByTime(PARSE_MS * 3);
    expect(s.discovered).toEqual(['h']);
    expect(s.calls.found).toBe(1);
  });

  it('looks when asked, and says whether it found one', () => {
    const s = setup('<body><div id="h"></div></body>');
    expect(s.watch?.check()).toBe(false);
    s.attach(s.at('h'));
    expect(s.watch?.check()).toBe(true);
    expect(s.watch?.check()).toBe(false);
  });

  it('keeps an element it saw on the path after something is appended behind it', () => {
    const s = setup('<body><div id="h"></div></body>');
    s.watch?.check();
    s.at('h').after(document.createElement('aside'));
    s.attach(s.at('h'));
    expect(s.watch?.check()).toBe(true);
    expect(s.discovered).toEqual(['h']);
  });

  // a custom element's reaction runs between the parser's insert and the batch: it can be off the path already
  it('keeps an added custom element that was never seen on the path, and no other', () => {
    const s = setup('<body><x-a id="c"></x-a><div id="d"></div><p></p></body>');
    s.watch?.added(s.at('c'));
    s.watch?.added(s.at('d'));
    s.watch?.added(document.createTextNode('t'));
    s.attach(s.at('c'));
    s.attach(s.at('d'));
    expect(s.watch?.check()).toBe(true);
    expect(s.discovered).toEqual(['c']);
  });

  it('keeps one that a script moved elsewhere', () => {
    const s = setup('<body><section id="to"></section><p></p><div id="h"></div></body>');
    s.watch?.check();
    const host = s.at('h');
    s.at('to').append(host);
    s.attach(host);
    expect(s.watch?.check()).toBe(true);
  });

  it('follows the path into a shadow root it found, and into the light children beside it', () => {
    const s = setup('<body><div id="h"></div></body>');
    const inner = s.attach(s.at('h'));
    inner.innerHTML = '<div id="nested"></div>';
    s.watch?.check();
    s.attach(inner.querySelector('#nested') as Element);
    s.at('h').innerHTML = '<div id="light"></div>';
    expect(s.watch?.check()).toBe(true);
    s.attach(s.at('light'));
    expect(s.watch?.check()).toBe(true);
    expect(s.discovered.sort()).toEqual(['h', 'light', 'nested']);
  });

  it('looks before a table that ends the path, where fostered elements go', () => {
    const s = setup('<body></body>');
    const body = s.root.querySelector('body') as HTMLElement;
    body.innerHTML = '<p id="earlier"></p><div id="h"></div>';
    body.append(document.createElement('table'));
    s.watch?.check();
    s.attach(s.at('earlier'));
    expect(s.watch?.check()).toBe(false); // closed: not on the path
    s.attach(s.at('h'));
    expect(s.watch?.check()).toBe(true);
    expect(s.discovered).toEqual(['h']);
  });

  it('hands the document over once it is parsed, and stops', () => {
    const s = setup('<body><div id="h"></div></body>');
    const parsed = s.listeners.get('DOMContentLoaded') as () => void;
    parsed();
    parsed();
    expect(s.calls.parsed).toBe(1);
    expect(s.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    s.attach(s.at('h'));
    expect(s.watch?.check()).toBe(false);
  });

  it('does the same at a tick that finds the document parsed, with no event', () => {
    const s = setup('<body></body>');
    s.fake.readyState = 'interactive';
    vi.advanceTimersByTime(PARSE_MS);
    expect(s.calls.parsed).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops without handing over', () => {
    const s = setup('<body></body>');
    s.watch?.stop();
    expect(s.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(s.calls.parsed).toBe(0);
  });

  it('reports what throws at a tick and when handing over', () => {
    const s = setup('<body><div id="h"></div></body>');
    const failure = new Error('x');
    Object.defineProperty(s.fake, 'documentElement', {
      get: () => {
        throw failure;
      },
    });
    vi.advanceTimersByTime(PARSE_MS);
    expect(s.errors).toEqual([failure]);
  });

  it('looks every 100 ms, the longest a field stays bare', () => {
    const s = setup('<body><div id="h"></div></body>');
    s.attach(s.at('h'));
    vi.advanceTimersByTime(100);
    expect(s.discovered).toEqual(['h']);
  });

  it('remembers nothing once the document is parsed', () => {
    const s = setup('<body></body>');
    s.watch?.stop();
    let reads = 0;
    s.watch?.added({
      get localName() {
        reads += 1;
        return 'x-a';
      },
    });
    expect(reads).toBe(0);
  });

  it('copes with a document that has no root element', () => {
    const s = setup('<body></body>');
    Object.defineProperty(s.fake, 'documentElement', { value: null });
    expect(s.watch?.check()).toBe(false);
    expect(s.errors).toEqual([]);
  });

  it('reports a throwing hand-over', () => {
    const failure = new Error('x');
    const errors: unknown[] = [];
    let parsed: (() => void) | undefined;
    watchParserRoots({
      document: {
        readyState: 'loading',
        documentElement: null,
        addEventListener: (_type: string, fn: () => void) => {
          parsed = fn;
        },
        removeEventListener: () => {},
      } as never,
      shadow: { discover: () => {} },
      onFound: () => {},
      onParsed: () => {
        throw failure;
      },
      onError: (e) => errors.push(e),
    });
    parsed?.();
    expect(errors).toEqual([failure]);
  });

  // A widget appends to `body` while `<main>` is still streaming: what is parsed into <main> afterwards is off the path.
  it('goes on looking into an open element after something is appended behind it', () => {
    const s = setup('<body><main id="m"></main></body>');
    s.watch?.check();
    s.at('m').after(document.createElement('aside'));
    s.at('m').innerHTML = '<section id="later"><div id="h"></div></section>';
    s.watch?.check();
    s.attach(s.at('h'));
    expect(s.watch?.check()).toBe(true);
    expect(s.discovered).toEqual(['h']);
  });

  it('and into a shadow root it found there', () => {
    const s = setup('<body><div id="h"></div></body>');
    const root = s.attach(s.at('h'));
    s.watch?.check();
    s.at('h').after(document.createElement('aside'));
    root.innerHTML = '<div id="nested"></div>';
    s.watch?.check();
    s.attach(root.querySelector('#nested') as Element);
    expect(s.watch?.check()).toBe(true);
    expect(s.discovered).toEqual(['h', 'nested']);
  });

  it('keeps a page whose clearInterval throws out of it, and still hands over', () => {
    const real = globalThis.clearInterval;
    const failure = new Error('no');
    const s = setup('<body></body>');
    try {
      globalThis.clearInterval = () => {
        throw failure;
      };
      expect(s.listeners.get('DOMContentLoaded')).not.toThrow();
      expect(s.calls.parsed).toBe(1);
      expect(s.errors).toEqual([failure]);
      expect(s.listeners.size).toBe(0);
      s.attach(s.root.querySelector('body') as HTMLElement);
      vi.advanceTimersByTime(PARSE_MS * 3); // the timer it could not clear does nothing
      expect(s.discovered).toEqual([]);
      expect(s.calls).toEqual({ found: 0, parsed: 1 });
    } finally {
      globalThis.clearInterval = real;
    }
  });

  it('reads each element it remembers once a look, however many looks', () => {
    let reads = 0;
    const element = (last: object | null) => ({
      get lastElementChild() {
        reads += 1;
        return last;
      },
    });
    const s = setup('<body></body>');
    Object.defineProperty(s.fake, 'documentElement', { value: element(element(element(null))) });
    for (let look = 1; look <= 4; look += 1) {
      s.watch?.check();
      expect(reads).toBe(look * 3);
    }
  });
});
