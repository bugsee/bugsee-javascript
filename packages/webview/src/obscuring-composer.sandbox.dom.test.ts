// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { getShadowTracker } from './shadow-roots';

// #879: a frame whose `sandbox` attribute lacks `allow-scripts` runs no frame script where nothing is injected (Android), so it never reports: it is masked
// whole UNTIL ITS WINDOW SENDS A REPORT THAT PROVES ITS SCRIPT RECEIVES EVENTS (#895; iOS injects a script that does not), in every mode, whatever
// `maskSilentFrames` says.
getShadowTracker();

const made: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  document.body.innerHTML = '';
});
const rect = { top: 50, left: 40, bottom: 350, right: 340 };
const box = (el: Element, top = 50, left = 40) => {
  (el as HTMLElement).getBoundingClientRect = () =>
    ({ top, left, bottom: top + 300, right: left + 300 }) as DOMRect;
  Object.defineProperty(el, 'offsetWidth', { value: 300 });
  Object.defineProperty(el, 'offsetHeight', { value: 300 });
};
/** A CROSS-ORIGIN frame stand-in (a window, no readable document), with an optional `sandbox` attribute. */
const frame = (sandbox: string | null, parent: ParentNode = document.body, tag = 'iframe') => {
  const el = parent.appendChild(document.createElement(tag));
  if (sandbox !== null) {
    el.setAttribute('sandbox', sandbox);
  }
  box(el);
  Object.defineProperty(el, 'contentDocument', { value: null, configurable: true });
  Object.defineProperty(el, 'contentWindow', {
    value: { parent: window, stand: 'in' },
    configurable: true,
  });
  return el;
};
const compose = (extra: Record<string, unknown> = {}) => {
  const pushed: unknown[][] = [];
  const c = createObscuringComposer({
    document: document as never,
    window: window as never,
    isTopFrame: true,
    onCompose: (a) => {
      pushed.push(a as never);
    },
    ...extra,
  });
  made.push(c);
  c.start();
  return { c, pushed };
};
const WHOLE = [{ type: 'hidden', ...rect }];

describe('a sandboxed frame without allow-scripts is masked whole until its window reports, in every mode (#879)', () => {
  for (const sandbox of ['', 'allow-same-origin', 'allow-forms allow-popups', '  allow-modals ']) {
    it(`sandbox="${sandbox}" is masked whole with maskSilentFrames OFF`, () => {
      frame(sandbox);
      const { c, pushed } = compose();
      expect(c.snapshot()).toEqual(WHOLE);
      expect(pushed[0]).toEqual(WHOLE); // from the first push
    });
  }

  // the browser splits on ASCII whitespace only: NBSP / vertical tab / U+2028 / U+3000 join the tokens into ONE unknown token (no scripts)
  for (const sandbox of [
    'allow-scripts\u00a0allow-forms',
    'allow-scripts\u000ballow-forms',
    'allow-scripts\u2028allow-forms',
    'allow-scripts\u3000allow-forms',
    'allow-forms\ufeffallow-scripts',
  ]) {
    it(`sandbox with a NON-ASCII separator (${JSON.stringify(sandbox)}) has no allow-scripts token: masked whole`, () => {
      frame(sandbox);
      const { c } = compose();
      expect(c.snapshot()).toEqual(WHOLE);
    });
  }

  for (const sandbox of [
    'allow-scripts',
    'ALLOW-SCRIPTS',
    'allow-forms allow-scripts allow-same-origin',
    'allow-forms\tAllow-Scripts\nallow-popups',
  ]) {
    it(`sandbox="${sandbox.replace(/\s/g, ' ')}" (scripts allowed) is NOT masked by this rule`, () => {
      frame(sandbox);
      const { c } = compose();
      expect(c.snapshot()).toEqual([]);
    });
  }

  it('a frame with no sandbox attribute, and tokens that merely contain the word, are not sandboxed', () => {
    frame(null);
    frame('allow-scripts-not allow-forms');
    const { c } = compose();
    // the second one has NO allow-scripts token (a different token): it is sandboxed
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('is masked from a frame inside an open shadow root', () => {
    const root = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    frame('', root);
    const { c } = compose();
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('is one area, not two, with maskSilentFrames on (the silent rule and the sandbox rule do not double up)', () => {
    frame('');
    const { c } = compose({ maskSilentFrames: true });
    expect(c.snapshot()).toEqual(WHOLE);
  });

  const bubble = (source: unknown, areas: unknown[], n?: string, q?: number, bye = false) => {
    const event = new MessageEvent('message', {
      data: bye
        ? { __bugsee_secure_bubble_bye: 1, ...(n !== undefined ? { n } : {}) }
        : {
            __bugsee_secure_bubble: 1,
            h: 1,
            areas,
            ...(n !== undefined ? { n } : {}),
            ...(q !== undefined ? { q } : {}),
          },
    });
    Object.defineProperty(event, 'source', { value: source });
    window.dispatchEvent(event);
  };
  const win = (el: Element) => (el as HTMLIFrameElement).contentWindow;
  const inner = { type: 'text', top: 1, left: 2, bottom: 3, right: 4 };

  // iOS (WKWebView) injects its user scripts even into a frame sandboxed without allow-scripts, so such a frame REPORTS there and is masked by field;
  // where nothing is injected (Android WebView / Chromium) it never reports and stays masked whole. The release rule is maskSilentFrames's.
  it('is released by a report of its CURRENT window (iOS: the injected script reports), in default mode', () => {
    const el = frame('allow-forms');
    const { c } = compose();
    expect(c.snapshot()).toEqual(WHOLE);
    bubble(win(el), [inner], 'doc-1', 1);
    expect(c.snapshot()).toEqual([
      { type: 'text', top: 53, left: 44, bottom: 55, right: 46 }, // offset by the iframe (and its inset)
    ]);
  });

  it('a load after a report masks it whole again until a NEWER report (a navigation re-masks)', () => {
    const el = frame('');
    const { c } = compose();
    bubble(win(el), [inner], 'doc-1', 1);
    expect(c.snapshot()).toHaveLength(1);
    expect(c.snapshot()).not.toEqual(WHOLE);
    el.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual(WHOLE);
    bubble(win(el), [inner], 'doc-1', 1); // in flight, not newer
    expect(c.snapshot()).toEqual(WHOLE);
    bubble(win(el), [inner], 'doc-2', 1); // a new document's script
    expect(c.snapshot()).not.toEqual(WHOLE);
  });

  it('a farewell (pagehide) of the reporting document masks it whole at once', () => {
    const el = frame('');
    const { c } = compose();
    bubble(win(el), [inner], 'doc-1', 3);
    expect(c.snapshot()).not.toEqual(WHOLE);
    bubble(win(el), [], 'doc-1', undefined, true);
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('a frame that is NOT sandboxed keeps the default behaviour: a load or a farewell never masks it', () => {
    const el = frame(null);
    const { c, pushed } = compose();
    bubble(win(el), [inner], 'doc-1', 1);
    const after = pushed.length;
    const fine = c.snapshot();
    expect(fine).toHaveLength(1);
    el.dispatchEvent(new Event('load'));
    bubble(win(el), [], 'doc-1', undefined, true);
    expect(c.snapshot()).toEqual(fine);
    expect(pushed.length).toBe(after);
  });

  it('a stale sandboxed frame is one whole area, not its old fine areas as well', () => {
    const el = frame('');
    const { c } = compose();
    bubble(win(el), [inner], 'doc-1', 1);
    el.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('a sandboxed frame inside an open shadow root is released and re-masked like the others', () => {
    const root = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    const el = frame('', root);
    const { c } = compose();
    expect(c.snapshot()).toEqual(WHOLE);
    bubble(win(el), [], 'doc-1', 1);
    expect(c.snapshot()).toEqual([]);
    el.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('follows the attribute towards MORE restriction at once: adding sandbox, or dropping allow-scripts, masks and pushes', async () => {
    const el = frame(null);
    const { c, pushed } = compose();
    expect(c.snapshot()).toEqual([]);
    el.setAttribute('sandbox', 'allow-forms');
    await new Promise((r) => setTimeout(r, 30));
    expect(pushed[pushed.length - 1]).toEqual(WHOLE);
    const other = frame('allow-scripts', document.body);
    box(other, 500, 40);
    await new Promise((r) => setTimeout(r, 30));
    expect(c.snapshot()).toEqual(WHOLE);
    other.setAttribute('sandbox', '');
    await new Promise((r) => setTimeout(r, 30));
    expect(c.snapshot()).toHaveLength(2);
  });

  it('an attribute that cannot be read fails closed: masked whole', () => {
    const el = frame('allow-scripts');
    el.getAttribute = ((name: string) => {
      if (name === 'sandbox') {
        throw new Error('hostile');
      }
      return null;
    }) as never;
    const { c } = compose();
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('a frame added after start is masked from the next push', async () => {
    const { c, pushed } = compose();
    expect(c.snapshot()).toEqual([]);
    frame('allow-forms');
    await new Promise((r) => setTimeout(r, 30));
    expect(pushed[pushed.length - 1]).toEqual(WHOLE);
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('only <iframe> has a sandbox: a <frame> or <object> with the attribute is not special', () => {
    frame('', document.body, 'object');
    const { c } = compose();
    expect(c.snapshot()).toEqual([]);
  });

  it('a sandboxed same-origin frame (allow-same-origin, no scripts) is masked whole and the parent never attaches to read it', () => {
    const el = document.body.appendChild(document.createElement('iframe'));
    el.setAttribute('sandbox', 'allow-same-origin');
    box(el);
    const d = el.contentDocument as Document;
    const field = d.body.appendChild(d.createElement('input'));
    field.type = 'password';
    field.getBoundingClientRect = () =>
      ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
    const { c } = compose();
    expect(c.snapshot()).toEqual(WHOLE); // exactly one area: the whole frame, no finer rects beside it
  });
});

describe('the keyboard flag of a sandboxed frame (#879)', () => {
  it('a focused sandboxed frame claims the keyboard, and a focus change pushes (default mode)', async () => {
    const el = frame('') as HTMLElement;
    el.tabIndex = 0;
    const { c, pushed } = compose();
    expect(c.snapshot()).toEqual(WHOLE);
    el.focus();
    window.dispatchEvent(new Event('blur'));
    await new Promise((r) => setTimeout(r, 30));
    expect(pushed[pushed.length - 1]).toEqual([{ type: 'text', ...rect, focused: true }]);
  });
});

describe('review round 2 (#879)', () => {
  it('a farewell or load of a NON-sandboxed frame never marks it stale, even with a sandboxed frame beside it (default mode)', () => {
    const plain = frame(null);
    frame('allow-forms');
    const { c, pushed } = compose();
    const bubble = (source: unknown, bye: boolean) => {
      const event = new MessageEvent('message', {
        data: bye
          ? { __bugsee_secure_bubble_bye: 1, n: 'doc-p' }
          : {
              __bugsee_secure_bubble: 1,
              h: 1,
              areas: [{ type: 'text', top: 1, left: 2, bottom: 3, right: 4 }],
              n: 'doc-p',
              q: 1,
            },
      });
      Object.defineProperty(event, 'source', { value: source });
      window.dispatchEvent(event);
    };
    bubble((plain as HTMLIFrameElement).contentWindow, false);
    const before = c.snapshot();
    const count = pushed.length;
    bubble(null, true);
    plain.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual(before);
    expect(pushed.length).toBe(count);
  });

  it('default mode: focus moving in and out of a PLAIN frame beside a sandboxed one pushes nothing', async () => {
    const plain = frame(null) as HTMLElement;
    plain.tabIndex = 0;
    frame('allow-forms');
    let active: Element | null = document.body;
    Object.defineProperty(document, 'activeElement', { get: () => active, configurable: true });
    try {
      const { pushed } = compose();
      const event = new MessageEvent('message', {
        data: {
          __bugsee_secure_bubble: 1,
          h: 1,
          areas: [{ type: 'text', top: 1, left: 2, bottom: 3, right: 4 }],
        },
      });
      Object.defineProperty(event, 'source', {
        value: (plain as unknown as HTMLIFrameElement).contentWindow,
      });
      window.dispatchEvent(event); // the plain frame has reported: frames() now lists it
      const count = pushed.length;
      active = plain;
      window.dispatchEvent(new Event('blur'));
      await new Promise((r) => setTimeout(r, 30));
      active = document.body;
      window.dispatchEvent(new Event('blur'));
      await new Promise((r) => setTimeout(r, 30));
      expect(pushed.length).toBe(count);
    } finally {
      delete (document as unknown as Record<string, unknown>).activeElement;
    }
  });

  it('an attribute that reads as null fails closed (masked whole)', () => {
    const el = frame('allow-scripts');
    el.getAttribute = (() => null) as never;
    const { c } = compose();
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('a sandboxed frame that moves only SIDEWAYS is re-pushed', async () => {
    const el = frame('');
    const { c, pushed } = compose();
    expect(c.snapshot()).toEqual(WHOLE);
    // a first gated trigger takes the baseline (a recompute leaves none, so the next check would post whatever it finds)
    document.dispatchEvent(new Event('transitionend', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 250));
    box(el, 50, 90);
    document.dispatchEvent(new Event('transitionend', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 400));
    expect(pushed[pushed.length - 1]).toEqual([
      { type: 'hidden', top: 50, left: 90, bottom: 350, right: 390 },
    ]);
  });

  it('default mode: focus moving in and out of an ordinary frame pushes nothing and queries nothing', async () => {
    const plain = frame(null) as HTMLElement;
    plain.tabIndex = 0;
    const { pushed } = compose();
    const count = pushed.length;
    const original = document.querySelectorAll.bind(document);
    let queries = 0;
    document.querySelectorAll = ((s: string) => {
      queries++;
      return original(s);
    }) as never;
    try {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('blur'));
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      document.querySelectorAll = original as never;
    }
    expect(pushed.length).toBe(count);
    expect(queries).toBe(0);
  });
});

describe('the layout gate sees a sandboxed frame (#879)', () => {
  it('a frame that MOVES without any DOM mutation is re-pushed (a finished CSS transition, never a mutation)', async () => {
    const el = frame('');
    const { c, pushed } = compose();
    expect(c.snapshot()).toEqual(WHOLE);
    // a first gated trigger takes the baseline (a recompute leaves none, so the next check would post whatever it finds)
    document.dispatchEvent(new Event('transitionend', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 250));
    box(el, 120, 90);
    document.dispatchEvent(new Event('transitionend', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 400));
    expect(pushed[pushed.length - 1]).toEqual([
      { type: 'hidden', top: 120, left: 90, bottom: 420, right: 390 },
    ]);
  });

  it('a sandboxed same-origin frame is never read by the parent-side attachment', () => {
    const el = document.body.appendChild(document.createElement('iframe'));
    el.setAttribute('sandbox', 'allow-same-origin');
    box(el);
    const d = el.contentDocument as Document;
    const field = d.body.appendChild(d.createElement('input'));
    field.type = 'password';
    let reads = 0;
    field.getBoundingClientRect = () => {
      reads++;
      return { top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 } as DOMRect;
    };
    compose();
    expect(reads).toBe(0);
  });
});

describe('a tap out of a sandboxed frame (only window blur fires) drops the keyboard flag (#879)', () => {
  it.each([
    false,
    true,
  ])('maskSilentFrames=%s: focused at launch, then focus leaves with no document event', async (silent) => {
    const el = frame('') as HTMLElement;
    let active: Element | null = el;
    Object.defineProperty(document, 'activeElement', { get: () => active, configurable: true });
    try {
      const { c, pushed } = compose({ maskSilentFrames: silent });
      expect(c.snapshot()).toEqual([{ type: 'text', ...rect, focused: true }]);
      active = document.body;
      window.dispatchEvent(new Event('blur'));
      await new Promise((r) => setTimeout(r, 30));
      expect(pushed[pushed.length - 1]).toEqual(WHOLE);
    } finally {
      delete (document as unknown as Record<string, unknown>).activeElement;
    }
  });
});

// The browser applies a changed `sandbox` attribute only at the frame's NEXT navigation: the document showing stays script-less. So a frame once seen without
// allow-scripts keeps the rule (masked whole until it reports, again after a load) for as long as it holds that browsing context.
describe('a frame once seen sandboxed keeps the rule after the attribute is widened (#879)', () => {
  const send = (source: unknown, data: Record<string, unknown>) => {
    const event = new MessageEvent('message', { data });
    Object.defineProperty(event, 'source', { value: source });
    window.dispatchEvent(event);
  };
  const report = (el: Element, n: string, q: number) =>
    send((el as HTMLIFrameElement).contentWindow, {
      __bugsee_secure_bubble: 1,
      h: 1,
      areas: [{ type: 'text', top: 1, left: 2, bottom: 3, right: 4 }],
      n,
      q,
    });
  const FINE = [{ type: 'text', top: 53, left: 44, bottom: 55, right: 46 }];
  const widen: Array<[string, (el: Element) => void]> = [
    ['allow-scripts is added', (el) => el.setAttribute('sandbox', 'allow-forms allow-scripts')],
    ['the sandbox attribute is removed', (el) => el.removeAttribute('sandbox')],
  ];
  const tick = () => new Promise((r) => setTimeout(r, 30));

  for (const [name, change] of widen) {
    it(`stays masked whole when ${name}, in the push, the pull and after a load`, async () => {
      const el = frame('allow-forms');
      const { c, pushed } = compose();
      change(el);
      await tick();
      expect(c.snapshot()).toEqual(WHOLE);
      expect(pushed[pushed.length - 1]).toEqual(WHOLE);
      // a load is no proof that the widened flags apply (Chromium commits an already started navigation with the old ones)
      el.dispatchEvent(new Event('load'));
      expect(c.snapshot()).toEqual(WHOLE);
    });

    it(`when ${name}: a report unmasks by field, and a later load or farewell masks whole again`, async () => {
      const el = frame('');
      const { c } = compose();
      change(el);
      await tick();
      report(el, 'doc-1', 1);
      expect(c.snapshot()).toEqual(FINE);
      el.dispatchEvent(new Event('load'));
      expect(c.snapshot()).toEqual(WHOLE);
      report(el, 'doc-2', 1);
      expect(c.snapshot()).toEqual(FINE);
      send(null, { __bugsee_secure_bubble_bye: 1, n: 'doc-2' });
      expect(c.snapshot()).toEqual(WHOLE);
    });
  }

  it('an iOS report that came BEFORE the widening keeps field masking, and the next load masks whole', async () => {
    const el = frame('');
    const { c } = compose();
    report(el, 'doc-1', 1);
    el.removeAttribute('sandbox');
    await tick();
    expect(c.snapshot()).toEqual(FINE);
    el.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('a NEW browsing context (the element was re-inserted) under the widened attribute is not held', async () => {
    const el = frame('');
    const { c } = compose();
    el.removeAttribute('sandbox');
    await tick();
    expect(c.snapshot()).toEqual(WHOLE);
    Object.defineProperty(el, 'contentWindow', {
      value: { parent: window, stand: 'new' },
      configurable: true,
    });
    expect(c.snapshot()).toEqual([]);
  });

  it('a re-inserted frame that is still restrictive is held on its new window', async () => {
    const el = frame('');
    const { c } = compose();
    expect(c.snapshot()).toEqual(WHOLE);
    Object.defineProperty(el, 'contentWindow', {
      value: { parent: window, stand: 'new' },
      configurable: true,
    });
    expect(c.snapshot()).toEqual(WHOLE);
    el.removeAttribute('sandbox');
    await tick();
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('holds only the frame that was seen: a plain neighbour stays unmasked, a removed held frame leaves nothing', async () => {
    const held = frame('');
    const plain = frame(null);
    box(plain, 500, 40);
    const { c } = compose();
    held.removeAttribute('sandbox');
    await tick();
    expect(c.snapshot()).toEqual(WHOLE);
    held.remove();
    expect(c.snapshot()).toEqual([]);
  });

  it('holds a frame in an open shadow root too', async () => {
    const root = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    const el = frame('', root);
    const { c } = compose();
    el.removeAttribute('sandbox');
    await tick();
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('a held same-origin frame is not read by the parent-side attachment (which would lift the mask)', async () => {
    const el = document.body.appendChild(document.createElement('iframe'));
    el.setAttribute('sandbox', 'allow-same-origin');
    box(el);
    const d = el.contentDocument as Document;
    const field = d.body.appendChild(d.createElement('input'));
    field.type = 'password';
    let reads = 0;
    field.getBoundingClientRect = () => {
      reads++;
      return { top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 } as DOMRect;
    };
    const { c } = compose();
    el.removeAttribute('sandbox');
    await tick();
    expect(c.snapshot()).toEqual(WHOLE);
    expect(reads).toBe(0);
  });
});

describe('a restriction widened again before the composer could read it is taken from the mutation records (#879)', () => {
  const tick = () => new Promise((r) => setTimeout(r, 30));
  const reportEmpty = (el: Element) => {
    const event = new MessageEvent('message', {
      data: { __bugsee_secure_bubble: 1, h: 1, areas: [], n: 'doc-1', q: 1 },
    });
    Object.defineProperty(event, 'source', { value: (el as HTMLIFrameElement).contentWindow });
    window.dispatchEvent(event);
  };

  it('narrow, navigate, re-widen in ONE task: the load masks the frame whole (nothing will report)', async () => {
    const el = frame('allow-scripts');
    const { c } = compose();
    reportEmpty(el);
    expect(c.snapshot()).toEqual([]);
    el.setAttribute('sandbox', 'allow-forms');
    el.setAttribute('sandbox', 'allow-scripts');
    await tick();
    el.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('adding then removing the restriction in one task holds a never-reported frame', async () => {
    const el = frame(null);
    const { c, pushed } = compose();
    el.setAttribute('sandbox', '');
    el.removeAttribute('sandbox');
    await tick();
    expect(c.snapshot()).toEqual(WHOLE);
    expect(pushed[pushed.length - 1]).toEqual(WHOLE);
  });

  it('a frame inserted restrictive and widened in the same task is held, in a shadow root too', async () => {
    const root = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    const { c } = compose();
    const el = frame('', root);
    el.setAttribute('sandbox', 'allow-scripts');
    await tick();
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('a change that never lacked allow-scripts holds nothing', async () => {
    const el = frame(null);
    const other = frame('allow-scripts');
    const { c } = compose();
    el.setAttribute('sandbox', 'allow-scripts'); // was absent
    other.setAttribute('sandbox', 'allow-scripts allow-forms'); // had scripts
    el.setAttribute('title', 'x');
    el.setAttribute('title', 'y'); // an old value without the token, on another attribute
    await tick();
    expect(c.snapshot()).toEqual([]);
  });
});

describe('shadow-root load listeners act only on frames (#879)', () => {
  const tick = () => new Promise((r) => setTimeout(r, 30));
  const countQueries = async (silent: boolean, tag: string) => {
    const root = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    const el = root.appendChild(document.createElement(tag));
    if (tag === 'iframe') {
      // jsdom gives an iframe in a shadow root no window
      Object.defineProperty(el, 'contentWindow', { value: { parent: window } });
    }
    compose({ maskSilentFrames: silent });
    await tick();
    const original = root.querySelectorAll.bind(root);
    let queries = 0;
    root.querySelectorAll = ((s: string) => {
      queries++;
      return original(s);
    }) as never;
    el.dispatchEvent(new Event('load'));
    return queries;
  };

  it('an image load inside a shadow root queries nothing, in either mode', async () => {
    expect(await countQueries(false, 'img')).toBe(0);
    document.body.innerHTML = '';
    expect(await countQueries(true, 'img')).toBe(0);
  });
  it('a frame load there still looks at the frames', async () => {
    expect(await countQueries(false, 'iframe')).toBeGreaterThan(0);
  });
});

describe('review round 3 (#879)', () => {
  const tick = () => new Promise((r) => setTimeout(r, 30));

  it('a focused sandboxed frame REPLACED by another pushes the keyboard flag when the new one takes focus', async () => {
    const first = frame('');
    let active: Element | null = first;
    Object.defineProperty(document, 'activeElement', { get: () => active, configurable: true });
    try {
      const { pushed } = compose();
      window.dispatchEvent(new Event('blur'));
      await tick();
      first.remove();
      active = document.body;
      const second = frame('');
      await tick();
      expect(pushed[pushed.length - 1]).toEqual(WHOLE);
      active = second;
      window.dispatchEvent(new Event('blur'));
      await tick();
      expect(pushed[pushed.length - 1]).toEqual([{ type: 'text', ...rect, focused: true }]);
    } finally {
      delete (document as unknown as Record<string, unknown>).activeElement;
    }
  });

  it('a frame whose window cannot be read while its record is handled is reported; the other records still hold', async () => {
    const onError = vi.fn();
    const uncaught: unknown[] = [];
    const listen = (event: Event) => {
      uncaught.push(event);
      event.preventDefault();
    };
    window.addEventListener('error', listen);
    try {
      const bad = frame(null);
      const good = frame(null);
      box(good, 500, 40);
      const { c } = compose({ onError });
      let reads = 0;
      Object.defineProperty(bad, 'contentWindow', {
        get: () => {
          // only the FIRST read (the record's) throws, so the report below is that path's, not a later compose's
          if (reads++ === 0) {
            throw new Error('hostile window');
          }
          return null;
        },
        configurable: true,
      });
      for (const el of [bad, good]) {
        el.setAttribute('sandbox', '');
        el.removeAttribute('sandbox');
      }
      await tick();
      expect(uncaught).toEqual([]);
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'hostile window' }));
      bad.remove();
      expect(c.snapshot()).toEqual([
        { type: 'hidden', top: 500, left: 40, bottom: 800, right: 340 },
      ]);
    } finally {
      window.removeEventListener('error', listen);
    }
  });
});

// WebKit runs an injected script in a frame without allow-scripts but delivers it NO events, `message` included: it never hears its own sub-frames' reports,
// so its report must not stand for them.
describe('a child frame whose script receives no events masks its nested frames whole (#879)', () => {
  const nestedAreas = (dispatch: ((event: Event) => unknown) | undefined, isTopFrame = false) => {
    frame(null);
    const posts: Array<{ areas?: unknown[] }> = [];
    const pushed: unknown[][] = [];
    const childWindow = {
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
      getComputedStyle: window.getComputedStyle.bind(window),
      ...(dispatch !== undefined ? { dispatchEvent: dispatch } : {}),
      parent: { postMessage: (m: { areas?: unknown[] }) => posts.push(m) },
    };
    const c = createObscuringComposer({
      document: document as never,
      window: childWindow as never,
      isTopFrame,
      onCompose: (a) => {
        pushed.push(a);
      },
    });
    made.push(c);
    c.start();
    return isTopFrame ? pushed[pushed.length - 1] : posts[posts.length - 1]?.areas;
  };

  it('a deaf child posts the nested frame as a whole rect', () => {
    expect(nestedAreas(() => true)).toEqual(WHOLE);
  });
  it('a probe that throws counts as deaf (fail closed)', () => {
    expect(
      nestedAreas(() => {
        throw new Error('patched');
      }),
    ).toEqual(WHOLE);
  });
  it('a child that hears its probe keeps the default: a silent nested frame is not masked', () => {
    expect(nestedAreas((e) => window.dispatchEvent(e))).toEqual([]);
  });
  it('a window without dispatchEvent, and the top frame, are not probed', () => {
    expect(nestedAreas(undefined)).toEqual([]);
    document.body.innerHTML = '';
    expect(nestedAreas(() => true, true)).toEqual([]);
  });
  it('the probe leaves no listener behind', () => {
    const added: string[] = [];
    const removed: string[] = [];
    const add = vi.spyOn(window, 'addEventListener').mockImplementation(((t: string) => {
      added.push(t);
    }) as never);
    const remove = vi.spyOn(window, 'removeEventListener').mockImplementation(((t: string) => {
      removed.push(t);
    }) as never);
    try {
      createObscuringComposer({
        document: document as never,
        window: window as never,
        isTopFrame: false,
      });
      expect(added).toHaveLength(1);
      expect(removed).toEqual(added);
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });
});

describe('a restriction on an attached frame, widened again at once (#879)', () => {
  it('an attached same-origin frame restricted and widened in one task is masked whole in that very push', async () => {
    const el = document.body.appendChild(document.createElement('iframe'));
    box(el);
    const d = el.contentDocument as Document;
    const field = d.body.appendChild(d.createElement('input'));
    field.type = 'password';
    field.getBoundingClientRect = () =>
      ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
    const { pushed } = compose();
    expect(pushed[pushed.length - 1]).toEqual([expect.objectContaining({ type: 'text' })]);
    el.setAttribute('sandbox', '');
    el.removeAttribute('sandbox');
    await new Promise((r) => setTimeout(r, 30));
    expect(pushed[pushed.length - 1]).toEqual(WHOLE);
  });
});

describe('a deaf child composer attaches to nothing (#879)', () => {
  it('a readable nested frame stays masked whole: it would be read once (its about:blank) and never heard again', async () => {
    const el = document.body.appendChild(document.createElement('iframe'));
    box(el);
    const posts: Array<{ areas?: unknown[] }> = [];
    const childWindow = {
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
      getComputedStyle: window.getComputedStyle.bind(window),
      dispatchEvent: () => true,
      parent: { postMessage: (m: { areas?: unknown[] }) => posts.push(m) },
    };
    const c = createObscuringComposer({
      document: document as never,
      window: childWindow as never,
      isTopFrame: false,
    });
    made.push(c);
    c.start();
    await new Promise((r) => setTimeout(r, 30));
    expect(posts[posts.length - 1]?.areas).toEqual(WHOLE);
    expect(c.snapshot()).toEqual(WHOLE);
  });
});

// WebKit delivers no window `load` to a script-disabled document, so the usual "post once more when loaded" never runs and the parent's `load` re-mask of
// the frame would stick. An IntersectionObserver callback does arrive there: it watches readyState until the document is complete.
describe('a deaf frame script posts once more when its document has loaded (#879)', () => {
  let state = 'loading';
  afterEach(() => {
    delete (document as unknown as Record<string, unknown>).readyState;
  });
  const start = (opts: { hears?: boolean; observer?: unknown; onError?: () => void } = {}) => {
    state = 'loading';
    Object.defineProperty(document, 'readyState', { get: () => state, configurable: true });
    const field = document.body.appendChild(document.createElement('input'));
    field.type = 'password';
    let top = 10;
    field.getBoundingClientRect = () =>
      ({ top, left: 20, bottom: top + 30, right: 120, width: 100, height: 30 }) as DOMRect;
    const observers: Array<{
      fire(): void;
      observed: unknown[];
      disconnect(): void;
      disconnected: number;
    }> = [];
    class Observer {
      observed: unknown[] = [];
      disconnected = 0;
      constructor(private cb: () => void) {
        observers.push(this as never);
      }
      observe(t: unknown) {
        this.observed.push(t);
      }
      disconnect() {
        this.disconnected++;
      }
      fire() {
        this.cb();
      }
    }
    const posts: Array<{ areas: Array<{ top: number }> }> = [];
    const childWindow = {
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
      getComputedStyle: window.getComputedStyle.bind(window),
      dispatchEvent: (e: Event) => (opts.hears === true ? window.dispatchEvent(e) : true),
      IntersectionObserver: 'observer' in opts ? opts.observer : Observer,
      parent: { postMessage: (m: never) => posts.push(m) },
    };
    const c = createObscuringComposer({
      document: document as never,
      window: childWindow as never,
      isTopFrame: false,
      ...(opts.onError !== undefined ? { onError: opts.onError } : {}),
    });
    made.push(c);
    c.start();
    return {
      c,
      posts,
      observers,
      move: (to: number) => {
        top = to;
      },
    };
  };

  it('watches until complete, then posts the areas as they are NOW, once, and stops watching', () => {
    const { posts, observers, move } = start();
    const io = observers[0] as (typeof observers)[number];
    // its OWN detached element: nothing of the page is needed (at document start there may be no <html> yet), and nothing is added to it
    expect(io.observed).toHaveLength(1);
    expect(io.observed[0]).toBeInstanceOf(Element);
    expect((io.observed[0] as Element).isConnected).toBe(false);
    const before = posts.length;
    io.fire(); // still loading: watch again, post nothing
    expect(posts.length).toBe(before);
    expect(io.observed).toHaveLength(2);
    move(70); // late layout nothing else would tell a deaf script about
    state = 'complete';
    io.fire();
    expect(posts.length).toBe(before + 1);
    expect(posts[posts.length - 1]?.areas[0]?.top).toBe(70);
    expect(io.observed).toHaveLength(2);
    expect(io.disconnected).toBe(2);
  });

  it('the late post is the new baseline: a layout that then returns to where it was is posted again', async () => {
    const { posts, observers, move } = start();
    const io = observers[0] as (typeof observers)[number];
    const change = async () => {
      document.body.appendChild(document.createElement('div')); // a DOM change: the only thing a deaf script hears
      await new Promise((r) => setTimeout(r, 30));
    };
    await change(); // takes the baseline at the first position
    move(70);
    state = 'complete';
    io.fire();
    expect(posts[posts.length - 1]?.areas[0]?.top).toBe(70);
    move(10);
    await change();
    expect(posts[posts.length - 1]?.areas[0]?.top).toBe(10);
  });

  it('gives up after a bounded number of checks (the frame then stays masked whole)', () => {
    const { observers } = start();
    const io = observers[0] as (typeof observers)[number];
    for (let i = 0; i < 4000; i++) io.fire();
    expect(io.observed).toHaveLength(3600);
  });

  it('stop() disconnects the watch and a late callback does nothing', () => {
    const { c, posts, observers } = start();
    const io = observers[0] as (typeof observers)[number];
    c.stop();
    expect(io.disconnected).toBe(1);
    const count = posts.length;
    io.fire(); // still loading: a stopped composer must not start watching again
    expect(io.observed).toHaveLength(1);
    state = 'complete';
    io.fire();
    expect(posts.length).toBe(count);
  });

  it('is not used by a script that hears events', () => {
    expect(start({ hears: true }).observers).toHaveLength(0);
  });

  it('a missing observer changes nothing; one that throws is reported', () => {
    expect(() => start({ observer: undefined })).not.toThrow();
    document.body.innerHTML = '';
    const onError = vi.fn();
    start({
      onError,
      observer: class {
        constructor() {
          throw new Error('no observer');
        }
      },
    });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'no observer' }));
  });

  it('a callback that fails is reported, never thrown into the frame', () => {
    const onError = vi.fn();
    const { observers } = start({ onError });
    const io = observers[0] as (typeof observers)[number];
    io.disconnect = () => {
      throw new Error('disconnect');
    };
    expect(() => io.fire()).not.toThrow();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'disconnect' }));
    io.disconnect = () => {};
  });
});

// A script that receives no events cannot keep its rects fresh (a scroll is never reported, #895): a sandboxed or held frame is released only by a report
// that PROVES its script is heard (`h: 1`, the child composer's self-probe). Anything else, an older frame script's report included, keeps it whole.
describe('a sandboxed frame is released only by a report that proves its script receives events (#895)', () => {
  const tick = () => new Promise((r) => setTimeout(r, 30));
  const send = (el: Element, proof: Record<string, unknown>, q = 1, focused = false) => {
    const event = new MessageEvent('message', {
      data: {
        __bugsee_secure_bubble: 1,
        areas: [
          { type: 'text', top: 1, left: 2, bottom: 3, right: 4, ...(focused ? { focused } : {}) },
        ],
        n: 'doc-1',
        q,
        ...proof,
      },
    });
    Object.defineProperty(event, 'source', { value: (el as HTMLIFrameElement).contentWindow });
    window.dispatchEvent(event);
  };
  const FINE = [{ type: 'text', top: 53, left: 44, bottom: 55, right: 46 }];

  for (const [name, proof] of [
    ['no proof (an older frame script)', {}],
    ['h: 0', { h: 0 }],
    ['h: true', { h: true }],
    ["h: '1'", { h: '1' }],
    ['h: 2', { h: 2 }],
  ] as const) {
    it(`a report with ${name} does not lift the mask: one whole area, none of the reported ones`, () => {
      const el = frame('');
      const { c, pushed } = compose();
      send(el, proof);
      expect(c.snapshot()).toEqual(WHOLE);
      expect(pushed[pushed.length - 1]).toEqual(WHOLE);
    });
  }

  it('the proof counts per report: a later report without it masks whole again, one with it releases again', () => {
    const el = frame('');
    const { c } = compose();
    send(el, { h: 1 }, 1);
    expect(c.snapshot()).toEqual(FINE);
    send(el, {}, 2);
    expect(c.snapshot()).toEqual(WHOLE);
    send(el, { h: 1 }, 3);
    expect(c.snapshot()).toEqual(FINE);
  });

  it('a HELD frame (attribute widened) needs the proof too', async () => {
    const el = frame('');
    const { c } = compose();
    el.removeAttribute('sandbox');
    await tick();
    send(el, {});
    expect(c.snapshot()).toEqual(WHOLE);
    send(el, { h: 1 }, 2);
    expect(c.snapshot()).toEqual(FINE);
  });

  for (const silent of [false, true]) {
    it(`a frame that is not sandboxed needs no proof (maskSilentFrames=${silent})`, () => {
      const el = frame(null);
      const { c } = compose({ maskSilentFrames: silent });
      send(el, {});
      expect(c.snapshot()).toEqual(FINE);
    });
  }

  it('the keyboard flag of a frame kept whole follows the parent focus, not what the unheard script claimed', async () => {
    const el = frame('');
    let active: Element | null = el;
    Object.defineProperty(document, 'activeElement', { get: () => active, configurable: true });
    try {
      const { c, pushed } = compose();
      send(el, {}, 1, true);
      window.dispatchEvent(new Event('blur'));
      await tick();
      const focused = [{ type: 'text', ...rect, focused: true }];
      expect(c.snapshot()).toEqual(focused);
      expect(pushed[pushed.length - 1]).toEqual(focused);
      active = document.body;
      window.dispatchEvent(new Event('blur'));
      await tick();
      expect(pushed[pushed.length - 1]).toEqual(WHOLE);
      expect(c.snapshot()).toEqual(WHOLE);
    } finally {
      delete (document as unknown as Record<string, unknown>).activeElement;
    }
  });
});

describe('a child composer proves it receives events only when it heard its own probe (#895)', () => {
  const posted = (dispatch: ((e: Event) => unknown) | undefined, isTopFrame = false) => {
    const posts: Array<Record<string, unknown>> = [];
    const c = createObscuringComposer({
      document: document as never,
      window: {
        addEventListener: window.addEventListener.bind(window),
        removeEventListener: window.removeEventListener.bind(window),
        getComputedStyle: window.getComputedStyle.bind(window),
        ...(dispatch !== undefined ? { dispatchEvent: dispatch } : {}),
        parent: { postMessage: (m: Record<string, unknown>) => posts.push(m) },
      } as never,
      isTopFrame,
    });
    made.push(c);
    c.start();
    return posts[posts.length - 1];
  };

  it('heard: the report carries h: 1', () => {
    expect(posted((e) => window.dispatchEvent(e))).toMatchObject({ h: 1 });
  });
  it('unheard, a throwing probe, or no way to ask: no h at all', () => {
    expect(posted(() => true)).not.toHaveProperty('h');
    expect(
      posted(() => {
        throw new Error('patched');
      }),
    ).not.toHaveProperty('h');
    expect(posted(undefined)).not.toHaveProperty('h');
  });

  it('the whole-frame answer of a failed post carries no proof: the parent keeps the frame whole', () => {
    const posts: Array<Record<string, unknown>> = [];
    let calls = 0;
    const c = createObscuringComposer({
      document: document as never,
      window: {
        addEventListener: window.addEventListener.bind(window),
        removeEventListener: window.removeEventListener.bind(window),
        getComputedStyle: window.getComputedStyle.bind(window),
        dispatchEvent: window.dispatchEvent.bind(window),
        parent: {
          postMessage: (m: Record<string, unknown>) => {
            calls += 1;
            if (calls === 1) {
              throw new Error('refused');
            }
            posts.push(m);
          },
        },
      } as never,
      isTopFrame: false,
      onError: () => {},
    });
    made.push(c);
    c.start();
    expect(posts).toHaveLength(1);
    expect(posts[0]).not.toHaveProperty('h');
  });

  it.each([
    ['receives events: released to its field', true, false],
    ['receives none: its frame stays whole', false, true],
  ])('end to end, a child composer in a sandboxed frame that %s', (_name, hears, whole) => {
    const el = document.body.appendChild(document.createElement('iframe'));
    el.setAttribute('sandbox', '');
    box(el);
    const childWindow: Record<string, unknown> = {};
    Object.defineProperty(el, 'contentWindow', { value: childWindow });
    Object.defineProperty(el, 'contentDocument', { value: null });
    const { c: top } = compose();
    const childDocument = document.implementation.createHTMLDocument('child');
    const field = childDocument.body.appendChild(childDocument.createElement('input'));
    field.type = 'password';
    field.getBoundingClientRect = () =>
      ({ top: 1, left: 2, bottom: 3, right: 4, width: 2, height: 2 }) as DOMRect;
    const events = new EventTarget();
    Object.assign(childWindow, {
      parent: window,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: hears ? events.dispatchEvent.bind(events) : () => true,
    });
    const realPost = window.postMessage;
    window.postMessage = ((data: unknown) => {
      const event = new MessageEvent('message', { data });
      Object.defineProperty(event, 'source', { value: childWindow });
      window.dispatchEvent(event);
    }) as never;
    try {
      const child = createObscuringComposer({
        document: childDocument as never,
        window: childWindow as never,
        isTopFrame: false,
      });
      made.push(child);
      child.start();
    } finally {
      window.postMessage = realPost;
    }
    expect(top.snapshot()).toEqual(
      whole ? WHOLE : [expect.objectContaining({ type: 'text', top: 53, left: 44 })],
    );
  });
});

describe('a farewell whose sandbox read fails still masks the frame, and never throws into the page (#879)', () => {
  it('reports the failure and keeps the frame whole until its next report', () => {
    const root = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    const el = frame('allow-forms');
    const errors: unknown[] = [];
    const { c, pushed } = compose({ onError: (e: unknown) => errors.push(e) });
    const report = new MessageEvent('message', {
      data: { __bugsee_secure_bubble: 1, areas: [], n: 'a', q: 1, h: 1 },
    });
    Object.defineProperty(report, 'source', {
      value: (el as HTMLIFrameElement).contentWindow,
    });
    window.dispatchEvent(report);
    expect(c.snapshot()).toEqual([]);
    const original = root.querySelectorAll.bind(root);
    let failures = 1;
    root.querySelectorAll = ((selector: string) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('root gone');
      }
      return original(selector);
    }) as never;
    const before = pushed.length;
    window.dispatchEvent(
      new MessageEvent('message', { data: { __bugsee_secure_bubble_bye: 1, n: 'a' } }),
    );
    expect(errors).toEqual([new Error('root gone')]);
    expect(pushed.length).toBeGreaterThan(before);
    expect(pushed[pushed.length - 1]).toEqual(WHOLE);
    expect(c.snapshot()).toEqual(WHOLE);
  });
});

describe('review round 5 (#879)', () => {
  const tick = () => new Promise((r) => setTimeout(r, 30));

  it('a shadow-root load whose target cannot be read is reported, never thrown into the page', async () => {
    const root = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    const el = root.appendChild(document.createElement('img'));
    const errors: unknown[] = [];
    compose({ onError: (e: unknown) => errors.push(e) });
    await tick();
    Object.defineProperty(el, 'contentWindow', {
      get: () => {
        throw new Error('page getter');
      },
    });
    const uncaught: unknown[] = [];
    const onUncaught = (e: ErrorEvent) => {
      uncaught.push(e.error);
      e.preventDefault();
    };
    window.addEventListener('error', onUncaught);
    el.dispatchEvent(new Event('load'));
    window.removeEventListener('error', onUncaught);
    expect(uncaught).toEqual([]);
    expect(errors).toEqual([new Error('page getter')]); // unreadable: treated as a frame, so it is looked at
  });

  it('a stop() from onError while the focus baseline is read publishes nothing after it', () => {
    const el = frame('');
    Object.defineProperty(document, 'activeElement', { get: () => el, configurable: true });
    let armed = false;
    let afterStop = 0;
    let stopped = false;
    const c = createObscuringComposer({
      document: document as never,
      window: window as never,
      isTopFrame: true,
      onCompose: () => {
        if (stopped) afterStop += 1;
      },
      onError: () => {
        c.stop();
        stopped = true;
      },
    });
    made.push(c);
    c.start();
    const original = document.querySelectorAll.bind(document);
    let reads = 0;
    document.querySelectorAll = ((selector: string) => {
      // the reconcile and the compose read first; the third read is the baseline's
      if (armed && selector === 'iframe[sandbox]' && ++reads === 3) {
        throw new Error('baseline');
      }
      return original(selector);
    }) as never;
    try {
      armed = true;
      c.refresh();
    } finally {
      document.querySelectorAll = original;
      delete (document as unknown as { activeElement?: unknown }).activeElement;
    }
    expect(stopped).toBe(true);
    expect(afterStop).toBe(0);
  });

  it('a probe whose dispatch throws leaves no listener behind', () => {
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const c = createObscuringComposer({
      document: document as never,
      window: {
        addEventListener: (type: string, l: unknown) => {
          if (type === '__bugsee_hearing_probe') added.push(l);
        },
        removeEventListener: (type: string, l: unknown) => {
          if (type === '__bugsee_hearing_probe') removed.push(l);
        },
        dispatchEvent: () => {
          throw new Error('patched');
        },
        getComputedStyle: window.getComputedStyle.bind(window),
        parent: { postMessage: () => {} },
      } as never,
      isTopFrame: false,
    });
    made.push(c);
    expect(added).toHaveLength(1);
    expect(removed).toEqual(added);
  });
});
