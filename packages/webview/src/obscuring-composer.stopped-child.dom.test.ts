// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { paintTrailFor } from './paint-trail';
import { getShadowTracker } from './shadow-roots';

// the engine's frames, pinned by the trail's module when it loads: a test can hold them
const engine = vi.hoisted(() => {
  const real = globalThis.requestAnimationFrame;
  const state = { held: false };
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) =>
    state.held ? 0 : real(callback)) as typeof requestAnimationFrame;
  return state;
});

// #1000: a frame runs its own copy of the script, and that copy is stopped while the document stays. A parent that can read the
// document must take the frame over then, not at whatever next makes it reconcile; one that cannot must mask the frame whole.
getShadowTracker();

const made: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  engine.held = false;
  document.body.innerHTML = '';
});
const settle = () => new Promise((r) => setTimeout(r, 400));
type Area = { type: string; top: number; left: number; bottom: number; right: number };
/** The frame's own box: masked WHOLE. */
const whole = { type: 'hidden', top: 50, left: 40, bottom: 350, right: 340 };
const isWhole = (a: Area) => a.top === whole.top && a.bottom === whole.bottom;

const password = (into: Document, top: number) => {
  const field = into.body.appendChild(into.createElement('input'));
  field.type = 'password';
  field.getBoundingClientRect = () =>
    ({ top, left: 20, bottom: top + 30, right: 120, width: 100, height: 30 }) as DOMRect;
  return field;
};

/** A top composer over one frame holding one password field, and (`script()`) a script of the frame's own. */
const page = (
  opts: {
    readable?: boolean;
    maskSilentFrames?: boolean;
    navigable?: boolean;
    /** With the trail a top frame has (#1021). */
    trail?: boolean;
  } = {},
) => {
  const published: Area[][] = [];
  const parent = createObscuringComposer({
    document: document as never,
    window: window as never,
    isTopFrame: true,
    ...(opts.maskSilentFrames ? { maskSilentFrames: true } : {}),
    onCompose: (areas) => void published.push(areas as never),
    ...(opts.trail ? { paintTrail: paintTrailFor(window, document, 4096) } : {}),
  });
  made.push(parent);
  parent.start();
  const frame = document.body.appendChild(document.createElement('iframe'));
  frame.getBoundingClientRect = () => ({ top: 50, left: 40, bottom: 350, right: 340 }) as DOMRect;
  Object.defineProperty(frame, 'offsetWidth', { value: 300 });
  Object.defineProperty(frame, 'offsetHeight', { value: 300 });
  const inner = frame.contentDocument as Document;
  const real = frame.contentWindow as Window;
  /** What the parent holds as the frame's window: the real one, or one it cannot read through (another origin). */
  let source: object = real;
  if (opts.readable === false) {
    source = {
      parent: window,
      get document(): Document {
        throw new Error('cross-origin');
      },
    };
    Object.defineProperty(frame, 'contentWindow', { value: source, configurable: true });
    Object.defineProperty(frame, 'contentDocument', { get: () => null, configurable: true });
  }
  /** `navigable`: the frame's window keeps its identity while the document it shows is swapped. */
  let showing = inner;
  if (opts.navigable) {
    source = {
      parent: window,
      get document(): Document {
        return showing;
      },
      addEventListener: real.addEventListener.bind(real),
      removeEventListener: real.removeEventListener.bind(real),
      dispatchEvent: real.dispatchEvent.bind(real),
      getComputedStyle: real.getComputedStyle.bind(real),
    };
    Object.defineProperty(frame, 'contentWindow', { value: source, configurable: true });
    Object.defineProperty(frame, 'contentDocument', { get: () => showing, configurable: true });
  }
  const navigate = () => {
    showing = document.implementation.createHTMLDocument('next');
  };
  password(inner, 10);
  const send = (data: unknown) => {
    const event = new MessageEvent('message', { data });
    Object.defineProperty(event, 'source', { value: source });
    window.dispatchEvent(event);
  };
  const script = () => {
    const heard = new Map<string, (e: unknown) => void>();
    const sent: unknown[] = [];
    let muted = false;
    // no `selfWindow`: the frame's OWN script. jsdom gives a posted message no `source`, so the post to the parent is made by hand
    const own = createObscuringComposer({
      document: inner as never,
      window: {
        addEventListener: (t: string, l: (e: unknown) => void, c?: boolean) => {
          heard.set(t, l);
          real.addEventListener(t, l as EventListener, c);
        },
        removeEventListener: (t: string, l: (e: unknown) => void, c?: boolean) =>
          real.removeEventListener(t, l as EventListener, c),
        dispatchEvent: (e: Event) => real.dispatchEvent(e),
        getComputedStyle: real.getComputedStyle.bind(real),
        parent: {
          postMessage: (data: unknown) => {
            if (muted) return;
            sent.push(data);
            queueMicrotask(() => send(data));
          },
        },
      } as never,
      isTopFrame: false,
    });
    made.push(own);
    own.start();
    /** Nothing this script posts arrives any more. */
    const mute = () => {
      muted = true;
    };
    return { own, heard, sent, mute };
  };
  const last = () => published.at(-1) ?? [];
  const fields = () => last().filter((a) => a.type === 'text' && !isWhole(a)).length;
  return { parent, navigate, inner, send, script, published, last, fields };
};

describe('a frame whose own script is stopped, the parent able to read it (#1000)', () => {
  it('is read by the parent from then on, with nothing else happening in the parent, and no mask of the whole frame on the way', async () => {
    const { inner, script, published, fields } = page();
    const { own } = script();
    await settle();
    expect(fields()).toBe(1);
    const from = published.length;
    own.stop();
    password(inner, 100); // nobody in the frame watches any more
    await settle();
    expect(fields()).toBe(2);
    expect(published.slice(from).flat().filter(isWhole)).toEqual([]);
  });

  // the script's last report may still be painted when the parent's own reading of the frame says otherwise (#1021)
  it('keeps what the stopped script had reported covered beside what the parent reads', async () => {
    engine.held = true; // no frame runs: what is given up stays given
    const { inner, script, published, last } = page({ trail: true });
    const { own } = script();
    await settle();
    const reported = last().find((a) => a.type === 'text' && !isWhole(a)) as Area;
    const field = inner.querySelector('input') as HTMLInputElement;
    const from = published.length;
    field.getBoundingClientRect = () =>
      ({ top: 100, left: 20, bottom: 130, right: 120, width: 100, height: 30 }) as DOMRect;
    own.stop();
    await settle();
    await settle(); // past the 500 ms after which a narrower set would be told
    expect(published.length).toBeGreaterThan(from);
    for (const areas of published.slice(from)) {
      expect(
        areas.some(
          (a) =>
            a.top <= reported.top &&
            a.bottom >= reported.bottom &&
            a.left <= reported.left &&
            a.right >= reported.right,
        ),
      ).toBe(true);
    }
    expect(last().some((a) => a.top === reported.top + 90)).toBe(true);
  });

  it('CONTROL: the farewell lost, any change in the parent still finds it (the harness reads the frame)', async () => {
    const { inner, script, fields } = page();
    const { own, mute } = script();
    await settle();
    mute();
    own.stop();
    password(inner, 100);
    document.body.appendChild(document.createElement('div'));
    await settle();
    expect(fields()).toBe(2);
  });
});

describe('the whole SDK stops (#1000, condition 1)', () => {
  it.each([
    'parent first',
    'children first',
  ])('%s, in one turn: nothing is published after the parent stopped, and nothing masks a whole frame', async (order) => {
    const { parent, script, published } = page();
    const { own } = script();
    await settle();
    const from = published.length;
    const stops = [() => parent.stop(), () => own.stop()];
    for (const stop of order === 'parent first' ? stops : stops.reverse()) stop();
    const atStop = published.length;
    await settle(); // the farewell arrives at a stopped parent
    expect(published.length).toBe(atStop);
    expect(published.slice(from).flat().filter(isWhole)).toEqual([]);
  });

  it('children first, the parent a turn later: the frame is taken over, never masked whole', async () => {
    const { parent, inner, script, published, fields } = page();
    const { own } = script();
    await settle();
    const from = published.length;
    own.stop();
    password(inner, 100);
    await settle();
    expect(fields()).toBe(2);
    parent.stop();
    expect(published.slice(from).flat().filter(isWhole)).toEqual([]);
  });
});

describe('the frame script stops and starts again in the same document (#1000, condition 2)', () => {
  it.each([
    ['in one turn', false],
    ['after the parent has taken over', true],
  ])('%s: no mask of the whole frame stays, and the frame is read once', async (_name, later) => {
    const { inner, script, last, fields } = page();
    const first = script();
    await settle();
    first.own.stop();
    if (later) await settle();
    script();
    await settle();
    expect(last().filter(isWhole)).toEqual([]);
    expect(fields()).toBe(1);
    password(inner, 100); // the new script watches
    await settle();
    expect(last().filter(isWhole)).toEqual([]);
    expect(fields()).toBe(2);
  });
});

describe('a farewell from a real pagehide (#1000, condition 3)', () => {
  it('takes nothing over: the leaving document still has its script, and the frame is masked whole as before', async () => {
    const { script, last, fields } = page();
    const { heard } = script();
    await settle();
    heard.get('pagehide')?.({ type: 'pagehide', isTrusted: true });
    await settle();
    expect(last().filter(isWhole)).toHaveLength(1);
    expect(fields()).toBe(0);
  });
});

describe('a stopped frame the parent cannot take over (#1000, condition 5)', () => {
  it.each([
    ['of another origin', { readable: false }],
    ['under maskSilentFrames', { maskSilentFrames: true }],
  ])('%s: is masked whole and stays so', async (_name, opts) => {
    const { inner, script, last, fields } = page(opts);
    const { own } = script();
    await settle();
    expect(fields()).toBe(1);
    own.stop();
    password(inner, 100);
    await settle();
    expect(last().filter(isWhole)).toHaveLength(1);
    document.body.appendChild(document.createElement('div')); // a later look changes nothing
    await settle();
    expect(last().filter(isWhole)).toHaveLength(1);
    expect(fields()).toBe(0);
  });
});

describe('what a stop posts (#1000)', () => {
  const byes = (sent: unknown[]) =>
    sent.filter((m) => '__bugsee_secure_bubble_bye' in (m as object));

  it('one farewell naming the script, once however often stop is called', async () => {
    const { script } = page();
    const { own, sent } = script();
    await settle();
    expect(byes(sent)).toEqual([]);
    own.stop();
    own.stop();
    expect(byes(sent)).toEqual([
      { __bugsee_secure_bubble_bye: 1, n: (sent[0] as { n: string }).n },
    ]);
  });

  it('none more after the farewell of a pagehide', async () => {
    const { script } = page();
    const { own, heard, sent } = script();
    await settle();
    heard.get('pagehide')?.({ type: 'pagehide', isTrusted: true });
    own.stop();
    expect(byes(sent)).toHaveLength(1);
  });

  it('a post that throws is reported and costs the rest of the stop nothing', async () => {
    const { inner } = page();
    const errors: unknown[] = [];
    const real = inner.defaultView as Window;
    let broken = false;
    const own = createObscuringComposer({
      document: inner as never,
      window: {
        addEventListener: real.addEventListener.bind(real),
        removeEventListener: real.removeEventListener.bind(real),
        dispatchEvent: real.dispatchEvent.bind(real),
        getComputedStyle: real.getComputedStyle.bind(real),
        parent: {
          postMessage: () => {
            if (broken) throw new Error('no post');
          },
        },
      } as never,
      isTopFrame: false,
      onError: (e) => errors.push(e),
    });
    own.start();
    await settle();
    broken = true;
    expect(() => own.stop()).not.toThrow();
    expect(errors).toEqual([new Error('no post')]);
  });
});

// The reader that takes over has heard none of the frames nested in that document: one it cannot read is masked whole until it
// reports to it.
describe('a takeover of a document that holds frames it cannot read (#1000)', () => {
  /** A frame of another origin inside `into`, 100px down, which reported one field to the script of `into`. */
  const nested = async (into: Document | ShadowRoot, win: Window, at = 100) => {
    const frame = (into.ownerDocument ?? (into as Document)).createElement('iframe');
    const source = {
      parent: win,
      close: () => {}, // jsdom closes every child window at teardown
      get document(): Document {
        throw new Error('cross-origin');
      },
    };
    Object.defineProperty(frame, 'contentWindow', { value: source });
    Object.defineProperty(frame, 'contentDocument', { get: () => null });
    Object.defineProperty(frame, 'offsetWidth', { value: 100 });
    Object.defineProperty(frame, 'offsetHeight', { value: 100 });
    frame.getBoundingClientRect = () =>
      ({ top: at, left: 0, bottom: at + 100, right: 100 }) as DOMRect;
    frame.style.border = '0';
    ((into as Document).body ?? into).appendChild(frame);
    const report = () => {
      const event = new (win as unknown as { MessageEvent: typeof MessageEvent }).MessageEvent(
        'message',
        {
          data: {
            __bugsee_secure_bubble: 1,
            areas: [{ type: 'text', top: 5, left: 5, bottom: 15, right: 55 }],
            n: 'nested',
            q: 1,
            h: 1,
          },
        },
      );
      Object.defineProperty(event, 'source', { value: source });
      win.dispatchEvent(event);
    };
    return { report };
  };
  // the nested frame's box, and its one field, both offset by the outer frame at (40,50) and its 2px border
  const box = { top: 152, left: 42, bottom: 252, right: 142 };
  const one = { top: 157, left: 47, bottom: 167, right: 97 };
  const covered = (areas: Area[]) =>
    areas.some(
      (a) =>
        a.top <= one.top && a.left <= one.left && a.bottom >= one.bottom && a.right >= one.right,
    );

  it('CONTROL: a document no script ever ran in is read as before, its unreadable silent frame left to native', async () => {
    const { parent, inner, published, last, fields } = page();
    parent.stop();
    await nested(inner, inner.defaultView as Window); // there before the parent first reads the document
    const late = createObscuringComposer({
      document: document as never,
      window: window as never,
      isTopFrame: true,
      onCompose: (areas) => void published.push(areas as never),
    });
    made.push(late);
    late.start();
    await settle();
    expect(fields()).toBe(1); // the parent reads it
    expect(last()).not.toContainEqual(expect.objectContaining(box));
  });

  it.each([
    'the document',
    'a shadow root',
    'a frame inside it',
  ])('in %s: masked whole, then by field once it reports', async (where) => {
    const { inner, script, published, last } = page();
    let win = inner.defaultView as Window;
    let into: Document | ShadowRoot = inner;
    if (where === 'a shadow root') {
      const host = inner.body.appendChild(inner.createElement('div'));
      into = host.attachShadow({ mode: 'open' });
    } else if (where === 'a frame inside it') {
      // a frame with no script, so it is the stopped script (then its successor) that reads it
      const between = inner.body.appendChild(inner.createElement('iframe'));
      between.style.border = '0';
      between.getBoundingClientRect = () =>
        ({ top: 0, left: 0, bottom: 300, right: 300 }) as DOMRect;
      Object.defineProperty(between, 'offsetWidth', { value: 300 });
      Object.defineProperty(between, 'offsetHeight', { value: 300 });
      into = between.contentDocument as Document;
      win = between.contentWindow as Window;
    }
    const child = await nested(into, win);
    const { own } = script();
    await settle();
    child.report();
    await settle();
    expect(covered(last())).toBe(true);
    const from = published.length;
    own.stop();
    await settle();
    expect(published.slice(from).every(covered)).toBe(true);
    expect(last()).toContainEqual(expect.objectContaining(box));
    child.report();
    await settle();
    expect(last()).not.toContainEqual(expect.objectContaining(box));
    expect(last()).toContainEqual(expect.objectContaining(one));
  });

  // Each push must hold the whole picture: one made while the new reader is still marking the frames would leave the rest bare, where
  // a farewell otherwise masks all of the frame.
  it.each([
    'two it cannot read',
    'one it cannot read beside one it can',
    'one in a shadow root and one outside',
  ])('%s: no push after the stop leaves a nested field bare', async (where) => {
    const { inner, script, published } = page();
    const win = inner.defaultView as Window;
    const root =
      where === 'one in a shadow root and one outside'
        ? inner.body.appendChild(inner.createElement('div')).attachShadow({ mode: 'open' })
        : inner;
    const children = [await nested(root, win)];
    if (where === 'one it cannot read beside one it can') {
      const readable = inner.body.appendChild(inner.createElement('iframe'));
      readable.getBoundingClientRect = () =>
        ({ top: 200, left: 0, bottom: 300, right: 100 }) as DOMRect;
      Object.defineProperty(readable, 'offsetWidth', { value: 100 });
      Object.defineProperty(readable, 'offsetHeight', { value: 100 });
      password(readable.contentDocument as Document, 10);
    } else {
      children.push(await nested(inner, win, 200));
    }
    const { own } = script();
    await settle();
    for (const child of children) child.report();
    await settle();
    const from = published.length;
    own.stop();
    await settle();
    const after = published.slice(from);
    expect(after.length).toBeGreaterThan(0);
    for (const areas of after) {
      expect(covered(areas)).toBe(true);
      // the second field, some 100px under the first: the other nested frame's, or the readable frame's own
      expect(areas.some((a) => a.top <= 265 && a.bottom >= 265)).toBe(true);
    }
  });

  it('CONTROL: a script that only went deaf (the stamp stays, as after a rewrite) is no stop: the nested frame is left as before', async () => {
    const { inner, script, last } = page();
    const child = await nested(inner, inner.defaultView as Window);
    const { heard, mute } = script();
    await settle();
    child.report();
    await settle();
    mute();
    // what document.open() does to the real stamp's listener: it stays stamped and unstopped, and hears nothing
    const ping = heard.get('__bugsee_frame_ping') as EventListener;
    (inner.defaultView as Window).removeEventListener('__bugsee_frame_ping', ping);
    password(inner, 100);
    document.body.appendChild(document.createElement('div'));
    await settle();
    expect(last()).toContainEqual(expect.objectContaining({ top: 152, left: 62 })); // the parent reads it
    expect(last()).not.toContainEqual(expect.objectContaining(box));
  });

  // The stopped script held it whole while it loaded; the new reader must not take it for one that has.
  it('a nested frame still loading stays masked', async () => {
    const { inner, script, published, last } = page();
    const { own } = script();
    await settle();
    const frame = inner.createElement('iframe');
    frame.setAttribute('src', 'https://other.example/slow');
    Object.defineProperty(frame, 'offsetWidth', { value: 100 });
    Object.defineProperty(frame, 'offsetHeight', { value: 100 });
    frame.getBoundingClientRect = () => ({ top: 100, left: 0, bottom: 200, right: 100 }) as DOMRect;
    frame.style.border = '0';
    // A browser shows the initial blank document until the navigation commits (jsdom shows the URL).
    const initial = document.implementation.createHTMLDocument('');
    Object.defineProperty(initial, 'URL', { value: 'about:blank' });
    Object.defineProperty(frame, 'contentDocument', { value: initial });
    inner.body.appendChild(frame);
    await settle();
    expect(last()).toContainEqual(expect.objectContaining(box));
    const from = published.length;
    own.stop();
    await settle();
    expect(published.length).toBeGreaterThan(from);
    for (const areas of published.slice(from)) {
      expect(areas).toContainEqual(expect.objectContaining(box));
    }
  });

  it.each([
    ['', false],
    [', the stamp function frozen too', true],
  ])('a stopped script whose stamp cannot be deleted (a frozen document%s) is taken over by the same rules', async (_name, deep) => {
    const { inner, script, last } = page();
    const { own } = script();
    await settle();
    const child = await nested(inner, inner.defaultView as Window);
    child.report();
    await settle();
    expect(last()).not.toContainEqual(expect.objectContaining(box));
    if (deep) {
      Object.freeze(
        (inner as unknown as Record<symbol, unknown>)[Symbol.for('__bugsee_frame_script')],
      );
    }
    Object.freeze(inner);
    own.stop();
    await settle();
    expect(last()).toContainEqual(expect.objectContaining(box));
  });

  it('a stamp the page made unreadable counts as stopped: the frame is read, by the takeover rules', async () => {
    const { inner, script, fields, last } = page();
    script();
    await settle();
    const child = await nested(inner, inner.defaultView as Window);
    child.report();
    await settle();
    Object.defineProperty(inner, Symbol.for('__bugsee_frame_script'), {
      configurable: true,
      get: () => {
        throw new Error('page');
      },
    });
    password(inner, 100);
    document.body.appendChild(document.createElement('div'));
    await settle();
    expect(fields()).toBeGreaterThanOrEqual(2);
    expect(last()).toContainEqual(expect.objectContaining(box));
  });

  // A parent's reader of a frame posts to the parent like a script does; a farewell from it would read as the script stopping.
  it('CONTROL: a reader the parent made (`selfWindow`) says no farewell when it is stopped', () => {
    const posted: unknown[] = [];
    const doc = document.implementation.createHTMLDocument('x');
    const reader = createObscuringComposer({
      document: doc as never,
      window: {
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        parent: { postMessage: (data: unknown) => void posted.push(data) },
      } as never,
      isTopFrame: false,
      selfWindow: {},
    });
    reader.start();
    reader.refresh();
    expect(posted.length).toBeGreaterThan(0);
    reader.stop();
    expect(posted.filter((d) => Object.hasOwn(d as object, '__bugsee_secure_bubble_bye'))).toEqual(
      [],
    );
  });

  it('a script started in a document already frozen (no stamp) still says it stopped', async () => {
    const { inner, script, last } = page({ readable: false });
    Object.freeze(inner);
    const { own } = script();
    await settle();
    expect(last().filter(isWhole)).toEqual([]);
    own.stop();
    await settle();
    expect(last()).toContainEqual(whole);
  });

  it('CONTROL: an ordinary start takes a frame already there for loaded, blank or not', async () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    frame.setAttribute('src', 'https://other.example/slow');
    Object.defineProperty(frame, 'offsetWidth', { value: 100 });
    Object.defineProperty(frame, 'offsetHeight', { value: 100 });
    frame.getBoundingClientRect = () => ({ top: 100, left: 0, bottom: 200, right: 100 }) as DOMRect;
    frame.style.border = '0';
    const initial = document.implementation.createHTMLDocument('');
    Object.defineProperty(initial, 'URL', { value: 'about:blank' });
    Object.defineProperty(frame, 'contentDocument', { value: initial });
    const published: Area[][] = [];
    const composer = createObscuringComposer({
      document: document as never,
      window: window as never,
      isTopFrame: true,
      onCompose: (areas) => void published.push(areas as never),
    });
    made.push(composer);
    composer.start();
    await settle();
    expect(published.length).toBeGreaterThan(0);
    expect(published.flat()).toEqual([]);
  });

  it('a reader whose start failed still publishes what it reads later, the keyboard flag included', async () => {
    const { inner, script, last } = page();
    const { own } = script();
    await settle();
    const win = inner.defaultView as Window;
    const add = win.addEventListener.bind(win);
    win.addEventListener = ((type: string, ...rest: [EventListener]) => {
      if (type === 'message') throw new Error('page-patched addEventListener');
      add(type, ...rest);
    }) as typeof win.addEventListener;
    own.stop();
    await settle();
    (inner.querySelector('input') as HTMLInputElement).focus();
    await settle();
    expect(last()).toContainEqual(expect.objectContaining({ type: 'text', focused: true }));
  });
});

// The key is public, so a page can send a farewell itself. It may mask more, or make the parent look again; it never lifts a mask.
describe('a farewell the script did not send (#1000)', () => {
  const forged = (n: string) => ({ __bugsee_secure_bubble_bye: 1, n });
  const running = async (opts: Parameters<typeof page>[0] = {}) => {
    const harness = page(opts);
    const started = harness.script();
    await settle();
    return { ...harness, ...started, n: (started.sent[0] as { n: string }).n };
  };

  it.each([
    ['of the same origin', {}],
    ['of another origin', { readable: false }],
    ['under maskSilentFrames', { maskSilentFrames: true }],
  ])('%s, the script alive: the frame is masked whole, as before this change', async (_n, opts) => {
    const { send, n, last } = await running(opts);
    send(forged(n));
    await settle();
    expect(last().filter(isWhole)).toHaveLength(1);
  });

  it('naming no script that reported: nothing changes', async () => {
    const { send, published, last } = await running();
    const before = [published.length, last()];
    send(forged('nobody'));
    await settle();
    expect([published.length, last()]).toEqual(before);
  });

  it('after the page removed the stamp: the parent reads the frame itself, every field still masked', async () => {
    const { send, n, inner, fields, published, mute } = await running();
    mute(); // the script, still alive, must not be what lifts anything here
    const from = published.length;
    delete (inner as unknown as Record<symbol, unknown>)[Symbol.for('__bugsee_frame_script')];
    password(inner, 100);
    send(forged(n));
    await settle();
    expect(published.slice(from).flat().filter(isWhole)).toEqual([]);
    expect(fields()).toBe(2);
  });

  it('for a document the frame no longer shows: the new one is masked whole, not read before it reports', async () => {
    const { send, n, navigate, last, fields } = await running({ navigable: true });
    navigate();
    send(forged(n)); // what a late real one looks like after a navigation
    await settle();
    expect(last().filter(isWhole)).toHaveLength(1);
    expect(fields()).toBe(0);
  });
});
