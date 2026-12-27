// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { getShadowTracker } from './shadow-roots';

// #879: a frame whose `sandbox` attribute lacks `allow-scripts` can never run a frame script, so it can never report: it is ALWAYS masked as a whole,
// whatever `maskSilentFrames` says.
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

describe('a sandboxed frame without allow-scripts is always masked whole (#879)', () => {
  for (const sandbox of ['', 'allow-same-origin', 'allow-forms allow-popups', '  allow-modals ']) {
    it(`sandbox="${sandbox}" is masked whole with maskSilentFrames OFF`, () => {
      frame(sandbox);
      const { c, pushed } = compose();
      expect(c.snapshot()).toEqual(WHOLE);
      expect(pushed[0]).toEqual(WHOLE); // from the first push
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

  it('covers the whole rect of a frame that DID bubble (a forged report cannot lift it)', () => {
    const el = frame('allow-forms');
    const { c } = compose();
    const event = new MessageEvent('message', {
      data: {
        __bugsee_secure_bubble: 1,
        areas: [{ type: 'text', top: 1, left: 2, bottom: 3, right: 4 }],
      },
    });
    Object.defineProperty(event, 'source', { value: (el as HTMLIFrameElement).contentWindow });
    window.dispatchEvent(event);
    expect(c.snapshot()).toEqual(WHOLE);
  });

  it('follows the attribute: removing the sandbox unmasks and pushes, adding it masks and pushes', async () => {
    const el = frame('');
    const { c, pushed } = compose();
    expect(c.snapshot()).toEqual(WHOLE);
    el.removeAttribute('sandbox');
    await new Promise((r) => setTimeout(r, 30));
    expect(pushed[pushed.length - 1]).toEqual([]);
    expect(c.snapshot()).toEqual([]);
    el.setAttribute('sandbox', 'allow-forms');
    await new Promise((r) => setTimeout(r, 30));
    expect(pushed[pushed.length - 1]).toEqual(WHOLE);
    el.setAttribute('sandbox', 'allow-forms allow-scripts');
    await new Promise((r) => setTimeout(r, 30));
    expect(pushed[pushed.length - 1]).toEqual([]);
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

describe('the layout gate sees a sandboxed frame (#879)', () => {
  it('a frame that MOVES without any DOM mutation is re-pushed (a poll or scroll, never a mutation)', async () => {
    const el = frame('');
    const { c, pushed } = compose();
    expect(c.snapshot()).toEqual(WHOLE);
    box(el, 120, 90);
    window.dispatchEvent(new Event('scroll'));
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
